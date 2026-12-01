import { useId, useMemo } from 'react'
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { addDays } from '../../lib/dates.js'
import { formatCompact, formatDate, formatMoney } from '../../lib/format.js'
import { useThemeColors } from '../../state/hooks.js'

function ChartTooltip({ active, payload }) {
  if (!active || !payload?.length) return null
  const row = payload[0].payload
  return (
    <div className="rounded-xl border border-line bg-surface px-3 py-2 shadow-float">
      <p className="text-xs font-medium text-muted">
        {formatDate(row.date, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}
        {row.actual == null && ' · projected'}
      </p>
      <p className="mt-0.5 text-base font-bold tabular-nums">{formatMoney(row.balance)}</p>
      <p className="text-[11px] text-muted">at the end of the day</p>
      {row.deposits > 0 && <p className="mt-1 text-xs font-semibold">Deposited {formatMoney(row.deposits)}</p>}
      {row.withdrawals > 0 && <p className="mt-1 text-xs font-semibold text-neg">Taken out {formatMoney(row.withdrawals + row.fees)}</p>}
      {row.interest > 0 && <p className="text-xs font-semibold text-brand-ink">+{formatMoney(row.interest)} interest overnight</p>}
    </div>
  )
}

/**
 * End-of-day balance for the whole ledger, from the first transaction to the
 * end of the projection: a solid line up to today, then a dashed projection.
 */
export default function BalanceChart({ ledger, today, compact = false, goal = null }) {
  const colors = useThemeColors()
  const gradientId = useId().replace(/:/g, '')

  // Years of days are thinned out (keeping today and the last day), so long views stay quick.
  const step = Math.max(1, Math.floor(ledger.length / 800))
  // Over about a year, the axis says which year.
  const long = ledger.length > 330
  const data = useMemo(() => ledger
    .filter((row, i) => i % step === 0 || row.date === today || i === ledger.length - 1 || (goal && row.date === goal.date))
    .map(row => ({
      date: row.date,
      balance: row.balance,
      interest: row.interest,
      deposits: row.deposits,
      withdrawals: row.withdrawals,
      fees: row.fees,
      actual: row.date <= today ? row.balance : null,
      projected: row.date >= today ? row.balance : null,
    }))
    // The chart starts on the first deposit: begin at zero the day before, so
    // it's a step up like every other deposit.
    .reduce((rows, row, i) => (i === 0 && ledger[0].opening === 0 && ledger[0].deposits > 0 && row.date <= today
      ? [{ date: addDays(row.date, -1), balance: 0, interest: 0, deposits: 0, withdrawals: 0, fees: 0, actual: 0, projected: null }, row]
      : [...rows, row]), []), [ledger, today, step, goal])

  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 8, right: 4, left: compact ? 4 : 0, bottom: 0 }}>
        <defs>
          <linearGradient id={`${gradientId}-a`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={colors.brand} stopOpacity={0.28} />
            <stop offset="100%" stopColor={colors.brand} stopOpacity={0} />
          </linearGradient>
          <linearGradient id={`${gradientId}-p`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={colors.ink} stopOpacity={0.06} />
            <stop offset="100%" stopColor={colors.ink} stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} stroke={colors.line} strokeDasharray="4 4" />
        <XAxis
          dataKey="date"
          axisLine={false}
          tickLine={false}
          tick={{ fontSize: 11, fill: colors.muted }}
          tickFormatter={(key) => formatDate(key, long ? { month: 'short', year: '2-digit' } : { day: 'numeric', month: 'short' })}
          minTickGap={compact ? 48 : 32}
          dy={6}
        />
        <YAxis
          axisLine={false}
          tickLine={false}
          tick={{ fontSize: 11, fill: colors.muted }}
          tickFormatter={formatCompact}
          width={compact ? 38 : 44}
          // From zero, so a deposit looks as big as it is and the growth is to scale.
          domain={[0, 'auto']}
          tickCount={compact ? 3 : 5}
        />
        <ReferenceLine
          x={today}
          stroke={colors.muted}
          strokeDasharray="2 4"
          label={{ value: 'Today', position: 'insideTopLeft', fill: colors.muted, fontSize: 11, fontWeight: 600 }}
        />
        {goal && (
          <ReferenceLine
            y={goal.target}
            stroke={colors.brand}
            strokeDasharray="4 4"
            label={{ value: 'Goal', position: 'insideBottomLeft', fill: colors.brand, fontSize: 11, fontWeight: 700 }}
          />
        )}
        {goal && <ReferenceLine x={goal.date} stroke={colors.brand} strokeDasharray="2 4" />}
        <Tooltip content={<ChartTooltip />} cursor={{ stroke: colors.muted, strokeDasharray: '3 3' }} />
        <Area type="stepAfter" dataKey="actual" stroke={colors.brand} strokeWidth={2.5} fill={`url(#${gradientId}-a)`} isAnimationActive={false} />
        <Area type="stepAfter" dataKey="projected" stroke={colors.ink} strokeWidth={2} strokeDasharray="6 5" fill={`url(#${gradientId}-p)`} isAnimationActive={false} />
      </AreaChart>
    </ResponsiveContainer>
  )
}
