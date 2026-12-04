import { sanitizeCharges } from './charge.js'
import { SERVICE_CHARGE, sanitizeGoal, sanitizeRates } from './storage.js'

/**
 * Shared accounts stored in Supabase (see supabase/migrations).
 *
 * buildAccounts turns database rows into the same account shape the app uses
 * on the device, plus the sharing details:
 *   { id, name, rates, goal, transactions, cloud: true, role, ownerId,
 *     membersSeeAll, inviteCode, members: [{ id, name, avatarUrl, role, guest, rates }],
 *     activity: [{ memberKey, type, amount, date, rates }] }
 * A member's `rates` is their own rate history, or null to earn the account's.
 * `transactions` holds every transaction the user may see, each with a
 * memberId. `activity` is every transaction in the account without names,
 * for the account total.
 */
export function buildAccounts({ userId, accounts, members, profiles, rates, transactions, activity, changes = [], joins = [] }) {
  const profileById = new Map(profiles.map(p => [p.id, p]))
  const byAccount = (rows) => {
    const map = new Map()
    for (const row of rows) {
      const list = map.get(row.account_id) ?? []
      list.push(row)
      map.set(row.account_id, list)
    }
    return map
  }
  const membersOf = byAccount(members)
  const ratesOf = byAccount(rates)
  const txnsOf = byAccount(transactions)
  const changesOf = byAccount(changes)
  const joinsOf = byAccount(joins)

  return accounts
    .slice()
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(a => {
      const accountMembers = (membersOf.get(a.id) ?? [])
        .slice()
        .sort((x, y) => (x.role === 'owner' ? -1 : y.role === 'owner' ? 1 : x.joined_at.localeCompare(y.joined_at)))
      const mine = accountMembers.find(m => m.user_id === userId)
      let accountRates = sanitizeRates((ratesOf.get(a.id) ?? []).map(r => ({
        from: r.from_date, annualRate: Number(r.annual_rate), serviceCharge: SERVICE_CHARGE,
      })))
      if (accountRates.length === 0) {
        accountRates = [{ from: a.created_at.slice(0, 10), annualRate: 40, serviceCharge: SERVICE_CHARGE }]
      }
      return {
        id: a.id,
        name: a.name,
        cloud: true,
        ownerId: a.owner_id,
        role: mine?.role ?? 'member',
        membersSeeAll: a.members_see_all,
        inviteCode: a.invite_code ?? null,
        rates: accountRates,
        goal: sanitizeGoal({ target: mine?.goal_target, monthly: mine?.goal_monthly }),
        members: accountMembers.map(m => ({
          id: m.user_id,
          role: m.role,
          // Name-only members (no sign-in) are named by the owner.
          guest: m.role === 'guest',
          name: (m.role === 'guest' ? m.guest_name : profileById.get(m.user_id)?.name) || 'Member',
          avatarUrl: m.role === 'guest' ? null : profileById.get(m.user_id)?.avatar_url ?? null,
          goal: sanitizeGoal({ target: m.goal_target, monthly: m.goal_monthly }),
          rates: memberRatesFrom(m.rates),
          ...(m.charges ? { charges: sanitizeCharges(m.charges) } : {}),
        })),
        // The database has daily charges (migration 017).
        chargesReady: accountMembers.some(m => 'charges' in m),
        // Waiting for the owner's approval (migration 018): shown, never counted.
        transactions: (txnsOf.get(a.id) ?? []).filter(t => t.status !== 'pending').map(fromRow),
        pending: (txnsOf.get(a.id) ?? []).filter(t => t.status === 'pending').map(fromRow),
        approvals: Boolean(a.approvals),
        approvalsReady: 'approvals' in a,
        changes: (changesOf.get(a.id) ?? []).map(c => ({ transactionId: c.transaction_id, kind: c.kind, values: c.new_values ?? null })),
        joinRequests: (joinsOf.get(a.id) ?? []).map(j => ({ userId: j.user_id, name: j.name, createdAt: j.created_at })),
        activity: (activity.get(a.id) ?? []).map(r => ({
          memberKey: r.member_key, type: r.type, amount: Number(r.amount), date: r.date, noFee: Boolean(r.no_fee),
          rates: memberRatesFrom(r.member_rates),
        })),
      }
    })
}

/** A member's own rates from the database (or null: they earn the account rate). */
const memberRatesFrom = (json) => {
  if (!Array.isArray(json) || json.length === 0) return null
  const rates = sanitizeRates(json.map(r => ({ from: r.from, annualRate: Number(r.annual_rate), serviceCharge: SERVICE_CHARGE })))
  return rates.length ? rates : null
}

