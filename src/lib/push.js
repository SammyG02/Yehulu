// Turning phone notifications on and off for this device (web push).
// On iPhone this works only in the home-screen app (iOS 16.4 and later).

import { Capacitor } from '@capacitor/core'
import { isInstalled, isIOS } from './install.js'

const KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

/** 'ok' | 'install-first' (iPhone in Safari) | 'unsupported' | 'not-set-up' */
export function pushSupport() {
  if (Capacitor.isNativePlatform()) return 'unsupported'
  if (!KEY) return 'not-set-up'
  if (isIOS() && !isInstalled()) return 'install-first'
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported'
  return 'ok'
}

const toBytes = (base64) => {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4)
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, c => c.charCodeAt(0))
}

/** Rejects with `message` if `promise` takes longer than `ms`: nothing here may hang. */
const inTime = (promise, ms, message) => Promise.race([
  promise,
  new Promise((_, fail) => setTimeout(() => fail(new Error(message)), ms)),
])

/**
 * The notifications helper, registered (always the latest copy) and running.
 * Waits for it to start itself, not for navigator.serviceWorker.ready, which
 * can wait forever on iPhone when an older helper is stuck.
 */
async function runningHelper() {
  const reg = await navigator.serviceWorker.register('/push-sw.js', { scope: '/', updateViaCache: 'none' })
  const worker = reg.installing ?? reg.waiting
  if (worker) {
    await new Promise((done) => {
      const check = () => { if (worker.state === 'activated' || worker.state === 'redundant') { worker.removeEventListener('statechange', check); done() } }
      worker.addEventListener('statechange', check)
      check()
    })
  }
  return reg
}

/** This phone's current subscription, or null. */
export async function currentSubscription() {
  if (pushSupport() !== 'ok') return null
  const reg = await navigator.serviceWorker.getRegistration('/')
  return (await reg?.pushManager.getSubscription()) ?? null
}

/**
 * Is this phone getting notifications for the person signed in now? The
 * browser's subscription alone isn't enough: it may belong to someone who
 * used this phone before. The database only shows people their own phones.
 */
export async function isOnForMe(supabase) {
  const sub = await currentSubscription()
  if (!sub) return false
  const { data } = await supabase.from('push_subscriptions').select('endpoint').eq('endpoint', sub.endpoint).maybeSingle()
  return Boolean(data)
}

/**
 * Asks for permission (must follow a tap) and saves this phone for the
 * signed-in person. Throws with a readable message if it can't.
 */
export async function enablePush(supabase) {
  const support = pushSupport()
  if (support === 'install-first') throw new Error('On iPhone, add Yehulu to your Home Screen first, then turn notifications on there.')
  if (support !== 'ok') throw new Error("This browser can't show notifications.")
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error('Notifications are blocked for Yehulu. Allow them in your phone settings, then try again.')
  const again = 'Close Yehulu fully (swipe it away), open it again, and tap "Turn on" again.'
  const reg = await inTime(runningHelper(), 15000, `The phone's notifications helper didn't start. ${again}`)
  // A fresh sign-up each time: an old one may be stuck or belong to someone else.
  const old = await reg.pushManager.getSubscription()
  if (old) await inTime(old.unsubscribe(), 10000, `The phone didn't let go of the old sign-up. ${again}`).catch(() => {})
  const sub = await inTime(
    reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(KEY) }),
    20000, `The phone didn't answer when signing up for notifications. ${again}`,
  )
  const json = sub.toJSON()
  const { error } = await inTime(
    supabase.rpc('push_subscribe', { p_endpoint: json.endpoint, p_p256dh: json.keys.p256dh, p_auth: json.keys.auth }),
    15000, "Couldn't save this phone: no answer from the server. Check your internet and try again.",
  )
  if (error) throw new Error(error.message)
  return sub
}

/** Asks the phone for the newest notifications helper (iPhones keep an old one for a while). */
export async function refreshHelper() {
  try {
    const reg = await inTime(navigator.serviceWorker.getRegistration('/'), 5000, '')
    await inTime(reg?.update() ?? Promise.resolve(), 8000, '')
  } catch { /* the test goes on with the helper there is */ }
}

/**
 * Resolves true once the phone's helper notes a notification that arrived
 * after `since` (a Date.now() time), false after `ms`. The helper writes the
 * note down (push-sw.js), so it's found even if the page was paused while
 * you were out of the app; a message from the helper is just the quick way.
 */
export function waitForArrival(since, ms = 30000) {
  return new Promise((done) => {
    const sw = navigator.serviceWorker
    let over = false
    const finish = (arrived) => {
      if (over) return
      over = true
      clearInterval(poll)
      clearTimeout(timer)
      sw?.removeEventListener('message', got)
      document.removeEventListener('visibilitychange', look)
      done(arrived)
    }
    const look = async () => {
      try {
        const note = await (await window.caches?.match('/last-push', { cacheName: 'yehulu-push' }))?.json()
        if (note?.at >= since) finish(true)
      } catch { /* not there yet */ }
    }
    const got = (e) => { if (e.data?.type === 'yehulu-push') finish(true) }
    const poll = setInterval(look, 1000)
    const timer = setTimeout(async () => { await look(); finish(false) }, ms)
    document.addEventListener('visibilitychange', look)
    sw?.addEventListener('message', got)
    sw?.startMessages?.()
  })
}

/** Stops notifications on this phone. */
export async function disablePush(supabase) {
  const sub = await inTime(currentSubscription(), 10000, "The phone didn't answer. Close Yehulu fully, open it again, and try again.")
  if (!sub) return
  const { error } = await inTime(supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint), 15000, 'No answer from the server. Check your internet and try again.')
  // Keep the phone subscribed if the database still has it, so turning off
  // can be tried again (otherwise notifications would keep coming silently).
  if (error) throw new Error(`Couldn't turn notifications off: ${error.message}`)
  await inTime(sub.unsubscribe(), 10000, '').catch(() => {})
}
