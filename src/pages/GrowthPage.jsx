import { useMemo, useState } from 'react'
import { ChartLine } from 'lucide-react'
import { PageHeader } from '../components/layout/AppShell.jsx'
import { ChartLegend, LazyBalanceChart } from '../components/charts/LazyBalanceChart.jsx'
import { DailyBreakdown } from '../components/DailyBreakdown.jsx'
import { ScopeSwitch } from '../components/accounts/ScopeSwitch.jsx'
import { GoalCard, GoalPlanner } from '../components/GoalPlanner.jsx'
import { MonthlyPlan } from '../components/MonthlyPlan.jsx'
import { Amount } from '../components/ui/Amount.jsx'
import { Button } from '../components/ui/Button.jsx'
import { Card } from '../components/ui/Card.jsx'
import { Segmented } from '../components/ui/Segmented.jsx'
import { usePageTitle } from '../hooks/usePageTitle.js'
import { formatDate, formatMoney, formatPercent } from '../lib/format.js'
import { addDays } from '../lib/dates.js'
import { effectiveAnnualRate, simulatePlan, summarize } from '../lib/interest.js'
import { useGoalPlan } from '../hooks/useGoalPlan.js'
import { toFraction } from '../lib/storage.js'
import { useLedger, useSavings } from '../state/hooks.js'

const HORIZONS = [
  { value: 30, label: '1M', long: '30 days' },
  { value: 90, label: '3M', long: '3 months' },
  { value: 180, label: '6M', long: '6 months' },
  { value: 365, label: '1Y', long: '1 year' },
  { value: 730, label: '2Y', long: '2 years' },
]

export default function GrowthPage() {
  usePageTitle('Growth')
  const { account, viewTransactions, viewGoal, rates, today, viewRate: currentRate, actions, scope, viewMember } = useSavings()
  const [picked, setPicked] = useState(90)
  // With a goal not reached yet: a view up to the day it's reached, with the
  // monthly top-ups the goal planner counts.
  const goalPlan = useGoalPlan(scope === 'all' ? { target: null } : viewGoal)?.plan
  const goal = useMemo(
    () => (goalPlan && goalPlan.days > 0 ? { target: viewGoal.target, date: goalPlan.date, monthly: viewGoal.monthly } : null),
    [goalPlan, viewGoal.target, viewGoal.monthly],
  )
  const horizon = picked === 'goal' && !goal ? 90 : picked
  const options = goal ? [...HORIZONS, { value: 'goal', label: 'Goal', long: 'goal' }] : HORIZONS
  // One person's money with a monthly plan: the projection follows the plan
  // (then the plain ledger isn't needed beyond today).
  const monthly = scope === 'all' ? 0 : viewGoal.monthly
  const plain = useLedger(typeof horizon === 'number' && !monthly ? horizon : 1)
  const { ledger, runsOut } = useMemo(() => {
    if (horizon !== 'goal' && !monthly) return { ledger: plain, runsOut: null }
    const end = horizon === 'goal'
      ? addDays(goal.date, Math.max(7, Math.round(goal.date === today ? 0 : (new Date(goal.date) - new Date(today)) / 864e5 * 0.08)))
      : addDays(today, horizon - 1)
    return simulatePlan({ transactions: viewTransactions, rates, today, endDate: end, monthly })
  }, [horizon, plain, goal, monthly, viewTransactions, rates, today])
  const summary = useMemo(() => summarize(ledger, today), [ledger, today])
  const long = horizon === 'goal' ? null : HORIZONS.find(h => h.value === horizon).long
  const hasTransactions = viewTransactions.length > 0

  return (
    <>
      <PageHeader
        title="Growth"
        subtitle={scope === 'all' ? 'Where the whole account is heading.'
          : viewMember ? `Where ${viewMember.name.split(' ')[0]}'s balance is heading.`
            : 'Where your balance is heading.'}
        action={<ScopeSwitch />}
      />

      {hasTransactions ? (
        <Card className="mb-3 md:mb-5">
          <div className="flex flex-col gap-3 p-4 md:flex-row md:items-end md:justify-between">
            <div className="min-w-0">
              {horizon === 'goal' ? (<>
                <p className="text-sm font-semibold text-muted">Your {formatMoney(goal.target)} goal</p>
                <p className="mt-1 text-2xl font-extrabold tracking-tight sm:text-3xl">{formatDate(goal.date)}</p>
                <p className="mt-1 text-sm text-muted">
                  {goal.monthly > 0 ? `With ${formatMoney(goal.monthly)} put in each month` : goal.monthly < 0 ? `Taking out ${formatMoney(-goal.monthly)} each month` : 'With interest alone'}, at today's rate
                </p>
              </>) : (<>
                <p className="text-sm font-semibold text-muted">Balance in {long}</p>
                <p className="mt-1 text-2xl font-extrabold tracking-tight sm:text-3xl">
                  <Amount value={summary.projectedBalance} />
                </p>
                <p className="mt-1 text-sm">
                  <span className="font-bold text-brand-ink">+{formatMoney(summary.projectedInterest)} interest</span>
                  <span className="text-muted"> by {formatDate(ledger[ledger.length - 1].date)}</span>
                </p>
                {monthly !== 0 && (
                  <p className="mt-0.5 text-xs text-muted">
                    With {viewMember ? `${viewMember.name.split(' ')[0]}'s` : 'your'} plan: {monthly > 0 ? 'put in' : 'take out'} {formatMoney(Math.abs(monthly))} a month.
                    {!viewMember && <> <a href="#plan" className="font-semibold text-brand-ink underline underline-offset-2">Change</a></>}
                  </p>
                )}
                {runsOut && <p className="mt-0.5 text-xs font-semibold text-neg">Your money runs out in {formatDate(runsOut, { month: 'long', year: 'numeric' })}.</p>}
              </>)}
            </div>
            <Segmented options={options} value={horizon} onChange={setPicked} label="Projection length" />
          </div>
          <div className="px-2 sm:px-3">
            <LazyBalanceChart className="h-56 md:h-72" ledger={ledger} today={today} goal={horizon === 'goal' ? goal : null} />
          </div>
          <div className="space-y-1 px-4 pb-4 pt-2 sm:flex sm:items-center sm:justify-between sm:gap-4 sm:space-y-0 sm:px-5">
            <ChartLegend />
            <p className="text-xs text-muted">
              Grows {formatPercent(effectiveAnnualRate(toFraction(currentRate)))} a year at today's rate
            </p>
          </div>
        </Card>
      ) : (
        <Card className="mb-4 flex flex-col items-center px-6 py-10 text-center md:mb-6">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-sunken text-muted">
            <ChartLine className="h-7 w-7" aria-hidden="true" />
          </span>
          <h2 className="mt-4 font-bold">No projection yet</h2>
          <p className="mt-1 max-w-sm text-sm text-muted">
            Add a deposit to see your balance grow. You can still try the goal planner below with a monthly top-up.
          </p>
          <Button className="mt-5" onClick={() => actions.openComposer()}>Add a deposit</Button>
        </Card>
      )}

      <div className="grid items-start gap-3 md:gap-5 lg:grid-cols-2">
        {/* Your own goal can be planned; a member's is shown as they see it; the
            whole account has no goal. Keyed so the form follows the open account. */}
        {scope === 'me' && <MonthlyPlan key={`plan-${account.id}`} />}
        {scope === 'me' && <GoalPlanner key={account.id} />}
        {viewMember && <GoalCard balance={summary.balance} />}
        {hasTransactions && <DailyBreakdown ledger={ledger} today={today} />}
      </div>
    </>
  )
}
