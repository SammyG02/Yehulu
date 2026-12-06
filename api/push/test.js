// POST /api/push/test - "Send a test notification" in Settings -> Notifications.
// Sends one notification to the signed-in person's own phones straight away,
// and says what went wrong if it can't: no phone saved, keys missing on the
// server, keys that don't match the app's, or a push service refusing it.
// Only your own phones (the database shows people only their own).

import { send } from '../_lib/app.js'
import { forgetGone, sendToPhones } from '../_lib/push.js'

const SUPABASE_URL = process.env.VITE_SUPABASE_URL
const PUBLIC_KEY = process.env.VITE_SUPABASE_PUBLISHABLE_KEY

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, null)
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.' })
  const token = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '')?.[1]
  if (!token) return send(res, 401, { error: 'Sign in first.' })

  const r = await fetch(`${SUPABASE_URL}/rest/v1/push_subscriptions?select=endpoint,p256dh,auth`, {
    headers: { apikey: PUBLIC_KEY, Authorization: `Bearer ${token}` },
  })
  if (!r.ok) return send(res, r.status === 401 ? 401 : 502, { error: 'Could not read your phones.' })
  const phones = await r.json()

  // What the server has (not the keys themselves).
  const server = {
    keys: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY),
    keysMatch: !process.env.VITE_VAPID_PUBLIC_KEY || process.env.VAPID_PUBLIC_KEY === process.env.VITE_VAPID_PUBLIC_KEY,
    morningJob: Boolean(process.env.CRON_SECRET),
  }
  if (!phones.length) return send(res, 200, { phones: 0, sent: 0, errors: [], server })
  if (!server.keys) return send(res, 200, { phones: phones.length, sent: 0, errors: ['keys'], server })

  try {
    const { sent, gone, errors } = await sendToPhones(phones, { title: 'Yehulu test', body: 'Notifications work on this phone.', url: '/settings/notifications' })
    await forgetGone(gone)
    return send(res, 200, { phones: phones.length, sent, gone: gone.length, errors, server })
  } catch (err) {
    return send(res, 500, { error: `Couldn't send: ${err.message}`, server })
  }
}
