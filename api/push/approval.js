// POST /api/push/approval  with your sign-in (Authorization: Bearer <access token>)
//   { "asked": "entry" | "change" | "join", "id": "..." }   tell the owner something waits
//   { "decided": "<account id>" }                              tell members what the owner decided
// The database checks who may ask and remembers what was sent, so nobody is
// told twice (push_ask and push_decided in migration 019).

import { send } from '../_lib/app.js'
import { forgetGone, readBody, sendToPhones } from '../_lib/push.js'

const SUPABASE_URL = process.env.VITE_SUPABASE_URL
const PUBLIC_KEY = process.env.VITE_SUPABASE_PUBLISHABLE_KEY
const UUID = /^[0-9a-f-]{36}$/i

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return send(res, 204, null)
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.' })
  const token = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '')?.[1]
  const body = readBody(req)
  if (!token || !body) return send(res, 400, { error: 'Missing sign-in.' })

  let call
  if (['entry', 'change', 'join'].includes(body.asked) && UUID.test(body.id ?? '')) call = ['push_ask', { what: body.asked, id: body.id }]
  else if (UUID.test(body.decided ?? '')) call = ['push_decided', { acc: body.decided }]
  else return send(res, 400, { error: 'Bad request.' })

  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${call[0]}`, {
    method: 'POST',
    headers: { apikey: PUBLIC_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(call[1]),
  })
  if (!r.ok) return send(res, r.status === 401 ? 401 : 502, { error: 'Could not check that.' })
  const found = await r.json()
  const messages = (Array.isArray(found) ? found : [found]).filter(m => m?.phones?.length)
  let sent = 0
  try {
    for (const m of messages) {
      const result = await sendToPhones(m.phones, { title: m.title, body: m.body, url: m.url })
      sent += result.sent
      await forgetGone(result.gone)
    }
  } catch (err) {
    return send(res, 500, { error: `Couldn't send: ${err.message}` })
  }
  return send(res, 200, { sent })
}
