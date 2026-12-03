import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useToday } from '../hooks/useToday.js'
import { AuthContext, ConfirmContext, SavingsContext } from './contexts.js'
import { cloudApi, fetchAccounts, fetchNotices, seenOf } from '../lib/cloud.js'
import { importChoices, planImport, planRemoval } from '../lib/statement.js'
import { planLink } from '../lib/linkMembers.js'
import { toDateKey } from '../lib/dates.js'
import { sanitizeCharges } from '../lib/charge.js'
import { formatDate, formatMoney } from '../lib/format.js'
import { findNewOverdraft, periodOn, simulateLedger, summarize } from '../lib/interest.js'
import {
  emptyAccount, emptyState, loadState, MAX_ACCOUNTS, nameTaken, newId, memberRateList, plainRatesOf, ratesOf, sanitizeRates, saveState, SERVICE_CHARGE, STORAGE_KEY, toRates,
} from '../lib/storage.js'
import { supabase } from '../lib/supabase.js'

/**
 * The single source of truth for the app: every saving account, which one is
 * open, and every action that changes them. Pages read it with useSavings()
 * from hooks.js; nothing else writes to storage.
 *
 * Signed out, accounts live on the device (localStorage). Signed in, they live
 * in Supabase and can be shared: changes show at once and are saved in the
 * background; if saving fails, the app reloads from the server and says so.
 * (Statement imports are the exception: saved first, then shown.)
 *
 * `account`, `goal`, `transactions` and `rates` are always the open account's.
 * In a shared account `transactions` are the signed-in person's own (their
 * balance and interest); `allTransactions` are every one they may see.
 */

/** `promise`, or null if it takes longer than `ms`. */
const within = (ms, promise) => {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
const REFRESH_WAIT = 15000

const activeOf = (state) => state.accounts.find(a => a.id === state.activeId) ?? state.accounts[0]

/** Applies `fn` to one account (the open one unless `id` is given). */
const withAccount = (state, fn, id = state.activeId) => ({
  ...state,
  accounts: state.accounts.map(a => (a.id === id ? fn(a) : a)),
})

// Each member earns interest on their own money, so balance checks only look
// at one member's transactions. On the device there are no members (null).
const memberOf = (txn) => txn.memberId ?? null
const ofMember = (list, memberId) => list.filter(t => memberOf(t) === memberId)
// Approvals on and you're not the owner: your entries and changes wait for them.
const waitsForOwner = (account) => Boolean(account.cloud && account.approvals && account.role !== 'owner')

/**
 * The goal a new deposit takes your balance past today, or null: the balance
 * before and after it, worked out the app's usual way.
 */
function goalReachedBy(account, memberId, record, today) {
  const target = Number(account.goal?.target) || 0
  if (!(target > 0) || record.date > today) return null
  const mine = ofMember(account.transactions, memberId)
  const rates = ratesOf(account, memberId)
  const balance = (list) => (list.length
    ? summarize(simulateLedger({ transactions: list, rates, fromDate: today, endDate: today }), today).balance
    : 0)
  return balance(mine) < target && balance([...mine, record]) >= target ? target : null
}

/** Tells your other phones about a goal you just reached (see api/push/goal.js). */
async function notifyGoal(accountId, target) {
  try {
    const { data } = await supabase.auth.getSession()
    const token = data.session?.access_token
    if (!token) return
    const reg = await navigator.serviceWorker?.getRegistration('/')
    const thisPhone = (await reg?.pushManager?.getSubscription())?.endpoint ?? null
    await fetch('/api/push/goal', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: accountId, target, this_phone: thisPhone }),
    })
  } catch { /* the in-app celebration already happened */ }
}

/**
 * Approvals (see api/push/approval.js): { asked: 'entry' | 'change' | 'join', id }
 * tells the owner something waits; { decided: accountId } tells members what
 * the owner decided. Best effort: never blocks anything.
 */
async function notifyApproval(message) {
  try {
    const { data } = await supabase.auth.getSession()
    const token = data.session?.access_token
    if (!token) return
    await fetch('/api/push/approval', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    })
  } catch { /* the app shows what waits anyway */ }
}

/** Asks the server to notify the others in a shared account (see api/push/activity.js). */
async function notifyShared(transactionId) {
  try {
    const { data } = await supabase.auth.getSession()
    const token = data.session?.access_token
    if (!token) return
    await fetch('/api/push/activity', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction_id: transactionId }),
    })
  } catch { /* notifications are a bonus; the money is saved either way */ }
}

const CLOUD_ACTIVE_KEY = 'yehuluCloudActive'
const readCloudActive = () => { try { return localStorage.getItem(CLOUD_ACTIVE_KEY) } catch { return null } }
const writeCloudActive = (id) => { try { localStorage.setItem(CLOUD_ACTIVE_KEY, id) } catch { /* ignore */ } }

const api = supabase ? cloudApi(supabase) : null

// Remembers that this device's accounts were already copied for a person, so
// the upload offer doesn't make duplicates.
const uploadedKey = (userId) => `yehuluUploaded:${userId}`
const wasUploaded = (userId) => { try { return Boolean(userId && localStorage.getItem(uploadedKey(userId))) } catch { return false } }
// This device's own accounts go to the first person who signs in here, not to
// every Google account added later.
const uploadedByAnyone = () => { try { return Object.keys(localStorage).some(k => k.startsWith('yehuluUploaded:')) } catch { return false } }
const markUploaded = (userId) => { try { localStorage.setItem(uploadedKey(userId), '1') } catch { /* ignore */ } }

