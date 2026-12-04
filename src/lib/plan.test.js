import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withCharges } from './charge.js'
import { addMonths } from './dates.js'
import { levelWithdrawal, planGoal, simulateLedger, simulatePlan, withdrawalFee } from './interest.js'
import { sanitizeGoal } from './storage.js'

const TODAY = '2026-12-03'
const RATES = [{ from: '2026-01-01', annualRate: 0.4, serviceCharge: 0.1 }]
const START = [{ id: 's', type: 'deposit', amount: 2116434.48, date: '2026-11-01' }]
const plan = (monthly, endDate = addMonths(TODAY, 12), transactions = START, rates = RATES) => simulatePlan({ transactions, rates, today: TODAY, endDate, monthly })
const at = (ledger, day) => ledger.find(r => r.date === day)

test('a plan is the same as entering each month by hand, fee included', () => {
  for (const monthly of [30000, -30000]) {
    const byHand = [...START]
    for (let m = 1; m <= 12; m++) byHand.push({ id: `h${m}`, type: monthly > 0 ? 'deposit' : 'withdrawal', amount: Math.abs(monthly), date: addMonths(TODAY, m) })
    const end = addMonths(TODAY, 12)
    assert.deepEqual(plan(monthly).ledger, simulateLedger({ transactions: byHand, rates: RATES, fromDate: TODAY, endDate: end }))
  }
  const { moved, runsOut } = plan(-30000)
  assert.equal(runsOut, null)
  assert.equal(moved, 12 * (30000 + withdrawalFee(30000)), 'taken out, with the 0.2% fees')
})

test('no plan: nothing changes', () => {
  const end = addMonths(TODAY, 12)
  assert.deepEqual(plan(0).ledger, simulateLedger({ transactions: START, rates: RATES, fromDate: TODAY, endDate: end }))
})

test('taking more than there is: the last month takes what is left, and it stops', () => {
  const small = [{ id: 's', type: 'deposit', amount: 100000, date: '2026-11-01' }]
  const r = plan(-30000, addMonths(TODAY, 12), small)
  assert.equal(r.runsOut, addMonths(TODAY, 4))
  const day = at(r.ledger, r.runsOut)
  // At most one santim can be left: the fee is rounded to the santim.
  assert.ok(day.available >= 0 && day.available <= 0.01, `left that day: ${day.available}`)
  assert.ok(r.ledger.every(x => x.available >= -0.005), 'never below zero')
  assert.equal(r.ledger.filter(x => x.withdrawals > 0).length, 4)
})

test('keep my balance level: after a year of it the balance is at least the same, and one Birr more is not', () => {
  for (const rates of [RATES, withCharges(RATES, [{ from: '2026-01-01', amount: 10 }])]) {
    const level = levelWithdrawal({ transactions: START, rates, today: TODAY })
    const today = at(simulateLedger({ transactions: START, rates, fromDate: TODAY, endDate: TODAY }), TODAY).available
    const after = (birr) => plan(-birr, addMonths(TODAY, 12), START, rates).ledger.at(-1).balance
    assert.ok(after(level) >= today && after(level + 1) < today, `${level}`)
    // Never far from level along the way (months differ in length).
    const year = plan(-level, addMonths(TODAY, 12), START, rates)
    for (let m = 1; m <= 12; m++) assert.ok(Math.abs(at(year.ledger, addMonths(TODAY, m)).balance - today) < today * 0.005, `month ${m}`)
  }
  assert.ok(levelWithdrawal({ transactions: START, rates: RATES, today: TODAY }) > levelWithdrawal({ transactions: START, rates: withCharges(RATES, [{ from: '2026-01-01', amount: 10 }]), today: TODAY }), 'a standing order leaves less to take')
  assert.equal(levelWithdrawal({ transactions: [], rates: RATES, today: TODAY }), 0)
})

test('the goal date with a plan: taking out makes it later, or never', () => {
  const goal = (monthly) => planGoal({ transactions: START, rates: RATES, today: TODAY, target: 3000000, monthlyDeposit: monthly })
  assert.ok(goal(20000).days < goal(0).days)
  assert.ok(goal(-20000).days > goal(0).days)
  assert.equal(goal(-100000), null)
})

test('a plan to take out is kept', () => {
  assert.deepEqual(sanitizeGoal({ target: 5, monthly: -30000.456 }), { target: 5, monthly: -30000.46 })
  assert.deepEqual(sanitizeGoal({ monthly: 'x' }), { target: null, monthly: 0 })
  assert.deepEqual(sanitizeGoal({ monthly: -1e13 }), { target: null, monthly: 0 })
  assert.deepEqual(sanitizeGoal({ monthly: 999999999999.996 }), { target: null, monthly: 0 }, 'rounds up to the limit: not kept')
})
