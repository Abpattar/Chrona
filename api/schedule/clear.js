import { setCors, resolveUserId, getSupabase, withUserLockJS, updateUserMeta, deleteAllRecurrenceSeriesJS } from '../_lib/chrona.js'

export default async function handler(req, res) {
  setCors(res, 'POST, DELETE, OPTIONS')

  if (req.method === 'OPTIONS') return res.status(200).end()
  if (!['POST', 'DELETE'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const userId = await resolveUserId(req, res)
  if (!userId) return
  const supabase = getSupabase()
  if (supabase) {
    await withUserLockJS(supabase, userId, null, async () => {
      const { error } = await supabase.from('schedule_items').delete().eq('user_id', userId)
      if (error) {
        const { error: updErr } = await supabase
          .from('schedule_items')
          .update({ status: 'cancelled' })
          .eq('user_id', userId)
        if (updErr) {
          throw new Error(updErr.message)
        }
      }
      await deleteAllRecurrenceSeriesJS(supabase, userId).catch(() => {})
      await updateUserMeta(supabase, userId, { task_sched_meta: {}, unschedulable_items: [] }).catch(() => {})
    })
  }

  return res.status(200).json({ success: true, message: 'Schedule cleared' })
}