export function SavingsProvider({ children }) {
  const today = useToday()
  const auth = useContext(AuthContext)
  const confirm = useContext(ConfirmContext)
  const userId = auth?.user?.id ?? null
  const cloudMode = Boolean(userId)

  // Device data. Read synchronously on first render so a save can never
  // overwrite stored data with an empty initial state.
  const [localData, setLocalData] = useState(loadState)
  // Signed-in data: null until loaded.
  const [cloudData, setCloudData] = useState(null)
  const [cloudError, setCloudError] = useState(null)

  const data = cloudMode && cloudData ? cloudData : localData
  // Always holds the latest data of the current mode, even between a change
  // and the next render. Validation reads from here.
  const dataRef = useRef(data)
  dataRef.current = data
  const modeRef = useRef(cloudMode)
  modeRef.current = cloudMode
  const userRef = useRef(userId)
  userRef.current = userId

  const setData = useCallback((update) => {
    const next = typeof update === 'function' ? update(dataRef.current) : update
    dataRef.current = next
    if (modeRef.current) setCloudData(next)
    else setLocalData(next)
  }, [])

  const [composer, setComposer] = useState(null)
  const [toast, setToast] = useState(null)
  const toastTimer = useRef(null)

  useEffect(() => saveState(localData), [localData])

  // Keep several open tabs in sync (device data).
  useEffect(() => {
    const onStorage = (e) => { if (e.key === STORAGE_KEY) setLocalData(loadState()) }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const showToast = useCallback((message, action = null) => {
    clearTimeout(toastTimer.current)
    setToast({ id: Date.now(), message, action })
    toastTimer.current = setTimeout(() => setToast(null), action ? 6000 : 3000)
  }, [])

  const dismissToast = useCallback(() => {
    clearTimeout(toastTimer.current)
    setToast(null)
  }, [])

  // ---- cloud loading -------------------------------------------------------

  /**
   * Reloads everything from Supabase, keeping the open account if it still
   * exists. Returns the accounts, or null. Never shows what's out of date: an
   * answer that comes after you signed out or switched, or after a later
   * request was already shown, is not used.
   */
  const reloads = useRef({ started: 0, shown: 0 })
  // The bell's notices: answers are used in the order the requests were made,
  // and what was read here stays read even if an answer from before says not.
  const noticeTurns = useRef({ started: 0, shown: 0 })
  const readHere = useRef(new Set())
  const SKIP = useRef(Symbol('older answer')).current
  /** The latest notices: an array, null (the database has none, migration 020), undefined (couldn't fetch), or SKIP. */
  const latestNotices = useCallback(async () => {
    const turn = ++noticeTurns.current.started
    const fetched = await fetchNotices(supabase)
    if (fetched === undefined || turn < noticeTurns.current.shown) return fetched === undefined ? undefined : SKIP
    noticeTurns.current.shown = turn
    return fetched && fetched.map(n => (!n.readAt && readHere.current.has(n.id) ? { ...n, readAt: 'here' } : n))
  }, [SKIP])
  const openNext = useRef(null) // an account just saved, to open as soon as it's here
  const reload = useCallback(async () => {
    if (!api || !userId) return null
    const turn = ++reloads.current.started
    try {
      const [accounts, fetched] = await Promise.all([fetchAccounts(supabase, userId), latestNotices()])
      // Couldn't fetch the notices just now, or a newer answer is already shown: keep those.
      const notices = fetched === undefined || fetched === SKIP ? dataRef.current.notices : fetched
      if (userRef.current !== userId) return null
      if (turn < reloads.current.shown) return accounts
      reloads.current.shown = turn
      setCloudError(null)
      const wanted = [openNext.current, dataRef.current.activeId, readCloudActive()].find(id => accounts.some(a => a.id === id))
      if (wanted === openNext.current) openNext.current = null
      setData({ version: 4, activeId: wanted ?? accounts[0]?.id ?? null, accounts, notices })
      return accounts
    } catch (err) {
      if (userRef.current === userId && turn > reloads.current.shown) setCloudError(err.message)
      return null
    }
  }, [userId, setData, latestNotices, SKIP])

  /** Copies every device account that has something in it to Supabase. */
  const uploadLocal = useCallback(async () => {
    const local = loadState()
    const worth = local.accounts.filter(a => a.transactions.length > 0 || a.goal.target)
    for (const a of worth) {
      const id = newId()
      await api.createAccount({
        id,
        name: a.name,
        rates: a.rates,
        goal: a.goal,
        // Fresh ids: old saves may have ids the database won't accept.
        transactions: a.transactions.map(t => ({ ...t, id: newId() })),
      }, userId)
      // The money is what matters: without migration 017 the charge is just left off.
      if (a.charges?.length) await api.setCharges(id, userId, a.charges).catch(() => {})
    }
    markUploaded(userId)
    return worth.length
  }, [userId])

  // Load on sign-in. A first sign-in with nothing in the cloud uploads this
  // device's accounts, or starts one empty account (unless joining a friend's).
  useEffect(() => {
    // Switching to another person: drop the last one's data straight away.
    setCloudData(null)
    setCloudError(null)
    openNext.current = null
    if (!userId) return
    let cancelled = false
    ;(async () => {
      const accounts = await reload()
      if (cancelled || !accounts || accounts.length > 0) return
      try {
        const uploaded = uploadedByAnyone() ? 0 : await uploadLocal()
        if (uploaded === 0 && !window.location.pathname.startsWith('/join/')) {
          await api.createAccount(emptyAccount(toDateKey(new Date()), { id: newId() }), userId)
        }
        if (cancelled) return
        await reload()
        if (uploaded) showToast(`${uploaded} account${uploaded === 1 ? '' : 's'} uploaded from this device`)
      } catch (err) {
        if (!cancelled) setCloudError(err.message)
      }
    })()
    return () => { cancelled = true }
  }, [userId, reload, uploadLocal, showToast])

  // Coming back to the app: the live connection may have dropped while the
  // phone slept, so fetch the latest.
  useEffect(() => {
    if (!api || !userId) return
    const onVisible = () => { if (document.visibilityState === 'visible') reload() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [userId, reload])

  // Live updates: when anyone changes a shared account, reload (debounced).
  useEffect(() => {
    if (!api || !userId) return
    let timer
    const later = () => { clearTimeout(timer); timer = setTimeout(reload, 200) }
    const channel = supabase.channel(`yehulu-${userId}`)
    for (const table of ['accounts', 'account_members', 'rates', 'transactions']) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, later)
    }
    channel.subscribe()
    return () => {
      clearTimeout(timer)
      supabase.removeChannel(channel)
    }
  }, [userId, reload])

  // Approval requests (migration 018): their own channel, joined only when
  // the database has them, so a missing table can't stop the one above.
  const hasApprovals = Boolean(cloudData?.accounts?.some(a => a.approvalsReady))
  useEffect(() => {
    if (!api || !userId || !hasApprovals) return
    let timer
    const later = () => { clearTimeout(timer); timer = setTimeout(reload, 200) }
    const channel = supabase.channel(`yehulu-approvals-${userId}`)
    for (const table of ['pending_changes', 'join_requests']) channel.on('postgres_changes', { event: '*', schema: 'public', table }, later)
    channel.subscribe()
    return () => {
      clearTimeout(timer)
      supabase.removeChannel(channel)
    }
  }, [userId, hasApprovals, reload])

  // The bell's notices: their own channel, joined only once the database has
  // them (a missing table would stop the channel above), and only they are
  // fetched again when they change.
  // Joined unless the database is known to have no notices (null); while
  // they couldn't be fetched (undefined), it keeps trying.
  const noticesState = cloudData ? cloudData.notices : null
  const hasNotices = noticesState !== null
  const noticesUnknown = noticesState === undefined
  useEffect(() => {
    if (!api || !userId || !hasNotices) return
    let timer
    const refresh = async () => {
      const notices = await latestNotices()
      if (userRef.current === userId && notices !== undefined && notices !== SKIP) setData(d => ({ ...d, notices }))
    }
    const later = () => { clearTimeout(timer); timer = setTimeout(refresh, 200) }
    const channel = supabase.channel(`yehulu-notices-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notices' }, later)
      .subscribe()
    return () => {
      clearTimeout(timer)
      supabase.removeChannel(channel)
    }
  }, [userId, hasNotices, setData, latestNotices, SKIP])
  // Not fetched yet: try again every 20 seconds until it works.
  useEffect(() => {
    if (!api || !userId || !noticesUnknown) return
    const timer = setInterval(async () => {
      const notices = await latestNotices()
      if (userRef.current === userId && notices !== undefined && notices !== SKIP) setData(d => ({ ...d, notices }))
    }, 20000)
    return () => clearInterval(timer)
  }, [userId, noticesUnknown, setData, latestNotices, SKIP])

  /** Runs a cloud save in the background. On failure: say so, then reload. */
  const remote = useCallback((run) => {
    if (!modeRef.current || !api) return
    Promise.resolve()
      .then(run)
      .catch((err) => {
        showToast(`Couldn't save: ${err.message}`)
        reload()
      })
  }, [showToast, reload])

  // A signed-in import being saved: null, { message: null } while it saves, or
  // { message } if it failed. It covers the whole screen (ImportProgress), so
  // nothing else can be changed meanwhile.
  const [importing, setImporting] = useState(null)
  const saving = useRef(false)
  const dismissImport = useCallback(() => setImporting(null), [])

  /**
   * Saves an import, then shows what the database holds and opens the account.
   * Resolves to { accountId, added, account (null if it couldn't be fetched) } or { error }.
   */
  const saveImport = useCallback(async (request) => {
    if (saving.current) return { error: 'Another import is still being saved.' }
    saving.current = true
    setImporting({ message: null })
    let result = null
    let error = null
    try {
      result = await api.saveImport(request)
      if (userRef.current === userId) openNext.current = result.accountId
    } catch (err) {
      error = err.message
    }
    const accounts = await within(REFRESH_WAIT, reload())
    saving.current = false
    if (userRef.current !== userId) {
      // Signed out or switched in another tab: nothing here is theirs to see.
      setImporting(null)
      return { error: 'You signed out or switched account.' }
    }
    setImporting(error ? { message: error } : null)
    if (error) return { error }
    writeCloudActive(result.accountId)
    return { ...result, account: accounts?.find(a => a.id === result.accountId) ?? null }
  }, [userId, reload])

  // ---- derived -------------------------------------------------------------

  const cloudStatus = !auth?.enabled ? 'off'
    : !auth.ready ? 'loading'
      : !cloudMode ? 'off'
        : cloudError && !cloudData ? 'error'
          : !cloudData ? 'loading'
            : cloudData.accounts.length > 0 ? 'ready' : 'empty'

  // While the cloud loads, `data` is the device's; the app shows a loader then.
  const account = (data.accounts.length ? activeOf(data) : null) ?? localData.accounts[0]
  const me = cloudMode ? userId : null
  const mine = useMemo(
    () => (account.cloud ? ofMember(account.transactions, me) : account.transactions),
    [account, me],
  )
  const isOwner = !account.cloud || account.role === 'owner'
  // A shared account: more than one member (or the chance to invite some).
  const shared = Boolean(account.cloud && account.members?.length > 1)
  // In a shared account the owner (and members, if the owner allows it) can
  // look at the whole account or just their own money. The owner starts on
  // the whole account: it's their account.
  const canSeeAll = shared && (isOwner || Boolean(account.membersSeeAll))
  // `scope` is 'all', 'me', or another member's id ("view as" that member).
  const [scopeChoice, setScopeChoice] = useState({})
  const wanted = scopeChoice[account.id] ?? (isOwner ? 'all' : 'me')
  const scope = !canSeeAll ? 'me'
    : wanted === 'all' || wanted === 'me' || (wanted !== me && account.members?.some(m => m.id === wanted)) ? wanted
      : 'me'
  const setScope = useCallback((next) => setScopeChoice(c => ({ ...c, [account.id]: next })), [account.id])
  const viewMember = scope === 'all' || scope === 'me' ? null : account.members.find(m => m.id === scope)
  const viewTransactions = useMemo(
    () => (scope === 'all' ? account.transactions : viewMember ? ofMember(account.transactions, viewMember.id) : mine),
    [scope, viewMember, account.transactions, mine],
  )
  // One list per person, for the whole-account ledger.
  const viewGroups = useMemo(() => {
    if (scope !== 'all') return [{ transactions: viewTransactions, rates: ratesOf(account, viewMember?.id ?? me) }]
    const byMember = new Map()
    for (const t of account.transactions) byMember.set(t.memberId, [...(byMember.get(t.memberId) ?? []), t])
    return [...byMember].map(([id, transactions]) => ({ transactions, rates: ratesOf(account, id) }))
  }, [scope, viewTransactions, viewMember, me, account])
  const viewGoal = useMemo(
    () => (viewMember ? (viewMember.goal ?? { target: null, monthly: 0 }) : account.goal),
    [viewMember, account.goal],
  )
  const canEdit = useCallback((txn) => !account.cloud || isOwner || txn.memberId === me, [account.cloud, isOwner, me])
  const memberName = useCallback((id) => {
    if (id === me) return 'You'
    return account.members?.find(m => m.id === id)?.name ?? 'Former member'
  }, [account.members, me])
  // The rates of the person in view (yours, or the member you view as): their
  // own if the owner set one, else the account's. `currentRate` is always the
  // account's (the one Settings edits); `viewRate` is what the person earns today.
  const viewPerson = viewMember?.id ?? me
  const rates = useMemo(() => ratesOf(account, viewPerson), [account, viewPerson])
  const currentRate = useMemo(() => periodOn(account.rates, today), [account.rates, today])
  const viewRate = useMemo(() => periodOn(memberRateList(account, viewPerson), today), [account, viewPerson, today])

  // ---- transactions --------------------------------------------------------

  /**
   * Checks a change against the latest data, for one member. Only a change
   * that creates or deepens an overdraft is rejected; one that already exists
   * in the history doesn't block anything else.
   */
  const newOverdraft = useCallback((memberId, nextList) => {
    const current = activeOf(dataRef.current)
    return findNewOverdraft(ofMember(current.transactions, memberId), ofMember(nextList, memberId), ratesOf(current, memberId))
  }, [])
  const overdraftError = useCallback((memberId, nextList) => {
    const date = newOverdraft(memberId, nextList)
    return date ? `Not enough money. The balance would go below zero on ${formatDate(date)}.` : null
  }, [newOverdraft])

  const label = (txn) => `${txn.type === 'deposit' ? 'Deposit' : 'Withdrawal'} of ${formatMoney(txn.amount)}`

  /** Returns an error message, or null on success. `txn.memberId`: whose money (owner only). */
  const addTransaction = useCallback((txn) => {
    const current = activeOf(dataRef.current)
    const memberId = current.cloud ? (txn.memberId ?? userId) : null
    const record = { ...txn, id: newId() }
    if (current.cloud) record.memberId = memberId
    else delete record.memberId
    const error = overdraftError(memberId, [...current.transactions, record])
    if (error) return error
    // Approvals on: a member's entry waits for the owner and doesn't count yet.
    if (waitsForOwner(current)) {
      setData(d => withAccount(d, a => ({ ...a, pending: [...(a.pending ?? []), record] })))
      remote(async () => { await api.addTransaction(current.id, record); notifyApproval({ asked: 'entry', id: record.id }) })
      showToast(`${label(txn)} sent to the owner for approval`)
      return null
    }
    setData(d => withAccount(d, a => ({ ...a, transactions: [...a.transactions, record] })))
    // Your own deposit taking you past your goal: celebrate now (and tell your
    // other phones), instead of waiting for the next morning's notification.
    const reached = record.type === 'deposit' && (!current.cloud || memberId === userId)
      ? goalReachedBy(current, memberId, record, today) : null
    const celebrate = () => showToast(`🎉 Goal reached! ${current.name} passed your Br ${Math.round(reached).toLocaleString('en-US')} goal`)
    remote(async () => {
      await api.addTransaction(current.id, record)
      // Signed in: celebrate only once the deposit is really saved.
      if (reached) { celebrate(); notifyGoal(current.id, reached) }
      // Shared account: let the others know (best effort; never blocks saving).
      if (record.type === 'deposit' && current.members?.length > 1) notifyShared(record.id)
    })
    if (reached && !current.cloud) celebrate()
    else showToast(`${label(txn)} added`)
    return null
  }, [userId, today, setData, overdraftError, remote, showToast])

  /** Returns an error message, or null on success. */
  const updateTransaction = useCallback((id, changes) => {
    const current = activeOf(dataRef.current)
    const allowed = { ...changes }
    delete allowed.memberId
    // Your own entry that's still waiting: change it freely (it still waits).
    const waiting = (current.pending ?? []).find(t => t.id === id)
    if (waiting) {
      setData(d => withAccount(d, a => ({ ...a, pending: a.pending.map(t => (t.id === id ? { ...t, ...allowed } : t)) })))
      remote(() => api.updateTransaction(id, { ...waiting, ...allowed, hadNoFee: Boolean(waiting.noFee) }))
      showToast('Transaction updated')
      return null
    }
    const original = current.transactions.find(t => t.id === id)
    if (!original) return 'This transaction no longer exists.'
    // Approvals on: a member asks the owner instead.
    if (waitsForOwner(current)) {
      const values = { ...original, ...allowed }
      setData(d => withAccount(d, a => ({ ...a, changes: [...(a.changes ?? []).filter(c => c.transactionId !== id), { transactionId: id, kind: 'edit', values }] })))
      remote(async () => { await api.requestChange(id, 'edit', values); notifyApproval({ asked: 'change', id }) })
      showToast('Change sent to the owner for approval')
      return null
    }
    // Whose money it is never changes on edit.
    const apply = (list) => list.map(t => (t.id === id ? { ...t, ...allowed } : t))
    const error = overdraftError(memberOf(original), apply(current.transactions))
    if (error) return error
    setData(d => withAccount(d, a => ({ ...a, transactions: apply(a.transactions) })))
    remote(() => api.updateTransaction(id, { ...original, ...allowed, hadNoFee: Boolean(original.noFee) }))
    showToast('Transaction updated')
    return null
  }, [setData, overdraftError, remote, showToast])

  /** Resolves to true if deleted. Asks first when it's someone else's or would leave a balance below zero. */
  const deleteTransaction = useCallback(async (txn) => {
    const current = activeOf(dataRef.current)
    if ((current.pending ?? []).some(t => t.id === txn.id)) {
      setData(d => withAccount(d, a => ({ ...a, pending: a.pending.filter(t => t.id !== txn.id) })))
      remote(() => api.deleteTransaction(txn.id))
      showToast(`${label(txn)} deleted`)
      return true
    }
    if (waitsForOwner(current)) {
      setData(d => withAccount(d, a => ({ ...a, changes: [...(a.changes ?? []).filter(c => c.transactionId !== txn.id), { transactionId: txn.id, kind: 'delete', values: null }] })))
      remote(async () => { await api.requestChange(txn.id, 'delete', null); notifyApproval({ asked: 'change', id: txn.id }) })
      showToast('Deletion sent to the owner for approval')
      return true
    }
    const remaining = current.transactions.filter(t => t.id !== txn.id)
    const overdraft = newOverdraft(memberOf(txn), remaining)
    const owner = txn.memberId && txn.memberId !== userId
      ? current.members?.find(m => m.id === txn.memberId)?.name ?? 'another member'
      : null
    if (overdraft || owner) {
      const reasons = [
        owner && `This is ${owner}'s ${txn.type}. They'll see it disappear.`,
        overdraft && `It leaves the balance below zero on ${formatDate(overdraft)}.`,
      ].filter(Boolean)
      const ok = await confirm({
        title: `Delete this ${txn.type}?`,
        message: reasons.join(' '),
        confirmLabel: 'Delete',
        danger: true,
      })
      if (!ok) return false
    }
    setData(d => withAccount(d, a => ({ ...a, transactions: a.transactions.filter(t => t.id !== txn.id) })))
    remote(() => api.deleteTransaction(txn.id))
    showToast(`${label(txn)} deleted`, {
      label: 'Undo',
      // Back into the account it came from, even if another one is open now.
      onClick: () => {
        setData(d => withAccount(d, a => ({ ...a, transactions: [...a.transactions, txn] }), current.id))
        remote(() => api.addTransaction(current.id, txn))
      },
    })
    return true
  }, [userId, confirm, setData, newOverdraft, remote, showToast])

  // ---- rates and goal ------------------------------------------------------

  /**
   * Replaces the rate history (owner only). If the new rates would push anyone
   * below zero where they weren't before, asks first. Resolves to true if saved.
   */
  const changeRates = useCallback(async (nextRates, message = 'Rate saved') => {
    const current = activeOf(dataRef.current)
    const next = sanitizeRates(nextRates)
    if (next.length === 0) return false
    const memberIds = [...new Set(current.transactions.map(memberOf))]
      .filter(m => !current.members?.find(x => x.id === m)?.rates)
    const overdraft = memberIds
      .map(m => {
        const list = ofMember(current.transactions, m)
        return findNewOverdraft(list, list, toRates(current), toRates({ rates: next }))
      })
      .filter(Boolean)
      .sort()[0]
    if (overdraft && !(await confirm({
      title: 'Save this rate anyway?',
      message: `With this rate a balance goes below zero on ${formatDate(overdraft)}.`,
      confirmLabel: 'Save anyway',
    }))) return false
    setData(d => withAccount(d, a => ({ ...a, rates: next })))
    remote(() => api.setRates(current.id, next))
    showToast(message)
    return true
  }, [confirm, setData, remote, showToast])

  // The goal planner saves as you type: send to the cloud once typing pauses.
  const goalTimer = useRef(null)
  const updateGoal = useCallback((goal) => {
    const current = activeOf(dataRef.current)
    setData(d => withAccount(d, a => ({ ...a, goal })))
    if (!current.cloud) return
    clearTimeout(goalTimer.current)
    goalTimer.current = setTimeout(() => remote(() => api.setGoal(current.id, userId, goal)), 700)
  }, [userId, setData, remote])

  // ---- accounts ------------------------------------------------------------

  /** Creates an account and opens it. Returns its id, or null if there are too many. */
  const addAccount = useCallback(({ name, annualRate }) => {
    if (dataRef.current.accounts.length >= MAX_ACCOUNTS) return null
    const created = emptyAccount(today, { name, annualRate })
    const cloud = modeRef.current
    const shown = cloud
      ? { ...created, cloud: true, role: 'owner', ownerId: userId, membersSeeAll: true, inviteCode: null, activity: [],
          members: [{ id: userId, role: 'owner', name: auth?.user?.name ?? 'You', avatarUrl: auth?.user?.avatarUrl ?? null }] }
      : created
    openNext.current = null
    setData(d => ({ ...d, activeId: created.id, accounts: [...d.accounts, shown] }))
    if (cloud) {
      writeCloudActive(created.id)
      remote(() => api.createAccount(created, userId))
    }
    showToast(`${name} created`)
    return created.id
  }, [today, userId, auth?.user?.name, auth?.user?.avatarUrl, setData, remote, showToast])

  /**
   * Imports transactions read from Yehulu statements.
   *   into: 'new' (creates an account called `name`) or an existing account id
   *   memberId: whose money, in a shared account (owner only; default you)
   *   rates: the statement's rates [{ from, annualRate }], used if `useRates`
   *   importId: the same for every try of one import, so it's never saved twice
   *   accountNo: the Yehulu account's number, if the statement shows it
   * Lines already imported before (same statement reference) are skipped.
   * Signed in, it's saved first: the screen only changes once it's kept.
   * Resolves to { added, skipped, accountId, name } or { error }.
   */
  const importStatement = useCallback(async ({ importId, accountNo, note = '', into, name, memberId, transactions, anchors = [], rates, useRates, period }) => {
    const state = dataRef.current
    const cloud = modeRef.current
    const rateList = rates.map(r => ({ from: r.from, annualRate: r.annualRate, serviceCharge: SERVICE_CHARGE }))
    const records = transactions.map(t => ({ ...t, id: newId() }))
    const span = period ?? { from: rateList[0]?.from ?? today, to: today }

    if (into === 'new') {
      if (state.accounts.length >= MAX_ACCOUNTS) return { error: `You can have up to ${MAX_ACCOUNTS} accounts.` }
      // Never a second copy of a Yehulu account, or of a name.
      const same = importChoices({ accounts: state.accounts, me: userId, accountNo, lines: records }).find(c => c.kind === 'same')
      if (same) return { error: `This Yehulu account is already in ${state.accounts.find(a => a.id === same.id).name}. Choose it above.` }
      if (nameTaken(state.accounts, name)) return { error: 'You already have an account with this name.' }
      const base = emptyAccount(today, { name, annualRate: rateList.at(-1)?.annualRate ?? 40 })
      const newRates = rateList.length ? sanitizeRates(rateList) : base.rates
      // Same steps as for an existing account, starting from nothing.
      const plan = planImport({ existing: [], lines: records, anchors, currentRates: newRates, foundRates: [], useRates: false, period: span, newId })
      const created = { ...base, rates: newRates, transactions: plan.add.map(t => (cloud ? { ...t, memberId: userId } : t)) }
      if (cloud) {
        const { error, added, account, accountId } = await saveImport({
          importId, accountId: created.id, memberId: userId,
          newAccount: { name, yehuluNo: accountNo, refs: transactions.flatMap(t => (/^(gap|opening)-/.test(t.ref) ? [] : [t.ref, ...(t.legacyRefs ?? [])])) },
          seen: seenOf([]), rows: created.transactions, removeIds: [], accountRates: newRates, memberRates: null, moves: [], note,
        })
        if (error) return { error }
        showToast(account ? `${added} transactions imported into ${account.name}` : "Saved. Couldn't refresh: check your connection.")
        return { added, skipped: 0, accountId, name: account?.name ?? name }
      }
      const added = created.transactions.length
      setData(d => ({ ...d, activeId: created.id, accounts: [...d.accounts, created] }))
      showToast(`${added} transactions imported into ${name}`)
      return { added, skipped: 0, accountId: created.id, name }
    }

    const target = state.accounts.find(a => a.id === into)
    if (!target) return { error: 'That account is gone.' }
    if (target.cloud && target.role !== 'owner' && memberId && memberId !== userId) return { error: 'Only the owner can import for someone else.' }
    const who = target.cloud ? (memberId ?? userId) : null
    // Rates: a member's own (shared account, someone else) or the account's.
    // Only the days the statement covers change; the rest of the history stays.
    const ownRates = Boolean(target.cloud && target.members?.length > 1 && who !== target.ownerId)
    const mayRate = ownRates || !target.cloud || target.role === 'owner'
    let plan
    try {
      plan = planImport({
      existing: ofMember(target.transactions, who),
      lines: records,
      anchors,
      currentRates: memberRateList(target, who),
      foundRates: rateList,
      useRates: Boolean(useRates && mayRate),
      period: span,
      newId,
      })
    } catch (err) {
      return { error: err.message }
    }
    // A missing statement's stand-in bridge, or a later statement's opening
    // balance once earlier history arrives, is replaced.
    const filled = new Set(plan.remove)
    const skipped = plan.skipped
    const newDates = new Map(plan.moved.map(m => [m.id, m.date]))
    const corrected = plan.moved.length
    const fresh = plan.add.map(t => (target.cloud ? { ...t, memberId: who } : t))
    const memberRates = plan.rates && ownRates ? sanitizeRates(plan.rates) : null
    const accountRates = plan.rates && !ownRates ? sanitizeRates(plan.rates) : null
    const gapNote = filled.size ? ' · missing statement filled in' : ''
    const fixNote = corrected ? ` · ${corrected} date${corrected === 1 ? '' : 's'} corrected` : ''
    const done = (added) => (skipped ? `${added} imported, ${skipped} already there` : `${added} transactions imported`) + gapNote + fixNote
    if (target.cloud) {
      const { error, added, account, accountId } = await saveImport({
        importId, accountId: target.id, memberId: who, newAccount: null, seen: seenOf(ofMember(target.transactions, who)),
        rows: fresh, removeIds: plan.remove, accountRates, memberRates, moves: plan.moved, note,
      })
      if (error) return { error }
      showToast(account ? done(added) : "Saved. Couldn't refresh: check your connection.")
      return { added, skipped, corrected, accountId, name: account?.name ?? target.name }
    }
    setData(d => ({
      ...withAccount(d, a => ({
        ...a,
        transactions: [
          ...a.transactions.filter(t => !filled.has(t.id)).map(t => (newDates.has(t.id) ? { ...t, date: newDates.get(t.id) } : t)),
          ...fresh,
        ],
        ...(accountRates ? { rates: accountRates } : {}),
      }), into),
      activeId: into,
    }))
    showToast(done(fresh.length))
    return { added: fresh.length, skipped, corrected, accountId: into, name: target.name }
  }, [today, userId, setData, saveImport, showToast])

  /**
   * Removes the imported statement lines of one Yehulu account between two
   * dates, from your own money in the open account (see planRemoval). Your own
   * entries stay; later statements keep matching the bank. Returns the counts.
   */
  const removeStatement = useCallback(({ accountNo, from, to, source = null }) => {
    const current = activeOf(dataRef.current)
    const who = current.cloud ? userId : null
    const plan = planRemoval({
      existing: ofMember(current.transactions, who), accountNo, from, to, source, rates: plainRatesOf(current, who), newId,
    })
    const gone = new Set(plan.remove)
    const added = plan.add.map(t => (current.cloud ? { ...t, memberId: who } : t))
    setData(d => withAccount(d, a => ({ ...a, transactions: [...a.transactions.filter(t => !gone.has(t.id)), ...added] })))
    if (current.cloud) {
      remote(async () => {
        if (await api.removeStatementLines(current.id, who, [...gone], added)) return
        // Database without migration 007: add bridges first, then remove.
        if (added.length) await api.addTransactions(current.id, added)
        for (const id of gone) await api.deleteTransaction(id)
      })
    }
    const n = plan.removed.deposits + plan.removed.withdrawals
    showToast(`${n} statement line${n === 1 ? '' : 's'} removed`)
    return plan.removed
  }, [userId, setData, remote, showToast])

  /** Deletes an account (owner only, never the last one). Returns true if deleted. */
  const deleteAccount = useCallback((id) => {
    const { accounts } = dataRef.current
    const target = accounts.find(a => a.id === id)
    if (!target || accounts.length < 2) return false
    if (target.cloud && target.role !== 'owner') return false
    setData(d => {
      const rest = d.accounts.filter(a => a.id !== id)
      return { ...d, accounts: rest, activeId: d.activeId === id ? rest[0].id : d.activeId }
    })
    if (target.cloud) remote(() => api.deleteAccount(id))
    showToast(`${target.name} deleted`)
    return true
  }, [setData, remote, showToast])

  const renameAccount = useCallback((name, id) => {
    const target = id ?? dataRef.current.activeId
    setData(d => withAccount(d, a => ({ ...a, name }), target))
    if (activeOf({ ...dataRef.current, activeId: target })?.cloud) remote(() => api.renameAccount(target, name))
    showToast('Name saved')
  }, [setData, remote, showToast])

  const switchAccount = useCallback((id) => {
    openNext.current = null
    setData(d => (d.accounts.some(a => a.id === id) ? { ...d, activeId: id } : d))
    if (modeRef.current) writeCloudActive(id)
  }, [setData])

  // ---- sharing (signed in) -------------------------------------------------

  // ---- approvals (migration 018) ------------------------------------------

  const setApprovals = useCallback((on) => {
    const current = activeOf(dataRef.current)
    setData(d => withAccount(d, a => ({ ...a, approvals: on })))
    remote(() => api.setApprovals(current.id, on))
    showToast(on ? "Members' entries now wait for your approval" : 'Approvals off')
  }, [setData, remote, showToast])

  /** Owner: approve or reject a waiting entry ('entry'), change ('change') or person ('join'). */
  const decide = useCallback(async (what, id, approve) => {
    const current = activeOf(dataRef.current)
    if (current.role !== 'owner') return
    const entry = what === 'entry' ? (current.pending ?? []).find(t => t.id === id) : null
    if (approve && entry) {
      const overdraft = newOverdraft(memberOf(entry), [...current.transactions, entry])
      if (overdraft && !(await confirm({
        title: 'Approve anyway?', message: `It leaves their balance below zero on ${formatDate(overdraft)}.`, confirmLabel: 'Approve',
      }))) return
    }
    setData(d => withAccount(d, a => ({
      ...a,
      pending: (a.pending ?? []).filter(t => t.id !== id),
      transactions: approve && entry ? [...a.transactions, entry] : a.transactions,
      changes: what === 'change' ? (a.changes ?? []).filter(c => c.transactionId !== id) : a.changes,
      joinRequests: what === 'join' ? (a.joinRequests ?? []).filter(j => j.userId !== id) : a.joinRequests,
    })))
    remote(async () => { await api.decide(current.id, what, id, approve); notifyApproval({ decided: current.id }); await reload() })
    showToast(approve ? 'Approved' : 'Rejected')
  }, [setData, newOverdraft, confirm, remote, reload, showToast])

  /** The bell was opened: everything in it is read. */
  const readNotices = useCallback((ids) => {
    const now = new Date().toISOString()
    const shown = new Set(ids)
    for (const id of ids) readHere.current.add(id)
    setData(d => ({ ...d, notices: d.notices?.map(n => (n.readAt || !shown.has(n.id) ? n : { ...n, readAt: now })) }))
    remote(() => api.readNotices(ids))
  }, [setData, remote])

  const cancelChange = useCallback((txnId) => {
    setData(d => withAccount(d, a => ({ ...a, changes: (a.changes ?? []).filter(c => c.transactionId !== txnId) })))
    remote(() => api.cancelChange(txnId))
    showToast('Request cancelled')
  }, [setData, remote, showToast])

  const setMembersSeeAll = useCallback((value) => {
    const current = activeOf(dataRef.current)
    setData(d => withAccount(d, a => ({ ...a, membersSeeAll: value })))
    remote(() => api.setMembersSeeAll(current.id, value))
  }, [setData, remote])

  /** Turns the invite link on (new code) or off. Returns the code, or null. */
  const setInvite = useCallback(async (enabled) => {
    const current = activeOf(dataRef.current)
    try {
      const code = await api.setInvite(current.id, enabled)
      setData(d => withAccount(d, a => ({ ...a, inviteCode: code ?? null }), current.id))
      return code ?? null
    } catch (err) {
      showToast(`Couldn't change the invite link: ${err.message}`)
      return null
    }
  }, [setData, showToast])

  const removeMember = useCallback((memberId) => {
    const current = activeOf(dataRef.current)
    const member = current.members?.find(m => m.id === memberId)
    setData(d => withAccount(d, a => ({
      ...a,
      members: a.members.filter(m => m.id !== memberId),
      transactions: a.transactions.filter(t => t.memberId !== memberId),
    })))
    remote(async () => { await api.removeMember(current.id, memberId); await reload() })
    showToast(`${member?.name ?? 'Member'} removed`)
  }, [setData, remote, reload, showToast])

  /** Owner: adds someone by name only (no sign-in). Resolves to their member id, or null. */
  const addGuest = useCallback(async (name) => {
    const current = activeOf(dataRef.current)
    try {
      const id = await api.addGuest(current.id, name)
      setData(d => withAccount(d, a => ({
        ...a, members: [...a.members, { id, role: 'guest', guest: true, name, avatarUrl: null }],
      }), current.id))
      showToast(`${name} added`)
      return id
    } catch (err) {
      showToast(`Couldn't add ${name}: ${err.message}`)
      return null
    }
  }, [setData, showToast])

  const renameGuest = useCallback((guestId, name) => {
    const current = activeOf(dataRef.current)
    setData(d => withAccount(d, a => ({ ...a, members: a.members.map(m => (m.id === guestId ? { ...m, name } : m)) })))
    remote(() => api.renameGuest(current.id, guestId, name))
    showToast('Name saved')
  }, [setData, remote, showToast])

  /** Sets a person's daily charges (see charge.js): your own, or anyone's if you own the account. */
  const setCharges = useCallback((memberId, list, message) => {
    const current = activeOf(dataRef.current)
    const charges = sanitizeCharges(list)
    if (current.cloud && memberId !== userId && current.role !== 'owner') return
    setData(d => withAccount(d, a => (a.cloud
      ? { ...a, members: a.members.map(m => (m.id === memberId ? { ...m, charges } : m)) }
      : { ...a, charges })))
    if (current.cloud) remote(() => api.setCharges(current.id, memberId, charges))
    showToast(message)
  }, [userId, setData, remote, showToast])

  /**
   * Owner: give one member their own rate history, or null to go back to the
   * account rate. Asks first if it would push their balance below zero.
   */
  const setMemberRates = useCallback(async (memberId, nextRates) => {
    const current = activeOf(dataRef.current)
    if (!current.cloud || current.role !== 'owner') return false
    const next = nextRates ? sanitizeRates(nextRates) : null
    if (next && next.length === 0) return false
    const list = ofMember(current.transactions, memberId)
    const after = { ...current, members: current.members.map(m => (m.id === memberId ? { ...m, rates: next } : m)) }
    const overdraft = findNewOverdraft(list, list, ratesOf(current, memberId), ratesOf(after, memberId))
    if (overdraft && !(await confirm({
      title: 'Save this rate anyway?',
      message: `With this rate their balance goes below zero on ${formatDate(overdraft)}.`,
      confirmLabel: 'Save anyway',
    }))) return false
    setData(d => withAccount(d, a => ({ ...a, members: a.members.map(m => (m.id === memberId ? { ...m, rates: next } : m)) })))
    remote(() => api.setMemberRates(current.id, memberId, next))
    showToast(next ? 'Rate saved' : 'Back to the account rate')
    return true
  }, [confirm, setData, remote, showToast])

  /**
   * Owner: link a name-only member to someone who joined. Their history moves
   * over, leaving out entries that person already has; a special rate and goal
   * carry over if the person has none. Returns { moved, skipped }.
   */
  const linkGuest = useCallback((guestId, memberId) => {
    const current = activeOf(dataRef.current)
    if (!current.cloud || current.role !== 'owner') return null
    const guest = current.members.find(m => m.id === guestId)
    const member = current.members.find(m => m.id === memberId)
    if (!guest?.guest || !member || member.guest) return null
    const plan = planLink(ofMember(current.transactions, guestId), ofMember(current.transactions, memberId))
    const skip = new Set(plan.doubles.map(d => d.guest.id))
    const hasGoal = (goal) => Boolean(goal?.target || goal?.monthly)
    setData(d => withAccount(d, a => ({
      ...a,
      transactions: a.transactions
        .filter(t => !skip.has(t.id))
        .map(t => (t.memberId === guestId ? { ...t, memberId } : t)),
      members: a.members
        .filter(m => m.id !== guestId)
        .map(m => (m.id === memberId
          ? { ...m, rates: m.rates ?? guest.rates ?? null, goal: hasGoal(m.goal) ? m.goal : guest.goal }
          : m)),
    })))
    remote(async () => { await api.linkGuest(current.id, guestId, memberId, [...skip]); await reload() })
    showToast(`${guest.name}'s history moved to ${member.name}`)
    return { moved: plan.move.length, skipped: plan.doubles.length }
  }, [setData, remote, reload, showToast])

  /** Leaves a shared account (members only). */
  const leaveAccount = useCallback(() => {
    const current = activeOf(dataRef.current)
    if (!current.cloud || current.role === 'owner') return false
    setData(d => {
      const rest = d.accounts.filter(a => a.id !== current.id)
      return { ...d, accounts: rest, activeId: rest[0]?.id ?? null }
    })
    remote(async () => { await api.removeMember(current.id, userId); await reload() })
    showToast(`You left ${current.name}`)
    return true
  }, [userId, setData, remote, reload, showToast])

  /** Joins with an invite code and opens that account. Throws a readable error. */
  const joinAccount = useCallback(async (code) => {
    const id = await api.joinAccount(code)
    writeCloudActive(id)
    openNext.current = id
    const accounts = await reload()
    // Approvals on: the owner lets you in first.
    if (accounts && !accounts.some(a => a.id === id)) {
      notifyApproval({ asked: 'join', id })
      return { id, waiting: true }
    }
    return id
  }, [reload])

  const invitePreview = useCallback((code) => api.invitePreview(code), [])

  const actions = useMemo(() => ({
    addTransaction,
    updateTransaction,
    deleteTransaction,
    updateGoal,
    renameAccount,
    addAccount,
    importStatement,
    dismissImport,
    removeStatement,
    deleteAccount,
    switchAccount,
    changeRates,
    setMembersSeeAll,
    setApprovals,
    decide,
    cancelChange,
    readNotices,
    setInvite,
    removeMember,
    addGuest,
    renameGuest,
    setMemberRates,
    setCharges,
    linkGuest,
    leaveAccount,
    joinAccount,
    invitePreview,
    uploadLocal: async () => {
      const count = await uploadLocal()
      await reload()
      showToast(count ? `${count} account${count === 1 ? '' : 's'} uploaded` : 'Nothing to upload')
    },
    reload,
    replaceAll: (next) => {
      setLocalData(next)
      showToast('Backup restored')
    },
    reset: () => {
      setLocalData(emptyState())
      showToast('All data on this device deleted')
    },
    openComposer: (type = 'deposit') => setComposer({ mode: 'new', type }),
    editTransaction: (txn) => setComposer({ mode: 'edit', txn }),
    closeComposer: () => setComposer(null),
    showToast,
    dismissToast,
  }), [addTransaction, updateTransaction, deleteTransaction, updateGoal, renameAccount, addAccount, importStatement, dismissImport, removeStatement, deleteAccount,
    switchAccount, changeRates, setMembersSeeAll, setApprovals, decide, cancelChange, readNotices, setInvite, removeMember, addGuest, renameGuest, setMemberRates, setCharges, linkGuest, leaveAccount, joinAccount, invitePreview,
    uploadLocal, reload, showToast, dismissToast])

  const value = useMemo(() => ({
    today,
    data,
    localData,
    cloudMode,
    localUploaded: wasUploaded(userId),
    cloudStatus,
    cloudError,
    me,
    isOwner,
    shared,
    canSeeAll,
    scope,
    setScope,
    viewTransactions,
    viewGroups,
    viewMember,
    viewGoal,
    canEdit,
    memberName,
    accounts: data.accounts,
    // The bell's notices (signed in, migration 020), or null.
    notices: cloudMode ? data.notices ?? null : null,
    account,
    goal: account.goal,
    transactions: mine,
    allTransactions: account.transactions,
    rates,
    currentRate,
    viewRate,
    composer,
    toast,
    importing,
    actions,
  }), [today, data, localData, cloudMode, userId, cloudStatus, cloudError, me, isOwner, shared, canSeeAll, scope, setScope, viewTransactions, viewGroups, viewMember, viewGoal, canEdit, memberName, account, mine, rates, currentRate, viewRate,
    composer, toast, importing, actions])

  return <SavingsContext.Provider value={value}>{children}</SavingsContext.Provider>
}
