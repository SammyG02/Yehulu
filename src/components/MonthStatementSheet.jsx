import { useMemo } from 'react'
import { Share2 } from 'lucide-react'
import { formatDate, formatMoney } from '../lib/format.js'
import { monthStatement } from '../lib/interest.js'
import { useSavings } from '../state/hooks.js'
import { Button } from './ui/Button.jsx'
import { Sheet } from './ui/Sheet.jsx'

const day = (key) => formatDate(key, { day: 'numeric', month: 'short' })

/**
 * One month at a glance, from Activity: where it started, what came in and
 * went out, the interest, and where it ended. It can be shared as text (to
 * Telegram, a message...) to check against the bank or send to a member.
 */
export function MonthStatementSheet({ month, ledger, onClose }) {
  const { account, today, scope, viewMember, actions } = useSavings()
  const s = useMemo(() => (month ? monthStatement(ledger, month, today) : null), [ledger, month, today])
  const title = month ? formatDate(`${month}-01`, { month: 'long', year: 'numeric' }) : ''
  const whose = viewMember ? viewMember.name : scope === 'all' && account.cloud ? 'Everyone' : null

  const rows = s ? [
    [`Start · ${day(s.from)}`, formatMoney(s.opening), 'start'],
    ['Money in', `+${formatMoney(s.deposits)}`, 'in'],
    ['Money out', `−${formatMoney(s.withdrawals)}`, 'out'],
    ...(s.fees > 0 ? [['Withdrawal fees (0.2%)', `−${formatMoney(s.fees)}`, 'out']] : []),
    ...(s.charges > 0 ? [['Standing order', `−${formatMoney(s.charges)}`, 'out']] : []),
    [s.current ? 'Interest so far' : 'Interest', `+${formatMoney(s.interest)}`, 'in'],
    [s.current ? `Now · ${day(s.to)}` : `End · ${day(s.to)}`, formatMoney(s.closing), 'end'],
  ] : []

  const share = async () => {
    const text = [
      `Yehulu · ${account.name}${whose ? ` · ${whose}` : ''}`,
      `${title}${s.current ? ' (so far)' : ''}`,
      '',
      ...rows.map(([label, value]) => `${label}: ${value}`),
      ...(s.interest > 0 ? ['', `Interest is after the service charge (${formatMoney(s.serviceCharge)}).`] : []),
    ].join('\n')
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ title: `${account.name} · ${title}`, text }) } catch { /* closed */ }
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      actions.showToast('Statement copied')
    } catch {
      window.prompt('Copy this statement:', text)
    }
  }

  return (
    <Sheet open={!!s} onClose={onClose} title={title}>
      {s && (
        <>
          {whose && <p className="-mt-3 mb-3 text-sm text-muted">{whose}</p>}
          <dl className="divide-y divide-line rounded-2xl bg-sunken px-4">
            {rows.map(([label, value, kind]) => (
              <div key={label} className="flex items-baseline justify-between gap-3 py-2.5">
                <dt className={kind === 'start' || kind === 'end' ? 'text-sm font-semibold' : 'text-sm text-muted'}>{label}</dt>
                <dd className={`tabular-nums ${kind === 'end' ? 'text-lg font-extrabold' : kind === 'start' ? 'font-bold' : kind === 'in' ? 'font-semibold text-brand-ink' : 'font-semibold text-neg'}`}>{value}</dd>
              </div>
            ))}
          </dl>
          {s.interest > 0 && (
            <p className="mt-2 px-1 text-xs text-muted">Interest is after the service charge ({formatMoney(s.serviceCharge)}).</p>
          )}
          {s.current && <p className="mt-1 px-1 text-xs text-muted">Today's interest is added tonight.</p>}
          <Button className="mt-4 w-full" onClick={share}>
            <Share2 className="h-4 w-4" aria-hidden="true" /> Share
          </Button>
        </>
      )}
    </Sheet>
  )
}
