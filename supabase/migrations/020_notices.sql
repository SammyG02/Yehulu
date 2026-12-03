-- The bell: each person's notices, kept so they can read them later.
-- The database writes them itself when something happens:
--   - something waits for the owner's approval (an entry, a change, someone joining)
--   - the owner decided (told to the member it's about)
--   - money added to a shared account (told to the others who may see it)
-- Changes no existing rows. Run after 019. Safe to run more than once.

create table if not exists public.notices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  account_id uuid references public.accounts on delete cascade,
  kind text not null,
  title text not null,
  body text not null,
  url text not null default '/',
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notices_user on public.notices (user_id, created_at desc);
alter table public.notices enable row level security;
drop policy if exists "own" on public.notices;
create policy "own" on public.notices for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "mark own read" on public.notices;
create policy "mark own read" on public.notices for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.notices from anon, authenticated;
grant select on public.notices to authenticated;
grant update (read_at) on public.notices to authenticated;

create or replace function public.notice_money(amount numeric) returns text
language sql immutable set search_path = '' as $$
  select 'Br ' || to_char(amount, 'FM999,999,999,990.00');
$$;

create or replace function public.notice_name(uid uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce(nullif((select name from public.profiles where id = uid), ''), 'Someone');
$$;

-- Adds one notice (and forgets that person's notices older than 90 days).
create or replace function public.add_notice(who uuid, acc uuid, kind text, title text, body text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if who is null then return; end if;
  insert into public.notices (user_id, account_id, kind, title, body) values (who, acc, kind, title, body);
  delete from public.notices where user_id = who and created_at < now() - interval '90 days';
end;
$$;

-- "Money added" for everyone who may see a deposit, except `skip`.
create or replace function public.notice_money_added(t public.transactions, a public.accounts, skip uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  by_name text := public.notice_name(coalesce(t.created_by, t.member_id));
  m record;
begin
  if t.type <> 'deposit' then return; end if;
  for m in
    select user_id from public.account_members
    where account_id = a.id and role <> 'guest' and not (user_id = any(array_remove(skip, null)))
      and (role = 'owner' or a.members_see_all or user_id = t.member_id)
  loop
    perform public.add_notice(m.user_id, a.id, 'money', 'Money added',
      case when m.user_id = t.member_id and t.created_by is distinct from t.member_id
        then by_name || ' added ' || public.notice_money(t.amount) || ' for you in ' || a.name || '.'
        else by_name || ' added ' || public.notice_money(t.amount) || ' to ' || a.name || '.' end);
  end loop;
end;
$$;

-- New transactions: waiting for approval (to the owner), or money added to a
-- shared account (to everyone else who may see it). Statement imports are
-- left out: one import is many lines.
create or replace function public.notice_transaction() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
  by_name text;
begin
  if new.ref is not null then return new; end if;
  select * into a from public.accounts where id = new.account_id;
  by_name := public.notice_name(coalesce(new.created_by, new.member_id));
  if new.status = 'pending' then
    perform public.add_notice(a.owner_id, a.id, 'ask', 'Waiting for your approval',
      by_name || ' added a ' || new.type || ' of ' || public.notice_money(new.amount) || ' in ' || a.name || '.');
    return new;
  end if;
  perform public.notice_money_added(new, a, array[new.created_by]);
  return new;
end;
$$;
drop trigger if exists notice_transaction on public.transactions;
create trigger notice_transaction after insert on public.transactions
  for each row execute function public.notice_transaction();

-- A waiting deposit the owner approved: now it's money added, for everyone
-- else who may see it (the member is told "Approved" instead, the owner did it).
create or replace function public.notice_approved() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
begin
  if old.status = 'pending' and new.status = 'ok' and new.ref is null then
    select * into a from public.accounts where id = new.account_id;
    perform public.notice_money_added(new, a, array[new.created_by, new.member_id, auth.uid()]);
  end if;
  return new;
end;
$$;
drop trigger if exists notice_approved on public.transactions;
create trigger notice_approved after update of status on public.transactions
  for each row execute function public.notice_approved();

create or replace function public.notice_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
  t public.transactions;
begin
  select * into a from public.accounts where id = new.account_id;
  select * into t from public.transactions where id = new.transaction_id;
  perform public.add_notice(a.owner_id, a.id, 'ask', 'Waiting for your approval',
    public.notice_name(new.member_id) || ' asks to ' || case new.kind when 'delete' then 'delete' else 'change' end
    || ' a ' || t.type || ' of ' || public.notice_money(t.amount) || ' in ' || a.name || '.');
  return new;
end;
$$;
drop trigger if exists notice_change on public.pending_changes;
create trigger notice_change after insert or update on public.pending_changes
  for each row execute function public.notice_change();

create or replace function public.notice_join() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
begin
  select * into a from public.accounts where id = new.account_id;
  perform public.add_notice(a.owner_id, a.id, 'ask', 'Waiting for your approval',
    coalesce(nullif(new.name, ''), 'Someone') || ' wants to join ' || a.name || '.');
  return new;
end;
$$;
drop trigger if exists notice_join on public.join_requests;
create trigger notice_join after insert on public.join_requests
  for each row execute function public.notice_join();

-- The owner decided (recorded by decide() since 019): tell the member.
create or replace function public.notice_decision() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
  thing text;
begin
  select * into a from public.accounts where id = new.account_id;
  thing := case new.what
    when 'change' then 'Your request to ' || case new.detail ->> 'kind' when 'delete' then 'delete' else 'change' end
      || ' a ' || (new.detail ->> 'type') || ' of ' || public.notice_money((new.detail ->> 'amount')::numeric)
    else 'Your ' || (new.detail ->> 'type') || ' of ' || public.notice_money((new.detail ->> 'amount')::numeric)
  end;
  perform public.add_notice(new.member_id, a.id, 'decided', case when new.approved then 'Approved' else 'Not approved' end,
    case
      when new.what = 'join' and new.approved then 'You''re in ' || a.name || '. You can open it now.'
      when new.what = 'join' then 'The owner of ' || a.name || ' didn''t let you in.'
      else thing || ' in ' || a.name || ' was ' || case when new.approved then 'approved.' else 'not approved.' end
    end);
  return new;
end;
$$;
drop trigger if exists notice_decision on public.approval_events;
create trigger notice_decision after insert on public.approval_events
  for each row execute function public.notice_decision();

revoke execute on function public.notice_name(uuid), public.add_notice(uuid, uuid, text, text, text),
  public.notice_transaction(), public.notice_approved(), public.notice_change(), public.notice_join(), public.notice_decision(),
  public.notice_money_added(public.transactions, public.accounts, uuid[]) from public, anon, authenticated;

-- Live updates: the bell changes as soon as a notice arrives.
do $$ begin alter publication supabase_realtime add table public.notices; exception when others then null; end $$;

notify pgrst, 'reload schema';