const fromRow = (t) => ({
  id: t.id,
  type: t.type,
  amount: Number(t.amount),
  date: t.date,
  note: t.note ?? '',
  memberId: t.member_id,
  ...(t.no_fee ? { noFee: true } : {}),
  ...(t.ref ? { ref: t.ref } : {}),
  ...(t.source ? { source: t.source } : {}),
})

const check = ({ data, error }) => {
  if (error) throw new Error(error.message)
  return data
}

/** Everything the signed-in user can see, in the app's account shape. */
// Supabase returns at most 1,000 rows per request and quietly drops the rest,
// so long lists are read page by page, in a fixed order (no row skipped or
// read twice between pages).
const PAGE = 1000
export async function readAll(query) {
  const rows = []
  for (let from = 0; ; from += PAGE) {
    const page = check(await query().range(from, from + PAGE - 1))
    rows.push(...page)
    if (page.length < PAGE) return rows
  }
}

/** The anonymous activity list, page by page (ordered by its row id once the database has it). */
async function readActivity(client, accountId) {
  try {
    return await readAll(() => client.rpc('account_activity', { acc: accountId }).order('row_id'))
  } catch (err) {
    // Database without migration 005 yet: one request (fine below 1,000 rows).
    if (!/row_id/.test(err.message)) throw err
    return check(await client.rpc('account_activity', { acc: accountId }))
  }
}

/**
 * Your notices for the bell, newest first. null: the database doesn't have
 * them yet (migration 020). undefined: they couldn't be fetched just now.
 */
export async function fetchNotices(client) {
  let data, error
  try {
    ({ data, error } = await client.from('notices').select('*').order('created_at', { ascending: false }).limit(200))
  } catch {
    return undefined
  }
  if (error) return error.code === 'PGRST205' || error.code === '42P01' ? null : undefined
  return data.map(n => ({ id: n.id, accountId: n.account_id, kind: n.kind, title: n.title, body: n.body, url: n.url, readAt: n.read_at, createdAt: n.created_at }))
}

export async function fetchAccounts(client, userId) {
  const [accounts, members, profiles, rates, transactions] = await Promise.all([
    readAll(() => client.from('accounts').select('*').order('id')),
    readAll(() => client.from('account_members').select('*').order('account_id').order('user_id')),
    readAll(() => client.from('profiles').select('*').order('id')),
    readAll(() => client.from('rates').select('*').order('account_id').order('from_date')),
    readAll(() => client.from('transactions').select('*').order('date').order('created_at').order('id')),
  ])
  const activity = new Map(await Promise.all(accounts.map(async a => [a.id, await readActivity(client, a.id)])))
  // Approvals (migration 018); before it, there's nothing waiting.
  const [changes, joins] = await Promise.all(['pending_changes', 'join_requests']
    .map(table => client.from(table).select('*').then(({ data, error }) => (error ? [] : data ?? []))))
  return buildAccounts({ userId, accounts, members, profiles, rates, transactions, activity, changes, joins })
}

const toRateRows = (accountId, rates) =>
  rates.map(r => ({ account_id: accountId, from_date: r.from, annual_rate: r.annualRate }))

const toImportRow = (t) => ({
  id: t.id, type: t.type, amount: t.amount, date: t.date, note: t.note ?? '',
  no_fee: t.type === 'withdrawal' && Boolean(t.noFee), ref: t.ref ?? null, source: t.source ?? null,
})

const toTxnRow = (accountId, t) => ({
  id: t.id, account_id: accountId, member_id: t.memberId, type: t.type, amount: t.amount, date: t.date, note: t.note ?? '',
  // Only sent when used, so adding ordinary transactions keeps working on a
  // database without these columns yet.
  ...(t.type === 'withdrawal' && t.noFee ? { no_fee: true } : {}),
  ...(t.ref ? { ref: t.ref } : {}),
  ...(t.source ? { source: t.source } : {}),
})

/** Is this error the database not having that function yet (a migration not run)? Anything else is a real failure. */
const noSuchFunction = (error) => error.code === 'PGRST202' || (!error.code && /Could not find the function/i.test(error.message))

/**
 * What the app knew when it worked an import out, in three numbers. The
 * database refuses the import if they no longer fit what it holds.
 */
