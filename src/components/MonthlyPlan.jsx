import { useDeferredValue, useMemo, useState } from 'react'
import { addMonths, parseDateKey } from '../lib/dates.js'
import { formatDate, formatMoney } from '../lib/format.js'
import { levelWithdrawal, simulatePlan } from '../lib/interest.js'
import { sanitizeGoal } from '../lib/storage.js'
import { useSavings } from '../state/hooks.js'
import { Card, CardHeader } from './ui/Card.jsx'
import { Field, MoneyInput } from './ui/Field.jsx'
import { Segmented } from './ui/Segmented.jsx'

const WAYS = [{ value: 'in', label: 'Put in' }, { value: 'out', label: 'Take out' }]

const dayOfMonth = (key) => {
  const d = parseDateKey(key).getDate()
  const suffix = d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'
  return `${d}${suffix}`
}

/**
 * Monthly plan (Growth page): put in or take out an amount each month, and see
 * where it leads. It's the same monthly amount the savings goal uses, and the
 * Growth chart follows it. Saved like the goal.
 */
export function MonthlyPlan() {
  const { goal, transactions, rates, today, actions } = useSavings()
  const [way, setWay] = useState(goal.monthly < 0 ? 'out' : 'in')
  const [amount, setAmount] = useState(goal.monthly ? String(Math.abs(goal.monthly)) : '')

  const save = (nextWay, nextAmount) => {
    setWay(nextWay)
    setAmount(nextAmount)
    const value = Number(nextAmount) || 0
    actions.updateGoal(sanitizeGoal({ target: goal.target, monthly: nextWay === 'out' ? -value : value }))
  }

  // Only worked out when it's shown (it's a year of simulations).
  const level = useMemo(() => (way === 'out' ? levelWithdrawal({ transactions, rates, today }) : 0), [way, transactions, rates, today])
  const monthly = useDeferredValue(goal.monthly)
  const year = useMemo(
    () => (monthly ? simulatePlan({ transactions, rates, today, endDate: addMonths(today, 12), monthly }) : null),
    [monthly, transactions, rates, today],
  )
  const now = year?.ledger.find(r => r.date === today)?.available ?? 0
  const end = year?.ledger.at(-1).balance ?? 0

  return (
    <Card id="plan" className="scroll-mt-24">
      <CardHeader title="Monthly plan" subtitle="Put in or take out the same amount each month, and see where it leads." />
      <div className="space-y-3 p-4">
        <Segmented options={WAYS} value={way} onChange={(w) => save(w, amount)} label="Put in or take out" />
        <Field id="plan-amount" label={way === 'out' ? 'Take out each month' : 'Put in each month'} hint={`On the ${dayOfMonth(today)} of each month${parseDateKey(today).getDate() > 28 ? ' (or its last day)' : ''}, from ${formatDate(addMonths(today, 1), { day: 'numeric', month: 'short' })}.`}>
          <MoneyInput id="plan-amount" value={amount} onValueChange={(v) => save(way, v)} />
        </Field>
        {way === 'out' && level > 0 && (
          <button type="button" onClick={() => save('out', String(level))} className="w-full rounded-xl border border-brand/40 bg-brand-soft px-3 py-2.5 text-left text-sm">
            <span className="block font-semibold text-brand-ink">Keep my balance level: {formatMoney(level)} a month</span>
            <span className="block text-xs text-muted">The most you can take each month and still have today's balance a year from now, at today's rate (after the 0.2% fee{rates.some(r => r.dailyCharge) ? ' and your standing order' : ''}).</span>
          </button>
        )}
        {year && (
          <div className="rounded-2xl bg-sunken p-4">
            {year.runsOut ? (
              <>
                <p className="text-sm font-semibold text-neg">Your money lasts until {formatDate(year.runsOut, { month: 'long', year: 'numeric' })}</p>
                <p className="mt-1 text-xs text-muted">The last month takes only what's left. Take out less, or tap "Keep my balance level".</p>
              </>
            ) : (
              <>
                <p className="text-sm text-muted">In 1 year you'll have</p>
                <p className="mt-0.5 text-xl font-extrabold tracking-tight tabular-nums">{formatMoney(end)}</p>
                <p className={`text-sm font-semibold ${end >= now ? 'text-brand-ink' : 'text-neg'}`}>
                  {end >= now ? '+' : '−'}{formatMoney(Math.abs(end - now))} from today
                </p>
              </>
            )}
            <p className="mt-3 border-t border-line pt-3 text-xs text-muted">
              {monthly > 0 ? 'Put in' : 'Taken out, with the 0.2% fees,'} over {year.runsOut ? 'that time' : 'the year'}: <span className="font-semibold text-ink">{formatMoney(year.moved)}</span>. The chart above follows this plan.
            </p>
          </div>
        )}
      </div>
    </Card>
  )
}
