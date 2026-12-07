import {
  setCors,
  resolveUserId,
  getTimezoneContext,
  getSupabase,
  enrichScheduleItem,
  deduplicateScheduleItems,
  saveExtractedTasks,
  runCronosRepairJS,
  withUserLockJS,
  isFixedCommitmentJS,
  fetchRawActiveScheduleItems,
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

    const idempotencyKey = req.headers['idempotency-key'] || body.idempotency_key || null
    const manualTask = {
      title,
      task_type: body.task_type || 'task',
      start_time: body.start_time || null,
      end_time: body.end_time || null,
      deadline: body.deadline || null,
      duration_minutes: body.duration_minutes || (body.start_time && body.end_time ? Math.max(15, Math.round((new Date(body.end_time) - new Date(body.start_time)) / 60000)) : 60),
      priority: Math.max(1, Math.min(4, Number(body.priority) || 3)),
      flexibility: body.flexibility !== false,
      movability: body.movability || (body.flexibility === false ? 'immovable' : 'fluid'),
      splittable: body.splittable,
      depends_on: body.depends_on,
      preferred_period: body.preferred_period,
      completion_note: body.completion_note || null,
    }

    const result = await withUserLockJS(supabase, userId, idempotencyKey, async () => {
      const saveRes = await saveExtractedTasks(supabase, userId, [manualTask], tzCtx)
      if (saveRes.saved.length === 0 && saveRes.unschedulable.length > 0) {
        return {
          status: 200,
          payload: {
            success: true,
            item: saveRes.unschedulable_saved?.[0] || null,
            recoverable: true,
            status: 'unschedulable',
            detail: saveRes.unschedulable[0].reason,
            unschedulable: saveRes.unschedulable,
            validation: saveRes.validation,
          },
        }
      }
      if (saveRes.saved.length === 0 && saveRes.repeated.length > 0) {
        return { status: 200, payload: { success: true, item: saveRes.repeated[0], repeated: true, validation: saveRes.validation } }
      }
      let cronosRepair = null
      const savedItem = saveRes.saved[0] || null
      if (savedItem && (isFixedCommitmentJS(savedItem) || saveRes.fixedConflicts?.length > 0)) {
        const latestItems = await fetchRawActiveScheduleItems(supabase, userId)
        cronosRepair = await runCronosRepairJS(supabase, userId, latestItems, savedItem, tzCtx, {
          autoApply: true,
          notify: true,
        })
      }
      return {
        status: 200,
        payload: {
          success: true,
          item: savedItem,
          saved: saveRes.saved,
          moved: saveRes.moved,
          unschedulable: saveRes.unschedulable,
          fixed_conflicts: cronosRepair?.fixed_conflicts || saveRes.fixedConflicts,
          cronos_repair: cronosRepair,
          validation: cronosRepair?.validation || saveRes.validation,
        },
      }
    })
    return res.status(result.errorStatus || result.status || 200).json(result.payload)
  }

  let items = []

  if (supabase) {
    try {
      const rawItems = await fetchRawActiveScheduleItems(supabase, userId)
      if (rawItems.length > 0) {
        items = rawItems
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