export const seenOf = (transactions) => ({
  count: transactions.length,
  cents: transactions.reduce((sum, t) => sum + (t.type === 'deposit' ? 1 : -1) * Math.round(t.amount * 100), 0),
  days: transactions.reduce((sum, t) => sum + Math.round(Date.parse(`${t.date}T00:00:00Z`) / 86400000), 0),
})

// The database's own answer (it refused, and changed nothing), as opposed to no
// answer at all (the request may or may not have been carried out).
const isAnswer = ({ code }) => /^PGRST[1-9]/.test(code ?? '') || (/^[0-9A-Z]{5}$/.test(code ?? '') && !/^(08|57P)/.test(code))

/** How long to wait for an answer to an import: first try, second try. */
export const IMPORT_WAITS = [30000, 15000]

/** Every change the app can make, one function each. All throw on failure. */
export const cloudApi = (client) => ({
  async createAccount({ id, name, rates, transactions = [], goal }, userId) {
    check(await client.from('accounts').insert({ id, name, owner_id: userId }).select('id'))
    check(await client.from('rates').insert(toRateRows(id, rates)))
    if (transactions.length) {
      check(await client.from('transactions').insert(transactions.map(t => toTxnRow(id, { ...t, memberId: userId }))))
    }
    if (goal?.target || goal?.monthly) await this.setGoal(id, userId, goal)
  },
  async renameAccount(accountId, name) {
    check(await client.from('accounts').update({ name }).eq('id', accountId))
  },
  async deleteAccount(accountId) {
    check(await client.from('accounts').delete().eq('id', accountId))
  },
  async setRates(accountId, rates) {
    // Replace the whole history: remove what's gone, upsert the rest.
    const keep = rates.map(r => r.from)
    check(await client.from('rates').delete().eq('account_id', accountId).not('from_date', 'in', `(${keep.join(',')})`))
    check(await client.from('rates').upsert(toRateRows(accountId, rates)))
  },
  async setGoal(accountId, userId, goal) {
    check(await client.from('account_members')
      .update({ goal_target: goal.target, goal_monthly: goal.monthly || 0 })
      .eq('account_id', accountId).eq('user_id', userId))
  },
  async addTransaction(accountId, txn) {
    check(await client.from('transactions').insert(toTxnRow(accountId, txn)))
  },
  /**
   * Saves a statement import: all of it or nothing (migration 016). Without an
   * answer it asks once more; the same `importId` is never carried out twice.
   *   newAccount: { name, yehuluNo, refs } to create `accountId`, or null
   *   seen: from seenOf; moves: [{ id, from, date }]
   * Resolves to { accountId, added }. Throws a readable error; `unknown` on it
   * means nobody answered, so it may have been saved.
   */
  async saveImport({ importId, accountId, memberId, newAccount, seen, rows, removeIds, accountRates, memberRates, moves, note = '' }, waits = IMPORT_WAITS) {
    const ratesJson = (rates) => (rates ? rates.map(r => ({ from: r.from, annual_rate: r.annualRate })) : null)
    const req = {
      import_id: importId, account_id: accountId, member_id: memberId, seen,
      new_account: newAccount ? { name: newAccount.name, yehulu_no: newAccount.yehuluNo ?? '', refs: newAccount.refs } : null,
      rows: rows.map(toImportRow), remove_ids: removeIds,
      account_rates: ratesJson(accountRates), member_rates: ratesJson(memberRates),
      moves: moves.map(m => ({ id: m.id, from: m.from, to: m.date })),
      // For the bell's record of this import (migration 023).
      note,
    }
    for (const wait of waits) {
      const stop = new AbortController()
      const timer = setTimeout(() => stop.abort(), wait)
      const { data, error } = await client.rpc('save_import', { req }).abortSignal(stop.signal)
      clearTimeout(timer)
      if (!error) return { accountId: data.account_id, added: data.added }
      if (noSuchFunction(error)) throw new Error('Importing needs the database update 016. Nothing was changed.')
      if (isAnswer(error)) throw new Error(error.message)
    }
    throw Object.assign(new Error('No answer from the server, so the import may or may not be saved. Check your connection, then tap again: it is never saved twice.'), { unknown: true })
  },
  /**
   * Removes imported statement lines (and adds bridges), all at once
   * (migration 007). Returns false if the database doesn't have that yet.
   */
  async removeStatementLines(accountId, memberId, removeIds, bridges) {
    const { error } = await client.rpc('remove_statement_lines', {
      acc: accountId,
      member: memberId,
      remove_ids: removeIds,
      new_rows: bridges.map(t => ({ id: t.id, type: t.type, amount: t.amount, date: t.date, note: t.note ?? '', no_fee: Boolean(t.noFee), ref: t.ref })),
    })
    if (!error) return true
    if (noSuchFunction(error)) return false
    throw new Error(error.message)
  },
  // ---- connected apps (migration 008) ----
  /** The apps this user connected: [{ id, app, key_hint, account_ids, created_at, last_used_at }]. */
  async listConnections() {
    return check(await client.from('app_connections').select('id, app, key_hint, account_ids, created_at, last_used_at').order('created_at'))
  },
  /** Connects an app; returns its access key (shown once). accountIds null = all accounts. */
  async connectApp(app, accountIds) {
    return check(await client.rpc('connect_app', { app_name: app, accounts: accountIds }))
  },
  /** Disconnects: the key stops working at once. */
  async disconnectApp(id) {
    check(await client.from('app_connections').delete().eq('id', id))
  },
  /** A few at once (stand-in lines). */
  async addTransactions(accountId, txns) {
    check(await client.from('transactions').insert(txns.map(t => toTxnRow(accountId, t))))
  },
  async updateTransaction(id, changes) {
    const { type, amount, date, note, noFee, hadNoFee } = changes
    const row = { type, amount, date, note: note ?? '' }
    if (noFee || hadNoFee) row.no_fee = type === 'withdrawal' && Boolean(noFee)
    check(await client.from('transactions').update(row).eq('id', id))
  },
  async deleteTransaction(id) {
    check(await client.from('transactions').delete().eq('id', id))
  },
  async setMembersSeeAll(accountId, value) {
    check(await client.from('accounts').update({ members_see_all: value }).eq('id', accountId))
  },
  async setInvite(accountId, enabled) {
    return check(await client.rpc('set_invite', { acc: accountId, enabled }))
  },
  async removeMember(accountId, userId) {
    check(await client.from('account_members').delete().eq('account_id', accountId).eq('user_id', userId))
  },
  /** Adds someone by name (no sign-in). Returns their member id. */
  async addGuest(accountId, name) {
    return check(await client.rpc('add_guest', { acc: accountId, guest: name }))
  },
  /** Owner: a member's own rates, or null to use the account rate again. */
  async setMemberRates(accountId, memberId, rates) {
    const json = rates ? rates.map(r => ({ from: r.from, annual_rate: r.annualRate })) : null
    check(await client.rpc('set_member_rates', { acc: accountId, member: memberId, new_rates: json }))
  },
  /** A person's daily charges: your own, or anyone's if you own the account (migration 017). */
  async setCharges(accountId, memberId, charges) {
    check(await client.rpc('set_charges', { acc: accountId, member: memberId, new_charges: charges }))
  },
  /** Owner: move a name-only member's history to someone who joined (migration 010). */
  async linkGuest(accountId, guestId, memberId, skipIds) {
    return check(await client.rpc('link_guest', { acc: accountId, guest: guestId, member: memberId, skip_ids: skipIds }))
  },
  async renameGuest(accountId, guestId, name) {
    check(await client.rpc('rename_guest', { acc: accountId, guest: guestId, new_name: name }))
  },
  async invitePreview(code) {
    return check(await client.rpc('invite_preview', { code }))?.[0] ?? null
  },
  /** Owner: members' entries, changes and joining wait for approval (migration 018). */
  async setApprovals(accountId, on) {
    check(await client.from('accounts').update({ approvals: on }).eq('id', accountId))
  },
  /** A member asks the owner to edit (`values`) or delete one of their entries. */
  async requestChange(txnId, kind, values) {
    const vals = values && { type: values.type, amount: values.amount, date: values.date, note: values.note ?? '', no_fee: values.type === 'withdrawal' && Boolean(values.noFee) }
    check(await client.rpc('request_change', { txn: txnId, kind, vals }))
  },
  async cancelChange(txnId) {
    check(await client.rpc('cancel_change', { txn: txnId }))
  },
  /** Owner: what = 'entry' | 'change' | 'join'. */
  async decide(accountId, what, id, approve) {
    check(await client.rpc('decide', { acc: accountId, what, id, approve }))
  },
  /** Marks these notices read (the ones you were shown). */
  async readNotices(ids) {
    if (ids.length) check(await client.from('notices').update({ read_at: new Date().toISOString() }).in('id', ids).is('read_at', null))
  },
  async joinAccount(code) {
    return check(await client.rpc('join_account', { code }))
  },
})
