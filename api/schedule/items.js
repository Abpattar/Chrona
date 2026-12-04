import {
  setCors,
  resolveUserId,
  getTimezoneContext,
  getSupabase,
  enrichScheduleItem,
  deduplicateScheduleItems,
} from '../_lib/chrona.js'

export default async function handler(req, res) {
  setCors(res, 'GET, POST, OPTIONS')

  if (req.method === 'OPTIONS') {
    return res.status(200).end()
  }

  const userId = await resolveUserId(req, res)
  if (!userId) return
  const tzCtx = getTimezoneContext(req)
  const supabase = getSupabase()

  if (req.method === 'POST') {
    let body = req.body
    if (typeof body === 'string') {
      try { body = JSON.parse(body) } catch { body = {} }
    }
    body = body || {}
    const title = String(body.title || '').trim()
    if (!title) return res.status(400).json({ detail: 'title is required' })
    const row = {
      user_id: userId,
      title,
      task_type: body.task_type || 'task',
      start_time: body.start_time || null,
      end_time: body.end_time || null,
      deadline: body.deadline || null,
      priority: Math.max(1, Math.min(4, Number(body.priority) || 3)),
      flexibility: body.flexibility !== false,
      status: body.status || 'scheduled',
      completion_note: body.completion_note || null,
    }
    if (!supabase) return res.status(200).json({ success: true, item: enrichScheduleItem({ id: `local-${Date.now()}`, ...row }) })
    const { data, error } = await supabase.from('schedule_items').insert(row).select().single()
    if (error) return res.status(500).json({ detail: error.message })
    return res.status(200).json({ success: true, item: enrichScheduleItem(data) })
  }

  let items = []

  if (supabase) {
    try {
      const { data } = await supabase
        .from('schedule_items')
        .select('*')
        .eq('user_id', userId)
        .neq('status', 'cancelled')
        .order('start_time', { ascending: true })

      if (data && data.length > 0) {
        items = data.map(enrichScheduleItem)
      } else {
        const { data: evts } = await supabase
          .from('events')
          .select('*')
          .eq('user_id', userId)
          .order('event_datetime', { ascending: true })
        if (evts) {
          items = evts.map((e) =>
            enrichScheduleItem({
              id: e.id,
              title: e.title,
              start_time: e.event_datetime || e.fixed_start,
              end_time: e.fixed_end,
              duration_minutes: e.duration_minutes || 60,
              priority: e.priority || 2,
              movability: e.flexibility === false ? 'immovable' : 'negotiable',
              status: e.status || 'scheduled',
            })
          )
        }
      }
    } catch (err) {
      console.warn('Supabase fetch error in /api/schedule/items:', err.message)
    }
  }

  items = deduplicateScheduleItems(items, tzCtx.offsetMinutes)

  return res.status(200).json({
    success: true,
    items,
  })
}
