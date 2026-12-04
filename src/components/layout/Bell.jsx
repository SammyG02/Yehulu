import { useState } from 'react'
import { Bell as BellIcon } from 'lucide-react'
import { useNavigate } from 'react-router'
import { toDateKey } from '../../lib/dates.js'
import { formatDate } from '../../lib/format.js'
import { useSavings } from '../../state/hooks.js'
import { ApprovalsCard } from '../accounts/ApprovalsCard.jsx'
import { Sheet } from '../ui/Sheet.jsx'

const when = (iso) => {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`
  return formatDate(toDateKey(new Date(iso)), { day: 'numeric', month: 'short' })
}

/**
 * The bell: what waits for you (approvals), and your notices (decisions, money
 * added to shared accounts), kept for 90 days. Signed in only.
 */
export function Bell() {
  const { cloudMode, notices, accounts, account, actions } = useSavings()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  if (!cloudMode || !notices) return null

  // Waiting for you as the owner, in any account.
  const waitingIn = (a) => (a.role === 'owner' ? (a.pending?.length ?? 0) + (a.changes?.length ?? 0) + (a.joinRequests?.length ?? 0) : 0)
  const waiting = accounts.reduce((n, a) => n + waitingIn(a), 0)
  const elsewhere = accounts.filter(a => a.id !== account.id && waitingIn(a) > 0).map(a => [a, waitingIn(a)])
  const unread = notices.filter(n => !n.readAt)
  // Requests are counted as waiting while they wait; their notice isn't counted
  // again. Your own entries and imports are a record of what you did, not news.
  const count = waiting + unread.filter(n => !['ask', 'mine', 'import'].includes(n.kind)).length

  // What's new stays marked while you read it; it's read once you close.
  const close = () => {
    setOpen(false)
    if (unread.length) actions.readNotices(unread.map(n => n.id))
  }
  const go = (n) => {
    close()
    if (n.accountId && n.accountId !== account.id && accounts.some(a => a.id === n.accountId)) actions.switchAccount(n.accountId)
    navigate(n.url || '/')
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={count ? `Notifications, ${count} new` : 'Notifications'}
        className="relative flex h-10 w-10 items-center justify-center rounded-full text-muted transition hover:bg-sunken hover:text-ink"
      >
        <BellIcon className="h-5 w-5" aria-hidden="true" />
        {count > 0 && (
          <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-neg px-1 text-[10px] font-bold text-white">
            {count > 9 ? '9+' : count}
          </span>
        )}
      </button>
      <Sheet open={open} onClose={close} title="Notifications">
        <ApprovalsCard onLeave={close} />
        {/* Waiting in your other accounts: open one to approve there. */}
        {elsewhere.length > 0 && (
          <ul className="mb-3 space-y-2">
            {elsewhere.map(([a, n]) => (
              <li key={a.id}>
                <button type="button" onClick={() => { actions.switchAccount(a.id); close(); navigate('/') }} className="flex w-full items-center justify-between rounded-xl bg-accent-soft px-3 py-2.5 text-left text-sm font-semibold text-accent">
                  <span>{n} waiting in {a.name}</span><span>Open</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {notices.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">Nothing yet. Approvals and money added to shared accounts show here.</p>
        ) : (
          <ul className="-mx-2 divide-y divide-line">
            {notices.map(n => (
              <li key={n.id}>
                <button type="button" onClick={() => go(n)} className="flex w-full gap-3 rounded-xl px-2 py-3 text-left hover:bg-sunken">
                  <span className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${n.readAt ? 'bg-transparent' : 'bg-brand'}`} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="text-sm font-semibold">{n.title}</span>
                      <span className="flex-shrink-0 text-xs text-muted">{when(n.createdAt)}</span>
                    </span>
                    <span className="block text-sm text-muted">{n.body}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Sheet>
    </>
  )
}
