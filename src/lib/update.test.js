import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isBusy, mainScript, markBusy } from './update.js'

const page = ({ dialog = false, active = null } = {}) => ({ querySelector: () => (dialog ? {} : null), activeElement: active })

test('finds the main script in the page', () => {
  assert.equal(mainScript('<script type="module" crossorigin src="/assets/index-DUkMuXzP.js"></script>'), '/assets/index-DUkMuXzP.js')
  assert.equal(mainScript('<html></html>'), null)
})

test('busy: a sheet or dialog open, typing in a field, or a page saying so', () => {
  assert.equal(isBusy(page()), false)
  assert.equal(isBusy(page({ dialog: true })), true)
  assert.equal(isBusy(page({ active: { tagName: 'INPUT', type: 'text' } })), true)
  assert.equal(isBusy(page({ active: { tagName: 'TEXTAREA' } })), true)
  assert.equal(isBusy(page({ active: { tagName: 'INPUT', type: 'checkbox' } })), false)
  assert.equal(isBusy(page({ active: { tagName: 'BUTTON' } })), false)
  const done = markBusy()
  assert.equal(isBusy(page()), true)
  done()
  done()
  assert.equal(isBusy(page()), false, 'calling it twice counts once')
})
