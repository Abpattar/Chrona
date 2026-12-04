import { setCors, resolveUserId, getSupabase } from '../_lib/chrona.js'

export default async function handler(req, res) {
  setCors(res, 'POST, OPTIONS')
  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })

  const userId = await resolveUserId(req, res)
  if (!userId) return

  const action = String(req.query?.action || '').toLowerCase()
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})
  const taskId = body.task_id
  if (!taskId) return res.status(400).json({ error: 'task_id is required' })

  const supabase = getSupabase()
  if (action === 'complete') {
    if (supabase) {
      await supabase
        .from('schedule_items')
        .update({
          status: 'completed',
          actual_end: new Date().toISOString(),
          completion_note: body.note || null,
        })
        .eq('id', taskId)
        .eq('user_id', userId)
    }
    return res.status(200).json({ success: true, task_id: taskId, status: 'completed' })
  }

  if (action === 'skip') {
    if (supabase) {
      await supabase
        .from('schedule_items')
        .update({
          status: 'skipped',
          completion_note: body.note || 'Deferred by user',
        })
        .eq('id', taskId)
        .eq('user_id', userId)
    }
    return res.status(200).json({ success: true, task_id: taskId, status: 'skipped' })
  }

  return res.status(404).json({ error: `Unknown task action: ${action}` })
}
