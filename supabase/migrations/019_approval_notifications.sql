-- Phone notifications for approvals (see 018):
--   the owner is told when something waits for them,
--   the member is told what the owner decided.
-- Changes no existing rows. Run after 018. Safe to run more than once.

-- Its own switch in Settings > Notifications (on unless turned off).
alter table public.push_settings add column if not exists approvals boolean not null default true;

-- Each decision, until the person it's about has been told.
create table if not exists public.approval_events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  member_id uuid not null,
  what text not null,
  approved boolean not null,
  detail jsonb not null default '{}'::jsonb,
  decided_by uuid default auth.uid(),
  told boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.approval_events enable row level security;
revoke all on public.approval_events from anon, authenticated;

-- The same as in 018, and it records each decision.
create or replace function public.decide(acc uuid, what text, id uuid, approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  c public.pending_changes;
  t public.transactions;
  j public.join_requests;
begin
  if not public.is_owner(acc) then raise exception 'Only the owner can approve.'; end if;
  if what = 'entry' then
    select * into t from public.transactions where transactions.id = decide.id and account_id = acc and status = 'pending';
    if approve then
      update public.transactions set status = 'ok' where transactions.id = decide.id and account_id = acc and status = 'pending';
    else
      delete from public.transactions where transactions.id = decide.id and account_id = acc and status = 'pending';
    end if;
    if not found then raise exception 'That is no longer waiting.'; end if;
    insert into public.approval_events (account_id, member_id, what, approved, detail)
    values (acc, t.member_id, 'entry', approve, jsonb_build_object('type', t.type, 'amount', t.amount));
  elsif what = 'change' then
    select * into c from public.pending_changes where transaction_id = decide.id and account_id = acc;
    if not found then raise exception 'That is no longer waiting.'; end if;
    select * into t from public.transactions where transactions.id = decide.id;
    delete from public.pending_changes where transaction_id = decide.id;
    insert into public.approval_events (account_id, member_id, what, approved, detail)
    values (acc, c.member_id, 'change', approve, jsonb_build_object('kind', c.kind, 'type', t.type, 'amount', t.amount));
    if approve and c.kind = 'delete' then
      delete from public.transactions where transactions.id = decide.id;
    elsif approve then
      update public.transactions set
        type = c.new_values ->> 'type', amount = (c.new_values ->> 'amount')::numeric, date = (c.new_values ->> 'date')::date,
        note = coalesce(c.new_values ->> 'note', ''),
        no_fee = (c.new_values ->> 'type') = 'withdrawal' and coalesce((c.new_values ->> 'no_fee')::boolean, false)
      where transactions.id = decide.id;
    end if;
  elsif what = 'join' then
    select * into j from public.join_requests where account_id = acc and user_id = decide.id;
    if not found then raise exception 'That is no longer waiting.'; end if;
    delete from public.join_requests where account_id = acc and user_id = decide.id;
    insert into public.approval_events (account_id, member_id, what, approved, detail)
    values (acc, decide.id, 'join', approve, '{}'::jsonb);
    if approve then
      insert into public.account_members (account_id, user_id, role) values (acc, decide.id, 'member') on conflict do nothing;
    end if;
  else
    raise exception 'Unknown decision.';
  end if;
end;
$$;

-- Who to tell, and what, after something was asked (by the person who asked,
-- within 10 minutes, once). what: 'entry' | 'change' | 'join'; id: the
-- transaction (entry, change) or the account (join).
-- Returns { phones, title, body, url } or { phones: [] }.
create or replace function public.push_ask(what text, id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  acc public.accounts;
  t public.transactions;
  c public.pending_changes;
  asked timestamptz;
  who text;
  body text;
  phones jsonb;
  money text;
  nothing constant jsonb := jsonb_build_object('phones', '[]'::jsonb);
begin
  if uid is null then return nothing; end if;
  if what = 'entry' then
    select * into t from public.transactions where transactions.id = push_ask.id and status = 'pending' and created_by = uid;
    if not found then return nothing; end if;
    asked := t.created_at;
    select * into acc from public.accounts where accounts.id = t.account_id;
  elsif what = 'change' then
    select * into c from public.pending_changes where transaction_id = push_ask.id and member_id = uid;
    if not found then return nothing; end if;
    select * into t from public.transactions where transactions.id = push_ask.id;
    asked := c.created_at;
    select * into acc from public.accounts where accounts.id = c.account_id;
  elsif what = 'join' then
    select r.created_at into asked from public.join_requests r where r.account_id = push_ask.id and r.user_id = uid;
    if not found then return nothing; end if;
    select * into acc from public.accounts where accounts.id = push_ask.id;
  else
    return nothing;
  end if;
  if asked < now() - interval '10 minutes' or acc.owner_id = uid then return nothing; end if;
  -- Once per request.
  insert into public.push_sent (user_id, kind, key) values (acc.owner_id, 'ask', what || ':' || push_ask.id || ':' || asked)
  on conflict do nothing;
  if not found then return nothing; end if;
  if not coalesce((select s.approvals from public.push_settings s where s.user_id = acc.owner_id), true) then return nothing; end if;
  who := coalesce(nullif((select p.name from public.profiles p where p.id = uid), ''), 'A member');
  money := case when t.id is not null then 'Br ' || to_char(t.amount, 'FM999,999,999,990.00') end;
  body := case what
    when 'entry' then who || ' added a ' || t.type || ' of ' || money || ' in ' || acc.name || '.'
    when 'change' then who || ' asks to ' || case c.kind when 'delete' then 'delete' else 'change' end || ' a ' || t.type || ' of ' || money || ' in ' || acc.name || '.'
    else who || ' wants to join ' || acc.name || '.'
  end;
  select coalesce(jsonb_agg(jsonb_build_object('endpoint', p.endpoint, 'p256dh', p.p256dh, 'auth', p.auth)), '[]'::jsonb)
    into phones from public.push_subscriptions p where p.user_id = acc.owner_id;
  return jsonb_build_object('phones', phones, 'title', 'Waiting for your approval', 'body', body, 'url', '/');
end;
$$;

-- After the owner decided: one message per person, about what was decided in
-- the last 10 minutes in this account and not told yet. Only the owner can ask.
-- Returns [{ phones, title, body, url }].
create or replace function public.push_decided(acc uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  e public.approval_events;
  a public.accounts;
  result jsonb := '[]'::jsonb;
  phones jsonb;
  thing text;
begin
  select * into a from public.accounts where id = acc;
  if not found or a.owner_id is distinct from auth.uid() then return result; end if;
  for e in
    update public.approval_events set told = true
    where account_id = acc and not told and created_at > now() - interval '10 minutes'
    returning *
  loop
    if not coalesce((select s.approvals from public.push_settings s where s.user_id = e.member_id), true) then continue; end if;
    select coalesce(jsonb_agg(jsonb_build_object('endpoint', p.endpoint, 'p256dh', p.p256dh, 'auth', p.auth)), '[]'::jsonb)
      into phones from public.push_subscriptions p where p.user_id = e.member_id;
    if jsonb_array_length(phones) = 0 then continue; end if;
    thing := case e.what
      when 'join' then null
      when 'change' then 'Your request to ' || case e.detail ->> 'kind' when 'delete' then 'delete' else 'change' end || ' a ' || (e.detail ->> 'type') || ' of Br ' || to_char((e.detail ->> 'amount')::numeric, 'FM999,999,999,990.00')
      else 'Your ' || (e.detail ->> 'type') || ' of Br ' || to_char((e.detail ->> 'amount')::numeric, 'FM999,999,999,990.00')
    end;
    result := result || jsonb_build_array(jsonb_build_object(
      'phones', phones,
      'title', case when e.approved then 'Approved' else 'Not approved' end,
      'body', case
        when e.what = 'join' and e.approved then 'You''re in ' || a.name || '. You can open it now.'
        when e.what = 'join' then 'The owner of ' || a.name || ' didn''t let you in.'
        else thing || ' in ' || a.name || ' was ' || case when e.approved then 'approved.' else 'not approved.' end
      end,
      'url', '/'));
  end loop;
  return result;
end;
$$;

revoke execute on function public.push_ask(text, uuid), public.push_decided(uuid) from public, anon;
grant execute on function public.push_ask(text, uuid), public.push_decided(uuid) to authenticated;

notify pgrst, 'reload schema';
