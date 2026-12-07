import {
  setCors,
  resolveUserId,
  getTimezoneContext,
  getSupabase,
  processScheduleChatTurnJS,
} from './_lib/chrona.js'

export default async function handler(req, res) {
  setCors(res, 'POST, OPTIONS')

  if (req.method === 'OPTIONS') {
    return res.status(200).end()
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed', detail: 'HTTP 405: Use POST' })
  }

  let body = req.body
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      body = {}
    }
  }
  body = body || {}

  const message = (body.message || '').trim()
  if (!message) {
    return res.status(400).json({ error: 'Message is required', detail: 'Message is required' })
  }

  const userId = await resolveUserId(req, res)
  if (!userId) return
  const tzCtx = getTimezoneContext(req, body)
  const supabase = getSupabase()
  const history = Array.isArray(body.history)
    ? body.history
    : Array.isArray(body.context?.history)
    ? body.context.history
    : []
  const idempotencyKey = req.headers['idempotency-key'] || body.idempotency_key || null

  try {
    const turn = await processScheduleChatTurnJS(supabase, userId, {
      message,
      history,
      tzCtx,
      idempotencyKey,
      source: 'chat',
    })

    return res.status(200).json({
      message: turn.message,
      action: turn.action,
      tasks_saved: turn.tasks_saved,
      tasks_extracted: turn.tasks_saved,
      tasks_moved: turn.tasks_moved,
      tasks_cancelled: turn.tasks_cancelled,
      repeated_tasks: turn.repeated_tasks,
      unschedulable_tasks: turn.unschedulable_tasks,
      fixed_conflicts: turn.fixed_conflicts,
      clarification_needed: turn.clarification_needed,
      schedule_trigger:
        turn.tasks_saved.length > 0 ||
        turn.tasks_cancelled.length > 0 ||
        Boolean(turn.cronos_repair?.repaired),
      cronos_repair: turn.cronos_repair,
      validation: turn.validation,
      quick_actions: [],
    })
  } catch (err) {
    console.error('Gemini chat error in api/chat:', err.message)
    return res.status(500).json({
      error: err.message || 'AI chat failed',
      detail: err.message || 'AI chat failed',
    })
  }
}
