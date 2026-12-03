import { Check, Clock, X } from 'lucide-react'
import { formatDate, formatMoney } from '../../lib/format.js'
import { useSavings } from '../../state/hooks.js'
import { Card, CardHeader } from '../ui/Card.jsx'

const what = (t) => `${t.type === 'deposit' ? 'Deposit' : 'Withdrawal'} ${formatMoney(t.amount)} · ${formatDate(t.date, { day: 'numeric', month: 'short' })}`

function Row({ title, detail, onApprove, onReject, onCancel, onOpen }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <button type="button" disabled={!onOpen} onClick={onOpen} className="min-w-0 flex-1 text-left disabled:cursor-default">
        <span className="block truncate text-sm font-semibold">{title}</span>
        <span className="block truncate text-xs text-muted">{detail}</span>
      </button>
      {onApprove ? (
        <span className="flex flex-shrink-0 gap-1.5">
          <button type="button" onClick={onReject} aria-label={`Reject: ${title}`} className="flex h-9 w-9 items-center justify-center rounded-lg bg-neg-soft text-neg">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
          <button type="button" onClick={onApprove} aria-label={`Approve: ${title}`} className="flex h-9 items-center gap-1 rounded-lg bg-brand px-3 text-sm font-semibold text-on-brand">
            <Check className="h-4 w-4" aria-hidden="true" /> Approve
          </button>
        </span>
      ) : (
        <span className="flex flex-shrink-0 items-center gap-2 text-xs font-semibold text-accent">
          <Clock className="h-3.5 w-3.5" aria-hidden="true" /> Waiting
          {onCancel && <button type="button" onClick={onCancel} className="text-muted underline">Cancel</button>}
        </span>
      )}
    </li>
  )
}

/**
 * What's waiting for the owner's approval: new entries, changes and people who
 * want to join. The owner approves or rejects; members see their own waiting.
 */
export function ApprovalsCard({ onLeave = null }) {
  const { account, isOwner, me, memberName, actions } = useSavings()
  if (!account.cloud) return null
  const entries = account.pending ?? []
  const changes = account.changes ?? []
  const joins = isOwner ? account.joinRequests ?? [] : []
  const count = entries.length + changes.length + joins.length
  if (!count) return null
  const name = (id) => (id === me ? 'You' : memberName(id))

  return (
    <Card className="mb-3 overflow-hidden border-accent/40 md:mb-5">
      <CardHeader
        title={isOwner ? `${count} waiting for your approval` : 'Waiting for the owner'}
        subtitle={isOwner ? "They don't count until you approve them." : "These don't count until the owner approves them."}
        className="pb-2"
      />
      <ul className="divide-y divide-line border-t border-line">
        {joins.map(j => (
          <Row key={`j${j.userId}`} title={`${j.name || 'Someone'} wants to join`} detail={`Asked ${formatDate(j.createdAt.slice(0, 10))}`}
            onApprove={() => actions.decide('join', j.userId, true)} onReject={() => actions.decide('join', j.userId, false)} />
        ))}
        {entries.map(t => (
          <Row key={t.id} title={`${name(t.memberId)}: new ${t.type}`} detail={what(t)}
            onOpen={t.memberId === me && !isOwner ? () => { onLeave?.(); actions.editTransaction(t) } : null}
            onApprove={isOwner ? () => actions.decide('entry', t.id, true) : null} onReject={() => actions.decide('entry', t.id, false)} />
        ))}
        {changes.map(c => {
          const t = account.transactions.find(x => x.id === c.transactionId)
          if (!t) return null
          const v = c.values
          const day = (d) => formatDate(d, { day: 'numeric', month: 'short' })
          const detail = c.kind === 'delete' ? `Delete: ${what(t)}`
            : [v.type !== t.type && `${t.type} → ${v.type}`, `${formatMoney(t.amount)} → ${formatMoney(v.amount)}`, v.date !== t.date && `${day(t.date)} → ${day(v.date)}`].filter(Boolean).join(' · ')
          return (
            <Row key={`c${c.transactionId}`} title={`${name(t.memberId)}: ${c.kind === 'delete' ? 'delete' : 'change'}`} detail={detail}
              onApprove={isOwner ? () => actions.decide('change', c.transactionId, true) : null} onReject={() => actions.decide('change', c.transactionId, false)}
              onCancel={!isOwner && t.memberId === me ? () => actions.cancelChange(c.transactionId) : null} />
          )
        })}
      </ul>
    </Card>
  )
}
