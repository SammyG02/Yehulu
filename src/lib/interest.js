import { addDays, addMonths, daysBetween } from './dates.js'

// How interest works. Checked line by line against real Yehulu statements
// (415 days of interest, 56 withdrawals): every figure matches to the santim.
//   - A day's interest is paid on that day's closing balance: money deposited
//     today earns today, money withdrawn today doesn't. It is credited overnight.
//   - Interest = closing balance x annual rate / 365, rounded to the santim.
//     The rate can change over time: each day uses the rate in effect that day.
//   - The service charge (10%) is taken from that day's interest, rounded to the
//     santim, not from the balance.
//   - Interest is credited every day, so yesterday's interest earns interest today.
//   - Every withdrawal pays a 0.2% fee, rounded to the santim, taken with it. The
//     fee belongs to the withdrawal itself, so editing it recalculates its one
//     fee; deposits and edits never add a fee of their own.

const DAYS_IN_YEAR = 365

/** Fee on each withdrawal, as a fraction (0.2%). */
export const WITHDRAWAL_FEE_RATE = 0.002

/** The fee for withdrawing `amount`, rounded to the santim. */
export const withdrawalFee = (amount) => Math.round(amount * WITHDRAWAL_FEE_RATE * 100) / 100

/** The fee a transaction pays: 0.2% on withdrawals, none on deposits or no-fee debits. */
export const feeOf = (txn) => (txn.type === 'withdrawal' && !txn.noFee ? withdrawalFee(txn.amount) : 0)
const CENT = 0.005

// Money is counted in whole santim inside the ledger, like the bank does.
const toCents = (amount) => Math.round(amount * 100)
// Rates as whole millionths, so a day's interest is exact integer arithmetic.
const toMicros = (fraction) => Math.round(fraction * 1e6)
/** a * b / c rounded half up, for non-negative integers. */
const mulDivRound = (a, b, c) => Math.floor((2 * a * b + c) / (2 * c))

/**
 * `rates` everywhere below is either one rate, { annualRate: 0.40, serviceCharge: 0.10 }
 * (fractions), or a rate history: [{ from: 'YYYY-MM-DD', annualRate, serviceCharge }, ...].
 */
const asSchedule = (rates) => (Array.isArray(rates)
  ? [...rates].sort((a, b) => a.from.localeCompare(b.from))
  : [{ from: '0000-01-01', ...rates }])

/**
 * The period in effect on `date`: the latest one starting on or before it.
 * Dates before the first period use the first period, so an old deposit
 * added later still earns interest.
 */
export const periodOn = (rates, date) => {
  const schedule = asSchedule(rates)
  let current = schedule[0]
  for (const period of schedule) {
    if (period.from <= date) current = period
    else break
  }
  return current
}

/** Net daily rate of one period, after the service charge. */
export const dailyRate = ({ annualRate, serviceCharge }) =>
  (annualRate * (1 - serviceCharge)) / DAYS_IN_YEAR

/** What a full year of daily crediting works out to, for one period. */
export const effectiveAnnualRate = (rates) => (1 + dailyRate(rates)) ** DAYS_IN_YEAR - 1

/**
 * The last day imported statements cover (null if none). Up to it, a daily
 * charge is whatever the statements show; after it, it's worked out.
 */
export function coveredUntil(transactions) {
  let last = null
  for (const t of transactions) {
    if (!/^(y:|opening-)/.test(t.ref ?? '')) continue
    const end = /\|(\d{4}-\d\d-\d\d)$/.exec(t.source ?? '')?.[1] ?? null
    for (const day of [t.ref.startsWith('y:') ? t.date : null, end]) if (day && (!last || day > last)) last = day
  }
  return last
}

const isSunday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay() === 0

/**
 * Walks the calendar one day at a time, from the earliest transaction (or fromDate,
 * whichever is first) to endDate.
 *
 * Row fields:
 *   opening    balance at the start of the day (includes all earlier interest)
 *   fees       withdrawal fees taken that day
 *   charges    the daily charge worked out for that day (a period's `dailyCharge`;
 *              also part of `withdrawals`). Sunday's is taken on Monday, and none
 *              is taken without enough money or on days a statement covers.
 *   available  balance after the day's deposits, withdrawals and fees, before its interest
 *   grossInterest / serviceCharge   that day's interest and the charge taken from it
 *   interest   credited overnight (gross minus the charge), paid on `available`
 *   balance    end-of-day balance
 */
