// New versions of the app (the website changes after each push). A home-screen
// app can stay open for days, so it looks for one:
//   - when you come back to it: if nothing is in progress it reloads at once
//   - every few minutes while it's on screen: it offers an "Update" bar
//     instead, so nothing you're doing is interrupted
// "In progress": a sheet or dialog is open, you're typing in a field, or a
// page said so with markBusy (e.g. a statement being reviewed or saved).

const EVERY = 5 * 60 * 1000

let ready = false
let busyCount = 0
const listeners = new Set()

/** Is a new version out (and not loaded yet)? */
export const updateReady = () => ready

/** Calls `fn` when a new version is found. Returns a function to stop. */
export function onUpdateReady(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Something that mustn't be lost by a reload is going on. Returns a function to call when it's over. */
export function markBusy() {
  busyCount++
  let done = false
  return () => {
    if (done) return
    done = true
    busyCount--
  }
}

/** Would reloading now lose something? */
export function isBusy(doc = document) {
  if (busyCount > 0) return true
  if (doc.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) return true
  const el = doc.activeElement
  return Boolean(el && (el.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !/^(button|submit|checkbox|radio|reset)$/.test(el.type))))
}

/** The main script a page loads: it changes with every new version. */
export const mainScript = (html) => html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1] ?? null

/** Starts looking for new versions (production website only). */
export function watchForUpdates({ current = document.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute('src'), reload = () => window.location.reload() } = {}) {
  if (!current) return () => {}
  const check = async () => {
    if (ready || !navigator.onLine) return ready
    try {
      const latest = mainScript(await (await fetch('/', { cache: 'no-store' })).text())
      if (latest && latest !== current) {
        ready = true
        for (const fn of listeners) fn()
      }
    } catch { /* offline or blocked: try again next time */ }
    return ready
  }
  const onVisible = async () => {
    if (document.visibilityState !== 'visible') return
    if (await check() && !isBusy()) reload()
  }
  const timer = setInterval(() => { if (document.visibilityState === 'visible') check() }, EVERY)
  document.addEventListener('visibilitychange', onVisible)
  return () => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisible)
  }
}
