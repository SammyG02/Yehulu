-- Owner approval, switched on per account (off by default):
--   A. a member's new deposits and withdrawals wait for the owner before they count
--   B. a member's edits and deletions wait for the owner
--   C. someone joining with the invite link waits for the owner
-- The owner's own entries and statement imports never wait.
-- Changes no existing rows. Run after 017. Safe to run more than once.

alter table public.accounts add column if not exists approvals boolean not null default false;
grant update (approvals) on public.accounts to authenticated;

alter table public.transactions add column if not exists status text not null default 'ok';
do $$ begin
  alter table public.transactions add constraint transactions_status check (status in ('ok', 'pending'));
exception when duplicate_object then null; end $$;

-- A and B, enforced by the database itself (not just the app).
create or replace function public.approvals_on(acc uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select approvals from public.accounts where id = acc), false);
$$;

create or replace function public.guard_transaction() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  asks boolean;
begin
  -- Only people signed in to the app are checked (not the database's own jobs).
  if auth.uid() is null then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'INSERT' then
    asks := public.approvals_on(new.account_id) and not public.is_owner(new.account_id) and new.ref is null;
    new.status := case when asks then 'pending' else 'ok' end;
    return new;
  end if;
  -- Statement lines, the owner, a waiting entry, and money of someone who is
  -- leaving the account (their membership is already gone) are never held up.
  asks := old.status = 'ok' and old.ref is null and public.approvals_on(old.account_id)
    and not public.is_owner(old.account_id)
    and exists (select 1 from public.account_members m where m.account_id = old.account_id and m.user_id = old.member_id);
  if tg_op = 'UPDATE' then
    if not public.is_owner(old.account_id) then new.status := old.status; end if;
    if asks then raise exception 'Changes in this account need the owner''s approval.'; end if;
    return new;
  end if;
  if asks then raise exception 'Changes in this account need the owner''s approval.'; end if;
  return old;
end;
$$;
drop trigger if exists guard_transaction on public.transactions;
create trigger guard_transaction before insert or update or delete on public.transactions
  for each row execute function public.guard_transaction();

-- B: an edit or deletion a member asks for (one per transaction).
create table if not exists public.pending_changes (
  transaction_id uuid primary key references public.transactions on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  member_id uuid not null,
  kind text not null check (kind in ('edit', 'delete')),
  new_values jsonb,
  created_at timestamptz not null default now()
);
alter table public.pending_changes enable row level security;
drop policy if exists "own or owner" on public.pending_changes;
create policy "own or owner" on public.pending_changes for select to authenticated
  using (member_id = (select auth.uid()) or public.is_owner(account_id));
revoke all on public.pending_changes from anon, authenticated;
grant select on public.pending_changes to authenticated;

-- C: someone waiting to join.
create table if not exists public.join_requests (
  account_id uuid not null references public.accounts on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  name text not null default '',
  created_at timestamptz not null default now(),
  primary key (account_id, user_id)
);
alter table public.join_requests enable row level security;
drop policy if exists "own or owner" on public.join_requests;
create policy "own or owner" on public.join_requests for select to authenticated
  using (user_id = (select auth.uid()) or public.is_owner(account_id));
revoke all on public.join_requests from anon, authenticated;
grant select on public.join_requests to authenticated;

-- A member asks for an edit (vals: type, amount, date, note, no_fee) or a deletion.
create or replace function public.request_change(txn uuid, kind text, vals jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t public.transactions;
begin
  select * into t from public.transactions where id = txn;
  if not found or t.member_id <> auth.uid() or t.status <> 'ok' then raise exception 'You can only change your own entries.'; end if;
  if kind not in ('edit', 'delete') then raise exception 'Unknown change.'; end if;
  if kind = 'edit' and (
    vals ->> 'type' not in ('deposit', 'withdrawal') or (vals ->> 'amount')::numeric <= 0
    or (vals ->> 'amount')::numeric >= 1000000000000 or (vals ->> 'date') !~ '^\d{4}-\d{2}-\d{2}$'
    or char_length(coalesce(vals ->> 'note', '')) > 60) then
    raise exception 'That change isn''t valid.';
  end if;
  insert into public.pending_changes (transaction_id, account_id, member_id, kind, new_values)
  values (txn, t.account_id, t.member_id, kind, case when kind = 'edit' then vals end)
  on conflict (transaction_id) do update set kind = excluded.kind, new_values = excluded.new_values, created_at = now();
end;
$$;

create or replace function public.cancel_change(txn uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.pending_changes where transaction_id = txn and member_id = auth.uid();
$$;

-- The owner decides. what: 'entry' (a waiting deposit or withdrawal), 'change'
-- (an edit or deletion), 'join' (someone waiting to join; id = their user id).
create or replace function public.decide(acc uuid, what text, id uuid, approve boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  c public.pending_changes;
  j public.join_requests;
begin
  if not public.is_owner(acc) then raise exception 'Only the owner can approve.'; end if;
  if what = 'entry' then
    if approve then
      update public.transactions set status = 'ok' where transactions.id = decide.id and account_id = acc and status = 'pending';
    else
      delete from public.transactions where transactions.id = decide.id and account_id = acc and status = 'pending';
    end if;
    if not found then raise exception 'That is no longer waiting.'; end if;
  elsif what = 'change' then
    select * into c from public.pending_changes where transaction_id = decide.id and account_id = acc;
    if not found then raise exception 'That is no longer waiting.'; end if;
    delete from public.pending_changes where transaction_id = decide.id;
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
    if approve then
      insert into public.account_members (account_id, user_id, role) values (acc, decide.id, 'member') on conflict do nothing;
    end if;
  else
    raise exception 'Unknown decision.';
  end if;
end;
$$;

-- C: joining asks the owner first when approvals are on. (Same as 001 otherwise.)
create or replace function public.join_account(code text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  acc uuid;
  uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Sign in first'; end if;
  select id into acc from public.accounts where invite_code is not null and invite_code = code;
  if acc is null then raise exception 'This invite link is no longer valid'; end if;
  if public.approvals_on(acc) and not exists (select 1 from public.account_members where account_id = acc and user_id = uid) then
    insert into public.join_requests (account_id, user_id, name)
    values (acc, uid, coalesce((select name from public.profiles where id = uid), ''))
    on conflict do nothing;
    return acc;
  end if;
  insert into public.account_members (account_id, user_id, role) values (acc, uid, 'member') on conflict do nothing;
  return acc;
end;
$$;

revoke execute on function public.approvals_on(uuid), public.request_change(uuid, text, jsonb), public.cancel_change(uuid),
  public.decide(uuid, text, uuid, boolean) from public, anon;
grant execute on function public.approvals_on(uuid), public.request_change(uuid, text, jsonb), public.cancel_change(uuid),
  public.decide(uuid, text, uuid, boolean) to authenticated;
revoke execute on function public.guard_transaction() from public, anon, authenticated;

-- Waiting entries count nowhere: the account total, imports, connected apps, notifications.
create or replace function public.account_activity(acc uuid)
returns table (member_key text, type text, amount numeric, date date, member_rates jsonb, no_fee boolean, row_id uuid)
language sql stable security definer set search_path = '' as $$
  select md5(t.member_id::text || t.account_id::text), t.type, t.amount, t.date, m.rates, t.no_fee, t.id
  from public.transactions t
  join public.account_members m on m.account_id = t.account_id and m.user_id = t.member_id
  where t.account_id = acc and t.status = 'ok' and public.is_member(acc);
$$;
revoke execute on function public.account_activity(uuid) from public, anon;
grant execute on function public.account_activity(uuid) to authenticated;

-- Live updates for the new lists.
do $$ begin alter publication supabase_realtime add table public.pending_changes; exception when others then null; end $$;
do $$ begin alter publication supabase_realtime add table public.join_requests; exception when others then null; end $$;

-- The same as in 016 and 017, leaving out waiting entries.
create or replace function public.save_import(req jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  uid uuid := auth.uid();
  import_id uuid := (req ->> 'import_id')::uuid;
  acc uuid := (req ->> 'account_id')::uuid;
  member uuid := (req ->> 'member_id')::uuid;
  fresh jsonb := nullif(req -> 'new_account', 'null'::jsonb);
  done public.imports;
  already text;
  now_count bigint; now_cents bigint; now_days bigint;
  total integer;
begin
  if uid is null then raise exception 'Sign in first.'; end if;
  if import_id is null or acc is null or member is null then raise exception 'This import is incomplete.'; end if;

  -- One at a time: for each person (two phones), then for each account (two people).
  perform pg_advisory_xact_lock(hashtextextended('import ' || uid, 0));
  perform pg_advisory_xact_lock(hashtextextended('import ' || acc, 0));

  select * into done from public.imports i where i.id = import_id and i.user_id = uid;
  if found then
    return jsonb_build_object('account_id', done.account_id, 'added', done.added);
  end if;

  if fresh is not null then
    if member <> uid then raise exception 'A new account is always your own.'; end if;
    -- The same Yehulu account never goes into a second account: by its number,
    -- or (lines from before numbers were kept) by the lines themselves. Looks
    -- at your own money anywhere, and at everyone's in accounts you own.
    select a.name into already
    from public.transactions t
    join public.accounts a on a.id = t.account_id
    where (t.member_id = uid or a.owner_id = uid) and t.ref is not null
      and (
        starts_with(t.ref, 'y:' || nullif(fresh ->> 'yehulu_no', '') || ':')
        or (
          t.ref in (select jsonb_array_elements_text(coalesce(fresh -> 'refs', '[]'::jsonb)))
          and not exists (
            select 1 from public.transactions u
            where u.account_id = t.account_id and u.member_id = t.member_id and u.ref ~ '^y:[^:|]+:'
          )
        )
      )
    limit 1;
    if already is not null then
      raise exception 'This Yehulu account is already in "%". Choose that account instead.', already;
    end if;
    insert into public.accounts (id, name, owner_id) values (acc, fresh ->> 'name', uid);
  else
    -- Worked out from what's really there? (Another phone may have changed it.)
    select count(*), coalesce(sum(case t.type when 'deposit' then t.amount else -t.amount end) * 100, 0), coalesce(sum(t.date - date '1970-01-01'), 0)
      into now_count, now_cents, now_days
    from public.transactions t where t.account_id = acc and t.member_id = member and t.status = 'ok';
    if (now_count, now_cents, now_days) is distinct from
       ((req #>> '{seen,count}')::bigint, (req #>> '{seen,cents}')::bigint, (req #>> '{seen,days}')::bigint) then
      raise exception 'This account has just changed. Nothing was imported: check it and tap again.';
    end if;
  end if;

  total := public.import_statement_dated(
    acc, member, req -> 'rows',
    array(select jsonb_array_elements_text(coalesce(req -> 'remove_ids', '[]'::jsonb))::uuid),
    nullif(req -> 'account_rates', 'null'::jsonb), nullif(req -> 'member_rates', 'null'::jsonb), req -> 'moves');
  if total <> jsonb_array_length(req -> 'rows') then
    raise exception 'Some of these lines are already there. Nothing was imported: check it and tap again.';
  end if;

  insert into public.imports (id, user_id, account_id, added) values (import_id, uid, acc, total);
  return jsonb_build_object('account_id', acc, 'added', total);
end;
$$;
revoke execute on function public.save_import(jsonb) from public, anon;
grant execute on function public.save_import(jsonb) to authenticated;

create or replace function public.app_read(access_key text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  conn public.app_connections;
  uid uuid;
  result jsonb;
begin
  select * into conn from public.app_connections
  where key_hash = encode(extensions.digest(coalesce(access_key, ''), 'sha256'), 'hex');
  if not found then return null; end if;
  uid := conn.user_id;
  update public.app_connections set last_used_at = now() where id = conn.id;

  with mine as (
    select a.*, me.role as my_role, me.goal_target, me.goal_monthly
    from public.accounts a
    join public.account_members me on me.account_id = a.id and me.user_id = uid
    where conn.account_ids is null or a.id = any(conn.account_ids)
  )
  select jsonb_build_object(
    'app', conn.app,
    'user', (select jsonb_build_object('id', p.id, 'name', p.name) from public.profiles p where p.id = uid),
    'accounts', coalesce(jsonb_agg(jsonb_build_object(
      'id', a.id,
      'name', a.name,
      'role', a.my_role,
      'members_see_all', a.members_see_all,
      'goal', jsonb_build_object('target', a.goal_target, 'monthly', a.goal_monthly),
      'rates', (select coalesce(jsonb_agg(jsonb_build_object('from', r.from_date, 'annual_rate', r.annual_rate) order by r.from_date), '[]'::jsonb)
                from public.rates r where r.account_id = a.id),
      -- Members: everyone if you may see everyone's money (as in the app), else just you.
      'members', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', m.user_id, 'role', m.role,
                    'name', case when m.role = 'guest' then m.guest_name else coalesce(pr.name, '') end,
                    'rates', m.rates, 'charges', m.charges) order by m.joined_at), '[]'::jsonb)
                  from public.account_members m left join public.profiles pr on pr.id = m.user_id
                  where m.account_id = a.id
                    and (m.user_id = uid or a.my_role = 'owner' or a.members_see_all)),
      'transactions', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', t.id, 'member_id', t.member_id, 'type', t.type, 'amount', t.amount, 'date', t.date,
                    'note', t.note, 'no_fee', t.no_fee, 'ref', t.ref, 'source', t.source) order by t.date, t.created_at), '[]'::jsonb)
                  from public.transactions t
                  where t.account_id = a.id and t.status = 'ok'
                    and (t.member_id = uid or a.my_role = 'owner' or a.members_see_all))
    ) order by a.created_at), '[]'::jsonb)
  ) into result
  from mine a;
  return result;
end;
$$;
revoke execute on function public.app_read(text) from public;
grant execute on function public.app_read(text) to anon, authenticated;

create or replace function public.push_due(secret text)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.push_cron_ok(secret) then raise exception 'Not allowed'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'user_id', u.user_id,
      'settings', coalesce((select to_jsonb(s) from public.push_settings s where s.user_id = u.user_id), '{}'::jsonb),
      'phones', (select jsonb_agg(jsonb_build_object('endpoint', p.endpoint, 'p256dh', p.p256dh, 'auth', p.auth))
                 from public.push_subscriptions p where p.user_id = u.user_id),
      'sent', (select coalesce(jsonb_agg(ps.kind || '|' || ps.key), '[]'::jsonb)
               from public.push_sent ps where ps.user_id = u.user_id and ps.sent_at > now() - interval '400 days'),
      'accounts', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', a.id, 'name', a.name,
          'goal', jsonb_build_object('target', m.goal_target, 'monthly', m.goal_monthly),
          'rates', (select coalesce(jsonb_agg(jsonb_build_object('from', r.from_date, 'annual_rate', r.annual_rate) order by r.from_date), '[]'::jsonb)
                    from public.rates r where r.account_id = a.id),
          'my_rates', m.rates,
          'my_charges', m.charges,
          'transactions', (select coalesce(jsonb_agg(jsonb_build_object('type', t.type, 'amount', t.amount, 'date', t.date, 'no_fee', t.no_fee, 'ref', t.ref, 'source', t.source)), '[]'::jsonb)
                    from public.transactions t where t.account_id = a.id and t.member_id = u.user_id and t.status = 'ok')
        )), '[]'::jsonb)
        from public.account_members m join public.accounts a on a.id = m.account_id
        where m.user_id = u.user_id)
    ))
    from (select distinct user_id from public.push_subscriptions) u
  ), '[]'::jsonb);
end;
$$;
revoke execute on function public.push_due(text) from public, authenticated;
grant execute on function public.push_due(text) to anon;

notify pgrst, 'reload schema';