export function simulateLedger({ transactions, rates, fromDate, endDate }) {
  const schedule = asSchedule(rates).map(p => ({
    from: p.from,
    rate: toMicros(p.annualRate),
    charge: toMicros(p.serviceCharge),
    daily: toCents(p.dailyCharge ?? 0),
  }))
  const covered = schedule.some(p => p.daily > 0) ? coveredUntil(transactions) ?? '' : ''
  let owed = 0
  let period = 0
  const flows = new Map()
  for (const txn of transactions) {
    const flow = flows.get(txn.date) ?? { deposits: 0, withdrawals: 0, fees: 0 }
    if (txn.type === 'deposit') {
      flow.deposits += toCents(txn.amount)
    } else {
      flow.withdrawals += toCents(txn.amount)
      // Some debits (e.g. standing orders) have no fee on a Yehulu statement.
      if (!txn.noFee) flow.fees += toCents(withdrawalFee(txn.amount))
    }
    flows.set(txn.date, flow)
  }

  let day = [fromDate, ...flows.keys()].sort()[0]
  let balance = 0
  const rows = []
  const br = (cents) => cents / 100

  while (day <= endDate) {
    // Days only move forward, so the current period can only move forward too.
    while (period + 1 < schedule.length && schedule[period + 1].from <= day) period++
    const { rate, charge, daily } = schedule[period]
    const { deposits, withdrawals: moved, fees } = flows.get(day) ?? { deposits: 0, withdrawals: 0, fees: 0 }
    const opening = balance
    let available = opening + deposits - moved - fees
    if (daily > 0 && day >= schedule[period].from && day > covered) owed += daily
    let charges = 0
    if (owed > 0 && !isSunday(day)) {
      if (available >= owed) charges = owed
      owed = 0
    }
    available -= charges
    const withdrawals = moved + charges
    const gross = available > 0 ? mulDivRound(available, rate, 365e6) : 0
    const serviceCharge = mulDivRound(gross, charge, 1e6)
    const interest = gross - serviceCharge
    balance = available + interest

    rows.push({
      date: day,
      opening: br(opening),
      deposits: br(deposits),
      withdrawals: br(withdrawals),
      fees: br(fees),
      charges: br(charges),
      available: br(available),
      grossInterest: br(gross),
      serviceCharge: br(serviceCharge),
      interest: br(interest),
      balance: br(balance),
    })
    day = addDays(day, 1)
  }

  return rows
}

/** Headline numbers for the dashboard. The ledger must cover today. */
export function summarize(ledger, today) {
  const thisMonth = today.slice(0, 7)
  let interestToDate = 0
  let interestThisMonth = 0
  let deposited = 0
  let withdrawn = 0
  let feesPaid = 0
  let projectedInterest = 0
  let todayRow = null

  for (const row of ledger) {
    if (row.date < today) {
      interestToDate += row.interest
      if (row.date.startsWith(thisMonth)) interestThisMonth += row.interest
    } else {
      projectedInterest += row.interest
    }
    if (row.date <= today) {
      deposited += row.deposits
      withdrawn += row.withdrawals
      feesPaid += row.fees
    }
    if (row.date === today) todayRow = row
  }

  const last = ledger[ledger.length - 1]
  return {
    balance: todayRow.available,
    interestToday: todayRow.interest,
    depositedToday: todayRow.deposits,
    interestToDate,
    interestThisMonth,
    netSaved: deposited - withdrawn,
    feesPaid,
    projectedBalance: last.balance,
    projectedInterest,
  }
}

/**
 * The first date the balance would go below zero, or null if it never does.
 * Used to stop withdrawals of money that isn't there.
 */
export function findOverdraft(transactions, rates) {
  if (transactions.length === 0) return null
  const dates = transactions.map(t => t.date).sort()
  const rows = simulateLedger({ transactions, rates, fromDate: dates[0], endDate: dates[dates.length - 1] })
  return rows.find(row => row.available < -CENT)?.date ?? null
}

