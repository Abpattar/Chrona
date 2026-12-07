import {
  setCors,
  resolveUserId,
  getTimezoneContext,
  getSupabase,
  enrichScheduleItem,
  scheduleBatchEDFJS,
  runCronosRepairJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
  toDbScheduleRow,
  toDbSchedulePatch,
  getUserMeta,
  fetchRawActiveScheduleItems,
} from '../_lib/chrona.js'

function formatLocalSlot(isoStr, tzCtx) {
  try {
    const dt = new Date(isoStr)
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tzCtx.tzName,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(dt)
  } catch {
    return isoStr
  }
}

export default async function handler(req, res) {
  setCors(res, 'POST, OPTIONS')

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed', detail: 'HTTP 405: Use POST' })
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})
  const taskId = body.task_id || null
  const allUnplaced = Boolean(body.all_unplaced)
  const userId = await resolveUserId(req, res)
  if (!userId) return
  const tzCtx = getTimezoneContext(req, body)
  const supabase = getSupabase()
  const idempotencyKey = req.headers['idempotency-key'] || body.idempotency_key || null

  if (!supabase) {
    return res.status(500).json({ error: 'Database not configured', detail: 'Database not configured' })
  }

  try {
    const out = await withUserLockJS(supabase, userId, idempotencyKey, async () => {
      const items = await fetchRawActiveScheduleItems(supabase, userId)

      let targets = []
      if (taskId) {
        const found = items.find((it) => it.id === taskId)
        if (!found) {
          return { status: 404, body: { error: 'Task not found', detail: 'Task not found' } }
        }
        targets = [found]
      } else if (allUnplaced) {
        targets = items.filter(
          (it) => it.status === 'pending' || it.status === 'skipped' || it.status === 'unschedulable' || !it.start_time
        )
      }

      if (targets.length === 0) {
        const repair = await runCronosRepairJS(supabase, userId, items, null, tzCtx, {
          autoApply: true,
          notify: true,
        })
        return {
          status: 200,
          body: {
            success: true,
            message: repair.repaired ? repair.explanation : 'All tasks are already placed cleanly.',
            rescheduled_items: (repair.changes || []).map((c) => ({
              id: c.task_id,
              task_id: c.task_id,
              title: c.title,
              start_time: c.new_start,
              end_time: c.new_end,
              auto_rescheduled: true,
            })),
            unschedulable_tasks: repair.unschedulable_tasks || [],
            validation: repair.validation,
          },
        }
      }

      const targetIds = new Set(targets.map((t) => t.id))
      const anchoredItems = items.filter((it) => !targetIds.has(it.id))
      const userPrefs = await getUserMeta(supabase, userId).catch(() => ({}))

      const plan = scheduleBatchEDFJS({
        existingItems: anchoredItems,
        incomingTasks: targets.map((t) => ({
          ...t,
          preferred_start: null,
          start_time: null,
          end_time: null,
          duration_minutes: t.duration_minutes || 60,
        })),
        userPrefs,
        tzCtx,
      })

      if (plan.validation && plan.validation.flex_valid === false) {
        throw new Error(`Validation failed: ${(plan.validation.errors || []).join('; ')}`)
      }

      const updates = []
      const inserts = []
      const byOrigId = new Map()
      for (const p of plan.placements) {
        const origId = p.parent_task_id || p.id
        if (origId && !byOrigId.has(origId)) {
          byOrigId.set(origId, true)
          updates.push({
            id: origId,
            patch: toDbSchedulePatch({
              ...(p.is_split_part ? { title: p.title } : {}),
              start_time: p.start_time,
              end_time: p.end_time,
              status: 'rescheduled',
              duration_minutes: p.duration_minutes,
              original_duration_minutes: p.original_duration_minutes,
              remaining_duration_minutes: p.remaining_duration_minutes,
              splittable: p.splittable,
              depends_on: p.depends_on,
              preferred_period: p.preferred_period,
              split_group_id: p.split_group_id,
              parent_task_id: p.parent_task_id,
              completion_note: `Auto-rescheduled to ${formatLocalSlot(p.start_time, tzCtx)}`,
            }),
          })
        } else {
          inserts.push(toDbScheduleRow({ ...p, status: 'rescheduled', completion_note: `Split auto-rescheduled` }, userId))
        }
      }
      for (const u of plan.unschedulable) {
        if (u.task?.id) {
          updates.push({
            id: u.task.id,
            patch: toDbSchedulePatch({
              start_time: null,
              end_time: null,
              status: 'unschedulable',
              remaining_duration_minutes: u.required_minutes,
              completion_note: u.reason,
            }),
          })
        }
      }
      for (const m of plan.movedExisting) {
        if (m.id) {
          updates.push({
            id: m.id,
            patch: toDbSchedulePatch({
              start_time: m.start_time,
              end_time: m.end_time,
              status: 'rescheduled',
              completion_note: m.completion_note,
            }),
          })
        }
      }

      const mut = await applyScheduleMutationsAtomicJS(supabase, userId, { inserts, updates, deletes: [] })
      const rescheduled = [...mut.updated, ...mut.inserted].map((row) => ({
        ...enrichScheduleItem(row),
        task_id: row.id,
        rescheduled_to: row.start_time,
        auto_rescheduled: true,
      }))

      const msg =
        rescheduled.length === 1
          ? `Rescheduled "${rescheduled[0].title}" to ${formatLocalSlot(rescheduled[0].start_time, tzCtx)} ⚡`
          : rescheduled.length > 1
          ? `Rescheduled ${rescheduled.length} task(s) into open focus slots ⚡`
          : plan.unschedulable.length > 0
          ? `Could not reschedule ${plan.unschedulable.length} task(s): ${plan.unschedulable.map((u) => u.reason).join('; ')}`
          : 'No tasks changed.'

      return {
        status: 200,
        body: {
          success: true,
          message: msg,
          rescheduled_items: rescheduled,
          unschedulable_tasks: plan.unschedulable,
          validation: plan.validation,
        },
      }
    })

    return res.status(out.status).json(out.body)
  } catch (err) {
    console.error('auto-reschedule error:', err)
    return res.status(500).json({
      error: err.message || 'Failed to reschedule',
      detail: err.message || 'Failed to reschedule',
    })
  }
}
