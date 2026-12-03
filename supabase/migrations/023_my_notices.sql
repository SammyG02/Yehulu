-- The bell, for your own money too (020, 021):
--   - your own deposits and withdrawals ("You added Br 5,000 to Personal")
--   - each statement import, with its check
--   - goal reached and the weekly interest summary, for everyone (the 9:00
--     job writes them; before, only people with phone notifications got them)
-- Changes no existing rows. Run after 022. Safe to run more than once.

-- What a notice from the 9:00 job is about (e.g. 'goal' / '<account>:500000'),
-- so it's written once.
alter table public.notices add column if not exists key text;
create unique index if not exists notices_once on public.notices (user_id, kind, key) where key is not null;

-- The same as in 021, plus a note for your own entries.
create or replace function public.notice_transaction() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  a public.accounts;
begin
  if new.ref is not null then return new; end if;
  select * into a from public.accounts where id = new.account_id;
  -- Your own entry, in your own money: a note for you (once, even after Undo).
  if new.status = 'ok' and new.created_by is not null and new.created_by = new.member_id
    and not exists (select 1 from public.notices n where n.transaction_id = new.id and n.kind = 'mine') then
    perform public.add_notice(new.created_by, a.id, 'mine',
      case new.type when 'deposit' then 'Deposit added' else 'Withdrawal added' end,
      case new.type when 'deposit' then 'You added ' || public.notice_money(new.amount) || ' to ' || a.name || '.'
        else 'You took out ' || public.notice_money(new.amount) || ' from ' || a.name || '.' end, new.id);
  end if;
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

-- A record of an import in your own bell. save_import runs with your own
-- permissions, so this is how it writes the notice: only ever for yourself,
-- and only for an account you're in.
create or replace function public.notice_imported(acc uuid, total integer, note text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_member(acc) then return; end if;
  perform public.add_notice(auth.uid(), acc, 'import', 'Statement imported',
    total || ' transaction' || case when total = 1 then '' else 's' end || ' imported into '
    || (select name from public.accounts where id = acc) || '.'
    || coalesce(' ' || left(nullif(note, ''), 120), ''), null);
end;
$$;
revoke execute on function public.notice_imported(uuid, integer, text) from public, anon;
grant execute on function public.notice_imported(uuid, integer, text) to authenticated;

-- The same as in 018, plus a notice of each import.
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
  -- The bell keeps a record of each import (and its check, if the app sent one).
  perform public.notice_imported(acc, total, req ->> 'note');
  return jsonb_build_object('account_id', acc, 'added', total);
end;
$$;
revoke execute on function public.save_import(jsonb) from public, anon;
grant execute on function public.save_import(jsonb) to authenticated;

-- The 9:00 job: everyone's settings and own money per account, and which
-- notices they already have (like push_due in 018, for everyone).
create or replace function public.notice_due(secret text)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.push_cron_ok(secret) then raise exception 'Not allowed'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'user_id', u.user_id,
      'settings', coalesce((select to_jsonb(s) from public.push_settings s where s.user_id = u.user_id), '{}'::jsonb),
      'sent', (select coalesce(jsonb_agg(n.kind || '|' || n.key), '[]'::jsonb)
               from public.notices n where n.user_id = u.user_id and n.key is not null),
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
    from (select distinct m.user_id from public.account_members m join auth.users au on au.id = m.user_id) u
  ), '[]'::jsonb);
end;
$$;
revoke execute on function public.notice_due(text) from public, authenticated;
grant execute on function public.notice_due(text) to anon;

-- The 9:00 job: write the morning's notices (each once).
create or replace function public.notice_add(secret text, items jsonb)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  added integer;
begin
  if not public.push_cron_ok(secret) then raise exception 'Not allowed'; end if;
  insert into public.notices (user_id, account_id, kind, key, title, body, url)
  select (x ->> 'user_id')::uuid, nullif(x ->> 'account_id', '')::uuid, x ->> 'kind', x ->> 'key',
    left(x ->> 'title', 120), left(x ->> 'body', 400), coalesce(x ->> 'url', '/')
  from jsonb_array_elements(items) x
  where exists (select 1 from auth.users u where u.id = (x ->> 'user_id')::uuid)
  on conflict (user_id, kind, key) where key is not null do nothing;
  get diagnostics added = row_count;
  return added;
end;
$$;
revoke execute on function public.notice_add(text, jsonb) from public, authenticated;
grant execute on function public.notice_add(text, jsonb) to anon;

notify pgrst, 'reload schema';