/**
 * Checks a change (before -> after). Returns the first date the change pushes
 * the balance below zero where it wasn't before, or makes an already-negative
 * day worse. Returns null if the change is fine.
 *
 * The change can be to the transactions, to the rates (pass `afterRates`), or
 * both. Unlike findOverdraft, an overdraft that already exists does not block
 * unrelated changes, so deposits are always accepted.
 */
export function findNewOverdraft(before, after, rates, afterRates = rates) {
  if (after.length === 0) return null
  // Interest can't make a positive balance negative, so overdrafts can only
  // start on a transaction date: checking up to the last one is enough.
  const dates = [...before, ...after].map(t => t.date).sort()
  const range = { fromDate: dates[0], endDate: dates[dates.length - 1] }
  // Same range for both, so rows line up day by day.
  const old = simulateLedger({ transactions: before, rates, ...range })
  const next = simulateLedger({ transactions: after, rates: afterRates, ...range })
  for (let i = 0; i < next.length; i++) {
    const balance = next[i].available
    if (balance < -CENT && balance < old[i].available - CENT) return next[i].date
  }
  return null
}

/**
 * A monthly plan on top of the transactions: `monthly` put in (positive) or
 * taken out (negative) on today's day of the month, from next month on, up to
 * `endDate`. Each withdrawal pays the 0.2% fee, like a real one. When the
 * money runs out, the last withdrawal takes only what's left and the plan
 * stops there.
 * Returns { ledger, runsOut (date or null), moved (total put in, or taken out incl. fees) }.
 */
export function simulatePlan({ transactions, rates, today, endDate, monthly = 0 }) {
  const moves = []
  for (let month = 1; monthly !== 0 && addMonths(today, month) <= endDate; month++) {
    moves.push({ id: `plan-${month}`, type: monthly > 0 ? 'deposit' : 'withdrawal', amount: Math.abs(monthly), date: addMonths(today, month) })
  }
  let runsOut = null
  let rows
  for (;;) {
    rows = simulateLedger({ transactions: [...transactions, ...moves], rates, fromDate: today, endDate })
    if (monthly >= 0) break
    const short = rows.find(r => r.date > today && r.available < -CENT && moves.some(m => m.date === r.date))
    if (!short) break
    // Take only what's there that day (with its fee), and nothing after.
    const at = moves.findIndex(m => m.date === short.date)
    const there = toCents(short.available + moves[at].amount + feeOf(moves[at]))
    let cents = Math.floor(there / (1 + WITHDRAWAL_FEE_RATE))
    while (cents > 0 && cents + toCents(withdrawalFee(cents / 100)) > there) cents--
    moves.splice(at)
    if (cents > 0) moves.push({ id: `plan-last`, type: 'withdrawal', amount: cents / 100, date: short.date })
    runsOut = short.date
  }
  const moved = moves.reduce((sum, m) => sum + m.amount + feeOf(m), 0)
  return { ledger: rows, runsOut, moved: Math.round(moved * 100) / 100 }
}

/**
 * The most you can take out each month and keep your balance level: after a
 * year of taking it monthly (each with its fee), the balance is still at least
 * today's. Months differ in length, so some months dip a little and others
 * make it up. Includes a standing order, if the rates have one. Whole Birr.
 */
export function levelWithdrawal({ transactions, rates, today }) {
  const end = addMonths(today, 12)
  const balanceToday = simulateLedger({ transactions, rates, fromDate: today, endDate: today }).find(r => r.date === today)?.available ?? 0
  const after = (birr) => simulatePlan({ transactions, rates, today, endDate: end, monthly: -birr }).ledger.at(-1).balance
  if (balanceToday <= 0 || after(0) < balanceToday) return 0
  let lo = 0
  let hi = Math.ceil(balanceToday)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (after(mid) >= balanceToday) lo = mid
    else hi = mid
  }
  return lo
}

/**
 * Savings goal planner: when does the balance first reach `target`?
 * With a monthly plan (`monthlyDeposit`: put in if positive, taken out if
 * negative) on today's day of the month, starting next month.
 * Returns null if the goal isn't reached within `maxYears`.
 */
