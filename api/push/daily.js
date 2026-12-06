// GET /api/push/daily - the 9:00 (Ethiopia) notifications job, run by Vercel
// Cron (see vercel.json). Vercel sends Authorization: Bearer <CRON_SECRET>.
// Works out each person's weekly summary, goals reached and reminders, sends
// them once, and records what was sent. Goals reached and the weekly summary
// also go in everyone's bell (migration 023), phone or not, whatever their
// phone settings: those switches are about phone notifications. Each month's
// closing balance goes in the bell only.

import { planNotifications } from '../../src/lib/notify.js'
import { rpc, send, todayInAddis } from '../_lib/app.js'
import { sendToPhones } from '../_lib/push.js'

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return send(res, 401, { error: 'Not allowed.' })

  const today = todayInAddis()
  let users
  try {
    users = await rpc('push_due', { secret })
  } catch (err) {
    return send(res, 502, { error: `Couldn't read who to notify (${err.message}).` })
  }

  let notifications = 0
  let phones = 0
  const failed = []
  for (const user of users ?? []) {
    // One notification at a time, recorded straight after it's sent: if the job
    // stops halfway, nobody gets the same notification again tomorrow, and
    // one person's problem doesn't stop everyone else's.
    try {
      for (const n of planNotifications(user, today).filter(n => n.kind !== 'month')) {
        const { sent, gone } = await sendToPhones(user.phones ?? [], n)
        phones += sent
        notifications++
        if (sent > 0) await rpc('push_mark', { secret, sent: [{ user_id: user.user_id, kind: n.kind, key: n.key }] })
        for (const endpoint of gone) await rpc('push_forget', { secret, p_endpoint: endpoint }).catch(() => {})
      }
    } catch (err) {
      failed.push(err.message)
    }
  }
  // The bell: for everyone, not only people with phones. One person's
  // problem doesn't stop everyone else's.
  let notices = 0
  const bellFailed = []
  let everyone = []
  try {
    everyone = await rpc('notice_due', { secret }) ?? []
  } catch (err) {
    // A database without 023 has no bell notices to write.
    if (err.status !== 404) bellFailed.push(`bell: ${err.message}`)
  }
  for (const user of everyone) {
    try {
      const items = planNotifications({ ...user, settings: {} }, today)
        .filter(n => n.kind === 'goal' || n.kind === 'weekly' || n.kind === 'month')
        .map(n => ({ user_id: user.user_id, account_id: n.kind === 'weekly' ? '' : n.key.split(':')[0], kind: n.kind, key: n.key, title: n.title, body: n.body, url: n.url }))
      if (items.length) notices += await rpc('notice_add', { secret, items })
    } catch (err) {
      bellFailed.push(`bell: ${err.message}`)
    }
  }
  // Failing outright, for phones or for the bell, shows as an error in Vercel.
  const pushBroken = failed.length > 0 && phones === 0
  const bellBroken = bellFailed.length > 0 && notices === 0
  return send(res, pushBroken || bellBroken ? 500 : 200, { today, people: users?.length ?? 0, notifications, delivered: phones, notices, failed: [...failed, ...bellFailed] })
}
