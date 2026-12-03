-- Monthly plan: the goal's monthly amount can also be taken out (negative).
-- Changes no existing rows. Run after 021. Safe to run more than once.

alter table public.account_members drop constraint if exists account_members_goal_monthly_check;
do $$ begin
  alter table public.account_members add constraint account_members_goal_monthly_check
    check (goal_monthly > -1000000000000 and goal_monthly < 1000000000000);
exception when duplicate_object then null; end $$;