export function planGoal({ transactions, rates, today, target, monthlyDeposit = 0, maxYears = 30 }) {
  const endDate = addDays(today, maxYears * 365)
  const { ledger: rows } = simulatePlan({ transactions, rates, today, endDate, monthly: monthlyDeposit })
  let interest = 0
  let deposits = 0
  for (const row of rows) {
    if (row.date < today) continue
    interest += row.interest
    deposits += row.deposits - row.withdrawals - row.fees
    const reached = row.date === today ? row.available >= target : row.balance >= target
    if (reached) {
      return { date: row.date, days: daysBetween(today, row.date), interest, deposits, balance: row.balance }
    }
  }
  return null
}

const SUMMED = ['opening', 'deposits', 'withdrawals', 'fees', 'charges', 'available', 'grossInterest', 'serviceCharge', 'interest', 'balance']

/**
 * The whole account's ledger when several people save in it. Everyone earns
 * interest on their own money, so each person's transactions are simulated
 * on their own and the days are added up. `groups` is a list of transaction
 * lists, one per person. Same row fields as simulateLedger.
 */
export function simulateGroupLedger({ groups, rates, fromDate, endDate }) {
  // A group is a list of transactions, or { transactions, rates } for a person
  // with their own rate.
  const people = groups
    .map(g => (Array.isArray(g) ? { transactions: g, rates } : { transactions: g.transactions, rates: g.rates ?? rates }))
    .filter(p => p.transactions.length > 0)
  if (people.length <= 1) {
    return simulateLedger({ transactions: people[0]?.transactions ?? [], rates: people[0]?.rates ?? rates, fromDate, endDate })
  }
  // A shared start date, so every person's rows line up day by day.
  const start = [fromDate, ...people.flatMap(p => p.transactions.map(t => t.date))].sort()[0]
  const ledgers = people.map(p => simulateLedger({ transactions: p.transactions, rates: p.rates, fromDate: start, endDate }))
  return ledgers[0].map((row, i) => {
    const total = { date: row.date }
    for (const key of SUMMED) total[key] = ledgers.reduce((sum, l) => sum + l[i][key], 0)
    return total
  })
}

/**
 * One month's statement from a ledger: where it started and ended, and what
 * happened in between. For the current month, up to now (today's interest is
 * credited tonight). Null for a month with no days yet, or none in the ledger.
 *   { from, to, current, opening, deposits, withdrawals, fees, charges,
 *     interest, serviceCharge, closing }
 * opening + deposits - withdrawals - fees - charges + interest = closing.
 */
export function monthStatement(ledger, month, today) {
  const days = ledger.filter(r => r.date.startsWith(month) && r.date <= today)
  if (!days.length) return null
  const last = days.at(-1)
  const current = last.date === today
  const credited = current ? days.slice(0, -1) : days
  const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0)
  return {
    from: days[0].date,
    to: last.date,
    current,
    opening: days[0].opening,
    deposits: sum(days, 'deposits'),
    withdrawals: sum(days, 'withdrawals') - sum(days, 'charges'),
    fees: sum(days, 'fees'),
    charges: sum(days, 'charges'),
    interest: sum(credited, 'interest'),
    serviceCharge: sum(credited, 'serviceCharge'),
    closing: current ? last.available : last.balance,
  }
}

/**
 * Interest month by month, newest first, from a ledger that covers today.
 * Only days before today count (today's interest is credited tonight), the
 * same rule as summarize(). `balance` is the balance at the end of the month,
 * or now for the current month (the same figure as summarize's balance).
 *   [{ month: '2026-11', interest, balance, current }]
 */
export function interestByMonth(ledger, today) {
  const months = new Map()
  for (const row of ledger) {
    if (row.date >= today) {
      const current = months.get(today.slice(0, 7))
      if (row.date === today && current) current.balance = row.available
      break
    }
    const month = row.date.slice(0, 7)
    const entry = months.get(month) ?? { month, interest: 0, balance: 0, current: month === today.slice(0, 7) }
    entry.interest += row.interest
    entry.balance = row.balance
    months.set(month, entry)
  }
  return [...months.values()].reverse()
}
