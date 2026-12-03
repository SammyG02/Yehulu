-- The bell (020), told once:
--   - a deposit that was deleted and put back (Undo) isn't "money added" again
--   - a member changing a request that's still waiting doesn't notify again
-- Changes no existing rows. Run after 020. Safe to run more than once.

-- Which transaction a notice is about, so it's only ever told once.
alter table public.notices add column if not exists transaction_id uuid;
create index if not exists notices_transaction on public.notices (transaction_id) where transaction_id is not null;

create or replace function public.add_notice(who uuid, acc uuid, kind text, title text, body text, txn uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if who is null then return; end if;
  insert into public.notices (user_id, account_id, kind, title, body, transaction_id) values (who, acc, kind, title, body, txn);
  delete from public.notices where user_id = who and created_at < now() - interval '90 days';
end;
$$;

-- "Money added" for everyone who may see a deposit, except `skip`, unless
-- they've been told about this deposit before (e.g. it was deleted and put back).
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
      and not exists (select 1 from public.notices n where n.transaction_id = t.id and n.user_id = account_members.user_id and n.kind = 'money')
  loop
    perform public.add_notice(m.user_id, a.id, 'money', 'Money added',
      case when m.user_id = t.member_id and t.created_by is distinct from t.member_id
        then by_name || ' added ' || public.notice_money(t.amount) || ' for you in ' || a.name || '.'
        else by_name || ' added ' || public.notice_money(t.amount) || ' to ' || a.name || '.' end,
      t.id);
  end loop;
end;
$$;

create or replace function public.notice_transaction() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
begin
  if new.ref is not null then return new; end if;
  select * into a from public.accounts where id = new.account_id;
  if new.status = 'pending' then
    if not exists (select 1 from public.notices n where n.transaction_id = new.id and n.kind = 'ask') then
      perform public.add_notice(a.owner_id, a.id, 'ask', 'Waiting for your approval',
        public.notice_name(coalesce(new.created_by, new.member_id)) || ' added a ' || new.type || ' of '
        || public.notice_money(new.amount) || ' in ' || a.name || '.', new.id);
    end if;
    return new;
  end if;
  perform public.notice_money_added(new, a, array[new.created_by]);
  return new;
end;
$$;

-- A change request: only when it's first asked, not each time it's edited
-- (the owner sees the latest in the waiting list).
drop trigger if exists notice_change on public.pending_changes;
create trigger notice_change after insert on public.pending_changes
  for each row execute function public.notice_change();

revoke execute on function public.add_notice(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;

notify pgrst, 'reload schema';
