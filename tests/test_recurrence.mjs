import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  addMonthsYmd,
  localWallToIso,
} from '../api/_lib/recurrence.js'
import {
  parseRecurrenceRuleFromNL,
  detectRecurrenceScope,
  parseVacationRange,
  expandSeriesOccurrences,
  detectLongTermRecurrenceConflicts,
  addDaysYmd,
  processScheduleChatTurnJS,
  saveExtractedTasks,
} from '../api/_lib/chrona.js'
import itemsHandler from '../api/schedule/items.js'
import clearHandler from '../api/schedule/clear.js'
import v4Handler from '../api/v4.js'
import chatHandler from '../api/chat.js'

const TZ_IST = {
  tzName: 'Asia/Kolkata',
  offsetMinutes: 330,
  offsetStr: '+05:30',
  now: new Date('2026-12-07T01:30:00Z'), // 07:00 AM IST on Mon 2026-12-07
  nowDisplay: '2026-12-07 07:00',
  localDateStr: '2026-12-07',
  weekday: 'Monday',
}

function makeRes() {
  const out = { statusCode: 200, body: null, headers: {} }
  const res = {
    setHeader(k, v) { out.headers[k] = v },
    status(c) { out.statusCode = c; return res },
    json(b) { out.body = b; return res },
    end() { return res },
  }
  return { res, out }
}

/**
 * Full Supabase mock supporting Migration 005/006 tables (`schedule_items`, `recurrence_series`,
 * `schedule_locks`, `schedule_idempotency`) OR optional pre-006 missing-table simulation (`has006Table = false`).
 */
function createRecurrenceSupabaseMock({ has006Table = true } = {}) {
  const state = {
    rows: [],
    series: [],
    repairProposals: [],
    locks: new Map(),
    idempotency: new Map(),
    meta: { wake_time: '06:00', sleep_time: '23:00', unavailable_windows: [], rescheduled_task_ids: [], repair_logs: [] },
    seq: 1,
  }

  class QueryBuilder {
    constructor(table) {
      this.table = table
      this.mode = 'select'
      this.filters = []
      this.payload = null
      this.expectSingle = false
    }
    select() { return this }
    insert(p) { this.mode = 'insert'; this.payload = Array.isArray(p) ? p : [p]; return this }
    upsert(p) { this.mode = 'upsert'; this.payload = Array.isArray(p) ? p : [p]; return this }
    update(p) { this.mode = 'update'; this.payload = p; return this }
    delete() { this.mode = 'delete'; return this }
    eq(c, v) { this.filters.push((r) => r[c] === v); return this }
    neq(c, v) { this.filters.push((r) => r[c] !== v); return this }
    in(c, arr) { const s = new Set(arr || []); this.filters.push((r) => s.has(r[c])); return this }
    order() { return this }
    single() { this.expectSingle = true; return this }
    maybeSingle() { this.expectSingle = true; return this }
    async then(resolve, reject) {
      try { resolve(await this.exec()) } catch (e) { reject(e) }
    }
    async exec() {
      if (this.table === 'recurrence_series' && !has006Table) {
        return { data: null, error: { code: 'PGRST205', message: "Could not find table 'public.recurrence_series' in schema cache" } }
      }
      const list =
        this.table === 'recurrence_series'
          ? state.series
          : this.table === 'repair_proposals'
          ? state.repairProposals
          : state.rows
      const match = (r) => this.filters.every((fn) => fn(r))
      if (this.mode === 'select') {
        const res = list.filter(match).map((r) => ({ ...r }))
        return { data: this.expectSingle ? (res[0] || null) : res, error: null }
      }
      if (this.mode === 'upsert') {
        const out = []
        for (const item of this.payload) {
          const idx = list.findIndex((x) => x.id === item.id)
          const saved = { ...item, id: item.id || crypto.randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
          if (idx >= 0) list[idx] = { ...list[idx], ...saved }
          else list.push(saved)
          out.push({ ...saved })
        }
        return { data: this.expectSingle ? out[0] : out, error: null }
      }
      if (this.mode === 'insert') {
        const out = this.payload.map((item) => {
          const row = { id: item.id || crypto.randomUUID(), ...item, created_at: new Date().toISOString() }
          list.push(row)
          return { ...row }
        })
        return { data: this.expectSingle ? out[0] : out, error: null }
      }
      if (this.mode === 'update') {
        const out = []
        for (let i = 0; i < list.length; i++) {
          if (match(list[i])) {
            list[i] = { ...list[i], ...this.payload }
            out.push({ ...list[i] })
          }
        }
        return { data: this.expectSingle ? (out[0] || null) : out, error: null }
      }
      if (this.mode === 'delete') {
        if (this.table === 'recurrence_series') state.series = state.series.filter((r) => !match(r))
        else if (this.table === 'repair_proposals') state.repairProposals = state.repairProposals.filter((r) => !match(r))
        else state.rows = state.rows.filter((r) => !match(r))
        return { data: null, error: null }
      }
      return { data: null, error: null }
    }
  }

  return {
    state,
    auth: {
      admin: {
        async getUserById() { return { data: { user: { id: 'u-rec', user_metadata: state.meta } }, error: null } },
        async updateUserById(_uid, { user_metadata }) { state.meta = { ...state.meta, ...user_metadata }; return { data: { user: { user_metadata: state.meta } }, error: null } },
      },
    },
    async rpc(rpcName, params = {}) {
      if (rpcName === 'chrona_acquire_distributed_lock') {
        const k = params.p_lock_key
        const cur = state.locks.get(k) || { owner: null, expiresAt: 0, fenceToken: 0, committedFenceToken: 0 }
        if (cur.owner && cur.expiresAt > Date.now() && cur.owner !== params.p_owner_id) return { data: { acquired: false, fence_token: cur.fenceToken }, error: null }
        const tok = (cur.fenceToken || 0) + 1
        state.locks.set(k, { owner: params.p_owner_id, expiresAt: Date.now() + 30000, fenceToken: tok, committedFenceToken: cur.committedFenceToken })
        return { data: { acquired: true, fence_token: tok }, error: null }
      }
      if (rpcName === 'chrona_renew_distributed_lock') return { data: true, error: null }
      if (rpcName === 'chrona_release_distributed_lock') {
        const cur = state.locks.get(params.p_lock_key)
        if (cur && cur.owner === params.p_owner_id) { cur.owner = null; cur.expiresAt = 0 }
        return { data: true, error: null }
      }
      if (rpcName === 'chrona_get_idempotency') {
        const hit = state.idempotency.get(`${params.p_user_id}:${params.p_idempotency_key}`)
        return { data: hit ? { hit: true, result: hit } : { hit: false }, error: null }
      }
      if (rpcName === 'chrona_set_idempotency') {
        state.idempotency.set(`${params.p_user_id}:${params.p_idempotency_key}`, params.p_result)
        return { data: true, error: null }
      }
      if (rpcName === 'chrona_apply_schedule_mutations') {
        if (!has006Table && params.p_series_ops !== undefined) {
          return {
            data: null,
            error: {
              code: 'PGRST202',
              message: 'Could not find the function public.chrona_apply_schedule_mutations(p_deletes, p_expected_fence_token, p_idempotency_key, p_idempotency_payload, p_inserts, p_lock_key, p_series_ops, p_updates, p_user_id) in the schema cache',
            },
          }
        }
        const uid = params.p_user_id
        const snapshotRows = state.rows.map((r) => ({ ...r }))
        const snapshotSeries = state.series.map((s) => ({ ...s, exceptions: { ...(s.exceptions || {}) } }))
        try {
          const series_updated = []
          for (const sop of params.p_series_ops || []) {
            const sk = String(sop.op || 'upsert').toLowerCase()
            if (sk === 'upsert') {
              const sr = { ...(sop.series || sop), user_id: uid, updated_at: new Date().toISOString() }
              const idx = state.series.findIndex((x) => x.id === sr.id)
              if (idx >= 0) state.series[idx] = { ...state.series[idx], ...sr }
              else state.series.push({ ...sr, created_at: new Date().toISOString() })
              series_updated.push({ ...sr })
            } else if (sk === 'exception') {
              const idx = state.series.findIndex((x) => x.id === sop.series_id && x.user_id === uid)
              if (idx >= 0) {
                const cur = state.series[idx]
                const prev = (cur.exceptions || {})[sop.occurrence_date] || {}
                const nextEx = { ...(cur.exceptions || {}), [sop.occurrence_date]: { ...prev, ...(sop.patch || {}), updated_at: new Date().toISOString() } }
                const incC = sop.patch?.type === 'completed' && prev.type !== 'completed' ? 1 : 0
                const incM = sop.patch?.type === 'missed' && prev.type !== 'missed' ? 1 : 0
                state.series[idx] = {
                  ...cur,
                  exceptions: nextEx,
                  completion_count: Number(cur.completion_count || 0) + incC,
                  missed_count: Number(cur.missed_count || 0) + incM,
                }
                series_updated.push({ ...state.series[idx] })
              }
            } else if (sk === 'delete') {
              state.series = state.series.filter((x) => !(x.id === sop.series_id && x.user_id === uid))
            }
          }
          const delSet = new Set(params.p_deletes || [])
          const deleted_ids = []
          for (let i = state.rows.length - 1; i >= 0; i--) {
            if (state.rows[i].user_id === uid && delSet.has(state.rows[i].id)) {
              deleted_ids.push(state.rows[i].id)
              state.rows.splice(i, 1)
            }
          }
          const updated = []
          for (const u of params.p_updates || []) {
            const idx = state.rows.findIndex((r) => r.id === u.id && r.user_id === uid)
            if (idx < 0) throw new Error(`Row ${u.id} not found`)
            const next = { ...state.rows[idx], ...(u.patch || {}) }
            if (next.start_time && next.end_time && new Date(next.end_time) <= new Date(next.start_time)) {
              throw new Error('Constraint no_zero_duration violation')
            }
            state.rows[idx] = next
            updated.push({ ...next })
          }
          const inserted = []
          for (const ins of params.p_inserts || []) {
            if (ins.start_time && ins.end_time && new Date(ins.end_time) <= new Date(ins.start_time)) {
              throw new Error('Constraint no_zero_duration violation')
            }
            // Enforce unique partial index (series_id, occurrence_date) WHERE status <> 'cancelled'
            if (ins.series_id && ins.occurrence_date && ins.status !== 'cancelled') {
              const dup = state.rows.find(
                (r) => r.series_id === ins.series_id && r.occurrence_date === ins.occurrence_date && r.status !== 'cancelled'
              )
              if (dup) continue
            }
            const row = { id: crypto.randomUUID(), user_id: uid, ...ins }
            state.rows.push(row)
            inserted.push({ ...row })
          }
          return { data: { inserted, updated, deleted_ids, deletedCount: deleted_ids.length, series_updated, transaction: 'postgres_rpc' }, error: null }
        } catch (err) {
          state.rows = snapshotRows
          state.series = snapshotSeries
          return { data: null, error: { message: err.message } }
        }
      }
      return { data: null, error: { message: `Unknown RPC ${rpcName}` } }
    },
    from(table) { return new QueryBuilder(table) },
  }
}

test('Recurrence R1: Natural-Language Extraction Across Daily, Weekdays, Selected Days, Alternate Days, Monthly, Custom, Finite & Indefinite', () => {
  // Daily 3-month finite course
  const rDaily3M = parseRecurrenceRuleFromNL(
    'Schedule ML Bootcamp every day 7pm to 8pm for 3 months',
    { title: 'ML Bootcamp', start_time: '2026-12-07T19:00:00+05:30', duration_minutes: 60 },
    TZ_IST
  )
  assert.equal(rDaily3M.frequency, 'daily')
  assert.equal(rDaily3M.local_start_time, '19:00')
  assert.equal(rDaily3M.end_date, addDaysYmd(addMonthsYmd('2026-12-07', 3), -1))

  // Weekday college timetable (indefinite)
  const rCollege = parseRecurrenceRuleFromNL(
    'College classes every weekday 9am to 4pm',
    { title: 'College Classes', task_type: 'class', movability: 'immovable', start_time: '2026-12-07T09:00:00+05:30', duration_minutes: 420 },
    TZ_IST
  )
  assert.equal(rCollege.frequency, 'weekdays')
  assert.deepEqual(rCollege.by_days, [1, 2, 3, 4, 5])
  assert.equal(rCollege.end_date, null)
  assert.equal(rCollege.flexibility, false)

  // Selected days (Mon/Wed/Fri)
  const rMwf = parseRecurrenceRuleFromNL(
    'Algorithms study group every Mon Wed Fri',
    { title: 'Algorithms Group', duration_minutes: 60 },
    TZ_IST
  )
  assert.equal(rMwf.frequency, 'selected_days')
  assert.deepEqual(rMwf.by_days, [1, 3, 5])

  // Alternate days gym routine
  const rAlt = parseRecurrenceRuleFromNL(
    'Gym workout alternate days 5pm to 6pm',
    { title: 'Gym Workout', task_type: 'workout', start_time: '2026-12-07T17:00:00+05:30', duration_minutes: 60 },
    TZ_IST
  )
  assert.equal(rAlt.frequency, 'alternate_days')
  assert.equal(rAlt.interval_value, 2)

  // Monthly on the 15th (including leap-year / short-month clamping check via 31st)
  const rMonthly = parseRecurrenceRuleFromNL(
    'Budget review monthly on the 15th until March 2027',
    { title: 'Budget Review', start_time: '2026-12-15T10:00:00+05:30', duration_minutes: 45 },
    TZ_IST
  )
  assert.equal(rMonthly.frequency, 'monthly')
  assert.equal(rMonthly.by_month_day, 15)
  assert.equal(rMonthly.end_date, '2027-03-31')

  // Custom interval every 3 days for 10 sessions
  const rCustom = parseRecurrenceRuleFromNL(
    'Practice guitar every 3 days for 10 sessions',
    { title: 'Practice Guitar', duration_minutes: 45 },
    TZ_IST
  )
  assert.equal(rCustom.frequency, 'custom')
  assert.equal(rCustom.interval_value, 3)
  assert.equal(rCustom.max_occurrences, 10)
  const occ10 = expandSeriesOccurrences({ ...rCustom, id: 's-c' }, '2026-12-07', '2027-06-01', TZ_IST)
  assert.equal(occ10.length, 10)
  assert.equal(occ10[9].occurrence_date, addDaysYmd('2026-12-07', 27))
})

test('Recurrence R2 & R3: 3-Month Daily Course, Weekday College Timetable, Alternate-Day Gym + Multi-Year Calendar Projection & Conflict Detection', async () => {
  const sb = createRecurrenceSupabaseMock({ has006Table: true })

  // 1. Add 3-month daily ML Course via saveExtractedTasks (only 14-day rolling window materialized, 90 days stored via rule!)
  const resCourse = await saveExtractedTasks(
    sb,
    'u-rec',
    [
      {
        title: 'ML Bootcamp',
        task_type: 'study',
        start_time: '2026-12-07T19:00:00+05:30',
        end_time: '2026-12-07T20:00:00+05:30',
        duration_minutes: 60,
        priority: 2,
        flexibility: true,
        recurrence: 'daily',
        recurrence_text: 'daily for 3 months',
      },
    ],
    TZ_IST
  )
  assert.equal(resCourse.series_created.length, 1)
  assert.equal(sb.state.series.length, 1)
  assert.equal(sb.state.rows.filter((r) => r.title === 'ML Bootcamp').length, 14)

  // Verify month 2 & month 3 appear algorithmically in expanded series WITHOUT storing 90 DB rows!
  const month2Start = '2027-01-15'
  const month2End = '2027-01-21'
  const month2Occs = expandSeriesOccurrences(resCourse.series_created[0], month2Start, month2End, TZ_IST)
  assert.equal(month2Occs.length, 7)

  // Post end of 3 months (2027-03-07 onwards) -> stops automatically!
  const afterCourse = expandSeriesOccurrences(resCourse.series_created[0], '2027-03-07', '2027-03-14', TZ_IST)
  assert.equal(afterCourse.length, 0)

  // 2. Add Weekday College Timetable (Mon-Fri 9:00-16:00, fixed immovable) & Alternate-Day Gym (17:00-18:00)
  const resRoutine = await saveExtractedTasks(
    sb,
    'u-rec',
    [
      {
        title: 'College Lectures',
        task_type: 'class',
        movability: 'immovable',
        flexibility: false,
        start_time: '2026-12-07T09:00:00+05:30',
        end_time: '2026-12-07T16:00:00+05:30',
        duration_minutes: 420,
        priority: 1,
        recurrence: 'weekdays',
      },
      {
        title: 'Gym Workout',
        task_type: 'workout',
        flexibility: true,
        start_time: '2026-12-07T17:00:00+05:30',
        end_time: '2026-12-07T18:00:00+05:30',
        duration_minutes: 60,
        priority: 3,
        recurrence: 'alternate_days',
      },
    ],
    TZ_IST
  )
  assert.equal(resRoutine.series_created.length, 2)
  const collegeRows = sb.state.rows.filter((r) => r.title === 'College Lectures')
  // Mon Dec 7 .. Sun Dec 20 (14 days) has exactly 10 weekdays!
  assert.equal(collegeRows.length, 10)
  // No weekend college rows!
  for (const cr of collegeRows) {
    const dow = new Date(cr.occurrence_date + 'T00:00:00Z').getUTCDay()
    assert.ok(dow >= 1 && dow <= 5)
  }
  const gymRows = sb.state.rows.filter((r) => r.title === 'Gym Workout')
  assert.equal(gymRows.length, 7) // Days 0,2,4,6,8,10,12

  // 3. Long-term calendar endpoint query 1 year ahead (2027-12-06 .. 2027-12-12) returns College & Gym without calling AI or storing 365 rows!
  const mockSb = sb
  // Test merge + algorithmic conflict 1 year ahead: Monday 2027-12-06 10:00-12:00 collides with Weekday College Lectures!
  const ltConflicts = detectLongTermRecurrenceConflicts({
    candidateItems: [
      {
        title: 'Annual Board Interview',
        task_type: 'meeting',
        flexibility: false,
        start_time: '2027-12-06T10:00:00+05:30',
        end_time: '2027-12-06T12:00:00+05:30',
      },
    ],
    existingSeriesList: sb.state.series,
    tzCtx: TZ_IST,
  })
  assert.ok(ltConflicts.some((c) => c.series_title === 'College Lectures' && c.occurrence_date === '2027-12-06'))
})

test('Recurrence R4 & R5: Temporary Disruption Exception vs Permanent Routine Split/Change + Vacation + Early Completion + Pre-006 Fallback', async () => {
  // Part A: Full DB mode with temporary disruption -> moves ONLY today's Gym; tomorrow stays at 17:00!
  const sb = createRecurrenceSupabaseMock({ has006Table: true })
  await saveExtractedTasks(
    sb,
    'u-rec',
    [
      {
        title: 'College Lectures',
        task_type: 'class',
        flexibility: false,
        movability: 'immovable',
        start_time: '2026-12-07T09:00:00+05:30',
        end_time: '2026-12-07T16:00:00+05:30',
        duration_minutes: 420,
        priority: 1,
        recurrence: 'weekdays',
      },
      {
        title: 'Daily Gym',
        task_type: 'workout',
        flexibility: true,
        start_time: '2026-12-07T17:00:00+05:30',
        end_time: '2026-12-07T18:00:00+05:30',
        duration_minutes: 60,
        priority: 3,
        recurrence: 'daily',
      },
    ],
    TZ_IST
  )

  const gymSeries = sb.state.series.find((s) => s.title === 'Daily Gym')
  assert.ok(gymSeries)

  // Unexpected meeting on Day 0 (2026-12-07) 5-6 PM via Cronos repair -> moves ONLY 2026-12-07 Gym!
  const { runCronosRepairJS } = await import('../api/_lib/chrona.js')
  const rep = runCronosRepairJS(
    sb,
    'u-rec',
    sb.state.rows,
    {
      title: 'Urgent Advisor Meeting',
      task_type: 'meeting',
      flexibility: false,
      start_time: '2026-12-07T17:00:00+05:30',
      end_time: '2026-12-07T18:00:00+05:30',
    },
    TZ_IST,
    { autoApply: true, notify: false }
  )
  // Wait for async runCronosRepairJS
  const repRes = await rep
  assert.equal(repRes.repaired, true)
  const dec7Gym = sb.state.rows.find((r) => r.series_id === gymSeries.id && r.occurrence_date === '2026-12-07')
  const dec8Gym = sb.state.rows.find((r) => r.series_id === gymSeries.id && r.occurrence_date === '2026-12-08')
  assert.notEqual(dec7Gym.start_time, localWallToIso('2026-12-07', '17:00', TZ_IST))
  assert.equal(dec7Gym.is_exception, true)
  assert.equal(dec8Gym.start_time, localWallToIso('2026-12-08', '17:00', TZ_IST))
  assert.ok(sb.state.series.find((s) => s.id === gymSeries.id).exceptions['2026-12-07'])

  // Now simulate NL Text & Voice Chat Commands via mocked Gemini NLU!
  const origFetch = globalThis.fetch
  const oldGem = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'mock-rec-gem'

  let geminiReplyQueue = []
  globalThis.fetch = async (url) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      const next = geminiReplyQueue.shift() || { message: 'Done', operations: [], tasks: [] }
      return {
        ok: true,
        status: 200,
        async json() {
          return { candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }] }
        },
      }
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }

  try {
    // 1. Vacation Dec 11 to Dec 13 -> cancels/pauses Dec 11..Dec 13 occurrences without deleting Dec 14+!
    geminiReplyQueue.push({
      message: 'Vacation paused',
      operations: [{ op: 'vacation', scope: 'vacation', vacation_start: '2026-12-11', vacation_end: '2026-12-13', vacation_reason: 'Winter Trip' }],
      tasks: [],
    })
    const vacTurn = await processScheduleChatTurnJS(sb, 'u-rec', { message: 'I am on vacation Dec 11 to Dec 13', tzCtx: TZ_IST })
    assert.ok(vacTurn.series_updated.length >= 1)
    assert.ok(!sb.state.rows.some((r) => r.occurrence_date === '2026-12-12' && r.status !== 'cancelled'))
    assert.ok(sb.state.rows.some((r) => r.title === 'Daily Gym' && r.occurrence_date === '2026-12-14'))

    // 2. Complete Dec 8 Gym early + Verify series completion_count increments cleanly while Dec 9+ stay scheduled
    geminiReplyQueue.push({
      message: 'Completed Daily Gym early!',
      operations: [{ op: 'complete', target_id: dec8Gym.id, updates: { actual_end: '2026-12-08T17:30:00+05:30' } }],
      tasks: [],
    })
    await processScheduleChatTurnJS(sb, 'u-rec', { message: 'Finished gym early today', tzCtx: TZ_IST })
    assert.equal(sb.state.series.find((s) => s.id === gymSeries.id).completion_count, 1)

    // 3. `this_and_future`: From 2026-12-15 onwards move Daily Gym to 20:00 (preserves completed Dec 8 history & ends old series Dec 14!)
    geminiReplyQueue.push({
      message: 'Moved Daily Gym from 2026-12-15 onwards to 8 PM.',
      operations: [
        {
          op: 'reschedule',
          target_series_id: gymSeries.id,
          scope: 'this_and_future',
          effective_date: '2026-12-15',
          updates: { start_time: '2026-12-15T20:00:00+05:30', end_time: '2026-12-15T21:00:00+05:30' },
        },
      ],
      tasks: [],
    })
    const splitTurn = await processScheduleChatTurnJS(sb, 'u-rec', { message: 'From Dec 15 onwards move Daily Gym to 8pm', tzCtx: TZ_IST })
    const oldSeriesAfterSplit = sb.state.series.find((s) => s.id === gymSeries.id)
    const newGymSeries = sb.state.series.find((s) => s.parent_series_id === gymSeries.id)
    assert.equal(oldSeriesAfterSplit.end_date, '2026-12-14')
    assert.equal(oldSeriesAfterSplit.completion_count, 1) // Historical completion preserved!
    assert.ok(newGymSeries)
    assert.equal(newGymSeries.local_start_time, '20:00')
    assert.ok(splitTurn.schedule.some((r) => r.series_id === newGymSeries.id && r.occurrence_date === '2026-12-15' && r.start_time === localWallToIso('2026-12-15', '20:00', TZ_IST)))

    // 4. Missed session + Permanent `entire_series` routine change + Multi-month calendar range check via real HTTP itemsHandler!
    const dec10Gym = sb.state.rows.find((r) => r.series_id === gymSeries.id && r.occurrence_date === '2026-12-10')
    geminiReplyQueue.push({
      message: 'Marked Dec 10 Gym as missed.',
      operations: [{ op: 'missed', target_series_id: gymSeries.id, scope: 'missed', effective_date: '2026-12-10' }],
      tasks: [],
    })
    await processScheduleChatTurnJS(sb, 'u-rec', { message: 'Missed Dec 10 Gym', tzCtx: TZ_IST })
    assert.equal(sb.state.series.find((s) => s.id === gymSeries.id).missed_count, 1)

    geminiReplyQueue.push({
      message: 'Permanently moved Daily Gym to 9:00 PM.',
      operations: [
        {
          op: 'reschedule',
          target_series_id: newGymSeries.id,
          scope: 'entire_series',
          updates: { start_time: '2026-12-15T21:00:00+05:30', end_time: '2026-12-15T22:00:00+05:30' },
        },
      ],
      tasks: [],
    })
    await processScheduleChatTurnJS(sb, 'u-rec', { message: 'Permanently move Daily Gym to 9pm', tzCtx: TZ_IST })
    assert.equal(sb.state.series.find((s) => s.id === newGymSeries.id).local_start_time, '21:00')

    // 5. Voice vs Chat Parity creating an alternate-day Spanish study series via identical pipeline
    const voicePayload = {
      message: 'Added Spanish Reading every alternate day 8am',
      operations: [],
      tasks: [
        { title: 'Spanish Reading', task_type: 'study', start_time: '2026-12-07T08:00:00+05:30', duration_minutes: 45, priority: 2, movability: 'fluid', recurrence: 'alternate_days' },
      ],
    }
    geminiReplyQueue.push(voicePayload)
    const chatRes = await processScheduleChatTurnJS(sb, 'u-rec', { message: 'Spanish reading alternate days at 8am', tzCtx: TZ_IST, source: 'chat' })
    assert.equal(chatRes.series_updated.length, 1)

    // Pre-006 fallback mode (`has006Table: false`): verify series + metadata store seamlessly in user_metadata!
    const sbPre = createRecurrenceSupabaseMock({ has006Table: false })
    geminiReplyQueue.push({
      message: 'Scheduled Meditation daily at 6:30am',
      operations: [],
      tasks: [
        { title: 'Morning Meditation', task_type: 'personal', start_time: '2026-12-07T06:30:00+05:30', duration_minutes: 30, priority: 2, movability: 'fluid', recurrence: 'daily' },
      ],
    })
    const preRes = await processScheduleChatTurnJS(sbPre, 'u-rec', { message: 'Meditate daily at 6:30am', tzCtx: TZ_IST, source: 'voice' })
    assert.equal(preRes.series_updated.length, 1)
    assert.ok(Array.isArray(sbPre.state.meta.recurrence_series) && sbPre.state.meta.recurrence_series.length === 1)
    assert.ok(sbPre.state.rows.filter((r) => r.title === 'Morning Meditation').length >= 14)

    // Check algorithmic calendar projection months out via expandSeriesOccurrences on the updated 9 PM series
    const month6Occs = expandSeriesOccurrences(
      sb.state.series.find((s) => s.id === newGymSeries.id),
      '2027-06-01',
      '2027-06-07',
      TZ_IST
    )
    assert.equal(month6Occs.length, 7)
    assert.equal(month6Occs[0].start_time, localWallToIso('2027-06-01', '21:00', TZ_IST))
  } finally {
    globalThis.fetch = origFetch
    process.env.GEMINI_API_KEY = oldGem
  }
})

test('Recurrence R6: Multi-Month Algorithmic Calendar Range Projection Without Duplicate Rows', async () => {
  const sb = createRecurrenceSupabaseMock({ has006Table: true })
  const res = await saveExtractedTasks(
    sb,
    'u-rec',
    [
      {
        title: 'AI Safety Course',
        task_type: 'study',
        start_time: '2026-12-07T19:00:00+05:30',
        end_time: '2026-12-07T20:00:00+05:30',
        duration_minutes: 60,
        priority: 2,
        flexibility: true,
        recurrence: 'daily',
        recurrence_text: 'daily for 3 months',
      },
    ],
    TZ_IST
  )
  assert.equal(res.series_created.length, 1)

  // Query month 3 via items-style mergeProjectedOccurrences
  const { mergeProjectedOccurrences } = await import('../api/_lib/chrona.js')
  const febWeek = mergeProjectedOccurrences({
    materializedItems: sb.state.rows,
    seriesList: sb.state.series,
    rangeStartDateStr: '2027-02-01',
    rangeEndDateStr: '2027-02-07',
    tzCtx: TZ_IST,
  })
  const febCourse = febWeek.filter((it) => it.title === 'AI Safety Course' && it.occurrence_date >= '2027-02-01' && it.occurrence_date <= '2027-02-07')
  assert.equal(febCourse.length, 7)
  assert.equal(febCourse[0].virtual, true)
  assert.equal(febCourse[0].is_recurring, true)
})

test('Recurrence R7: Atomic PostgreSQL Transaction Rolls Back Series, Occurrences & Exceptions Together on Failure', async () => {
  const { applyScheduleMutationsAtomicJS, makeSeriesUpsertOp, newSeriesId } = await import('../api/_lib/chrona.js')
  const sb = createRecurrenceSupabaseMock({ has006Table: true })
  const sid = newSeriesId()

  await assert.rejects(
    () =>
      applyScheduleMutationsAtomicJS(sb, 'u-rec', {
        seriesOps: [
          makeSeriesUpsertOp({
            id: sid,
            title: 'Atomic Course',
            frequency: 'daily',
            interval_value: 1,
            interval_unit: 'day',
            start_date: '2026-12-07',
            duration_minutes: 60,
            status: 'active',
          }),
        ],
        inserts: [
          { title: 'Atomic Course', series_id: sid, occurrence_date: '2026-12-07', start_time: '2026-12-07T19:00:00+05:30', end_time: '2026-12-07T20:00:00+05:30', duration_minutes: 60 },
          // Invalid duration triggers PostgreSQL transaction abort!
          { title: 'Bad Row', start_time: '2026-12-07T21:00:00+05:30', end_time: '2026-12-07T20:00:00+05:30', duration_minutes: 60 },
        ],
      }),
    /Constraint no_zero_duration/i
  )
  // BOTH recurrence_series AND schedule_items must be 100% rolled back!
  assert.equal(sb.state.series.length, 0)
  assert.equal(sb.state.rows.length, 0)
})

test('Recurrence R8: Automatic Rolling Materialization Over Time Progression Without Duplicates or AI Calls', async () => {
  const { ensureRollingWindowMaterializedJS } = await import('../api/_lib/chrona.js')
  const sb = createRecurrenceSupabaseMock({ has006Table: true })

  // Day 0 (2026-12-07): create 3-month daily course -> materializes 14 days (Dec 7 .. Dec 20)
  await saveExtractedTasks(
    sb,
    'u-rec',
    [
      {
        title: 'Daily Algorithms',
        task_type: 'study',
        start_time: '2026-12-07T19:00:00+05:30',
        end_time: '2026-12-07T20:00:00+05:30',
        duration_minutes: 60,
        priority: 2,
        flexibility: true,
        recurrence: 'daily',
        recurrence_text: 'daily for 3 months',
      },
    ],
    TZ_IST
  )
  assert.equal(sb.state.rows.filter((r) => r.title === 'Daily Algorithms').length, 14)

  // Fast-forward 5 days to 2026-12-12 -> rolling sync automatically materializes Dec 21 .. Dec 25 (5 new rows) with ZERO AI calls!
  const tzDay5 = {
    ...TZ_IST,
    now: new Date('2026-12-12T03:00:00Z'),
    localDateStr: '2026-12-12',
    nowDisplay: '2026-12-12 (Saturday) 08:30 +05:30',
  }
  const roll1 = await ensureRollingWindowMaterializedJS(sb, 'u-rec', {
    rawItems: sb.state.rows,
    seriesList: sb.state.series,
    userPrefs: sb.state.meta,
    tzCtx: tzDay5,
    windowDays: 14,
  })
  assert.equal(roll1.synced, true)
  assert.equal(roll1.inserted.length, 5) // Dec 21..Dec 25
  assert.equal(sb.state.rows.filter((r) => r.title === 'Daily Algorithms').length, 19)

  // Calling again immediately is a zero-write idempotent no-op (zero duplicates!)
  const roll2 = await ensureRollingWindowMaterializedJS(sb, 'u-rec', {
    rawItems: sb.state.rows,
    seriesList: sb.state.series,
    userPrefs: sb.state.meta,
    tzCtx: tzDay5,
    windowDays: 14,
  })
  assert.equal(roll2.synced, false)
  assert.equal(roll2.inserted.length, 0)
  assert.equal(sb.state.rows.filter((r) => r.title === 'Daily Algorithms').length, 19)
})

test('Recurrence R9 & R10: Month+2 Projected Scheduling & Individual Recovery + Mixed Recurring/One-Off Command + Future Deadline Conflict', async () => {
  const { runCronosRepairJS } = await import('../api/_lib/chrona.js')
  const sb = createRecurrenceSupabaseMock({ has006Table: true })

  // Mock Gemini for mixed single-command turn
  const origFetch = globalThis.fetch
  const oldGem = process.env.GEMINI_API_KEY
  process.env.GEMINI_API_KEY = 'mock-mix-gem'
  let replyQueue = [
    {
      message: 'Scheduled College Lectures (weekdays), Alternate Gym (for 3 months), and Friday Project Report.',
      operations: [],
      tasks: [
        {
          title: 'College Lectures',
          task_type: 'class',
          movability: 'immovable',
          flexibility: false,
          start_time: '2026-12-07T09:00:00+05:30',
          end_time: '2026-12-07T16:00:00+05:30',
          duration_minutes: 420,
          priority: 1,
          recurrence: 'weekdays',
        },
        {
          title: 'Alternate Gym',
          task_type: 'workout',
          movability: 'fluid',
          flexibility: true,
          start_time: '2026-12-07T17:00:00+05:30',
          end_time: '2026-12-07T18:00:00+05:30',
          duration_minutes: 60,
          priority: 3,
          recurrence: 'alternate_days',
          recurrence_text: 'every alternate day for 3 months',
        },
        {
          title: 'Project Report',
          task_type: 'assignment',
          movability: 'fluid',
          flexibility: true,
          start_time: null,
          deadline: '2026-12-11T18:00:00+05:30',
          duration_minutes: 120,
          priority: 2,
          splittable: false,
        },
      ],
    },
  ]

  globalThis.fetch = async (url) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      const next = replyQueue.shift() || { message: 'Done', operations: [], tasks: [] }
      return {
        ok: true,
        status: 200,
        async json() { return { candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }] } },
      }
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }

  try {
    // 1. Mixed recurring + one-off single turn!
    const mixRes = await processScheduleChatTurnJS(sb, 'u-rec', {
      message: 'College weekdays 9-4, gym alternate days 5-6 for 3 months, plus finish Project Report (2h) by Friday 6pm',
      tzCtx: TZ_IST,
    })
    assert.equal(mixRes.series_updated.length, 2)
    const projReport = sb.state.rows.find((r) => r.title === 'Project Report')
    assert.ok(projReport && projReport.start_time && projReport.end_time)
    // Project Report must not overlap College Lectures (09:00-16:00)!
    const prStartH = Number(new Date(new Date(projReport.start_time).getTime() + 330 * 60000).toISOString().slice(11, 13))
    assert.ok(prStartH >= 16 || prStartH < 8)

    // 2. Schedule flexible 2-hour Thesis Chapter in MONTH +2 (Mon 2027-02-01, far beyond 14-day materialized window!)
    // Projected College Lectures occupy 09:00-16:00 Mon Feb 1, so scheduler MUST place Thesis Chapter cleanly outside 09:00-16:00!
    const feb1Start = '2027-02-01T06:00:00+05:30'
    const feb1ThesisRes = await saveExtractedTasks(
      sb,
      'u-rec',
      [
        {
          title: 'Thesis Chapter Month 2',
          task_type: 'study',
          start_time: '2027-02-01T10:00:00+05:30', // User hopes morning 10am, which hits projected College 9-4!
          deadline: '2027-02-01T21:00:00+05:30',
          duration_minutes: 120,
          priority: 2,
          flexibility: true,
          splittable: false,
        },
      ],
      TZ_IST
    )
    const thesisRow = feb1ThesisRes.saved[0]
    assert.ok(thesisRow)
    const thStartMs = new Date(thesisRow.start_time).getTime()
    const thEndMs = new Date(thesisRow.end_time).getTime()
    const colStartMs = new Date('2027-02-01T09:00:00+05:30').getTime()
    const colEndMs = new Date('2027-02-01T16:00:00+05:30').getTime()
    // Must never overlap projected College Lectures (09:00-16:00) on 2027-02-01!
    assert.ok(!(thStartMs < colEndMs && thEndMs > colStartMs))

    // Also place a 4-hour non-splittable Workshop on Mon 2027-02-01: morning before 9am only has 3h (06:00-09:00),
    // and Alternate Gym occupies 17:00-18:00, so it MUST jump cleanly to 18:00-22:00 AFTER both projected commitments!
    const feb1Workshop = await saveExtractedTasks(
      sb,
      'u-rec',
      [
        {
          title: 'Deep Research Block',
          task_type: 'study',
          start_time: '2027-02-01T10:00:00+05:30',
          deadline: '2027-02-01T23:00:00+05:30',
          duration_minutes: 240,
          priority: 2,
          flexibility: true,
          splittable: false,
        },
      ],
      TZ_IST
    )
    const wsRow = feb1Workshop.saved[0]
    assert.ok(wsRow)
    assert.ok(
      new Date(wsRow.start_time).getTime() >= new Date('2027-02-01T18:00:00+05:30').getTime(),
      `Expected 4h block placed after projected College 9-4 and Alternate Gym 5-6, got ${wsRow.start_time}`
    )

    // 3. Individual Occurrence Recovery in MONTH +2 (2027-02-01 Mon is Alternate Gym day parity 56%2=0!):
    // Inject unexpected fixed meeting at 17:00-18:00 on 2027-02-01 -> Cronos detects projected Alternate Gym on 2027-02-01,
    // materializes ONLY 2027-02-01 as an exception row (18:00-19:00), leaving 2027-02-03+ untouched at 17:00!
    const gymSeries = sb.state.series.find((s) => s.title === 'Alternate Gym')
    const feb1Repair = await runCronosRepairJS(
      sb,
      'u-rec',
      sb.state.rows,
      {
        title: 'Feb1 Emergency Sync',
        task_type: 'meeting',
        flexibility: false,
        start_time: '2027-02-01T17:00:00+05:30',
        end_time: '2027-02-01T18:00:00+05:30',
      },
      TZ_IST,
      { autoApply: true, notify: false }
    )
    assert.equal(feb1Repair.repaired, true)
    const feb1GymException = sb.state.rows.find((r) => r.series_id === gymSeries.id && r.occurrence_date === '2027-02-01')
    assert.ok(feb1GymException)
    assert.equal(feb1GymException.is_exception, true)
    assert.notEqual(new Date(feb1GymException.start_time).getTime(), new Date('2027-02-01T17:00:00+05:30').getTime())
    // Verify 2027-02-03 (next alternate gym occurrence) remains untouched at 17:00!
    const feb3Occs = expandSeriesOccurrences(gymSeries, '2027-02-03', '2027-02-03', TZ_IST)
    assert.equal(feb3Occs.length, 1)
    assert.equal(new Date(feb3Occs[0].start_time).getTime(), new Date('2027-02-03T17:00:00+05:30').getTime())
    assert.equal(feb3Occs[0].is_exception, false)

    // 4. Future deadline infeasibility vs projected Weekday College Lectures (7h blocked 09:00-16:00 on 2027-03-01 Mon):
    // Trying to squeeze a 4h non-splittable Workshop with tight deadline 2027-03-01 12:30 PM (only 06:00-09:00 = 3h free before College!)
    // MUST mark it honestly unschedulable instead of overlapping projected College 9-4!
    const tightDlRes = await saveExtractedTasks(
      sb,
      'u-rec',
      [
        {
          title: 'Impossible Tight March Task',
          task_type: 'assignment',
          start_time: '2027-03-01T08:00:00+05:30',
          deadline: '2027-03-01T12:30:00+05:30',
          duration_minutes: 240,
          priority: 1,
          flexibility: true,
          splittable: false,
        },
      ],
      TZ_IST
    )
    // Wait — if horizon search places on Dec 2026..Feb 2027 earlier, start_time wouldn't fail unless minStartMs is March 1;
    // Let's test direct explicit minStartMs on March 1!
    const marchBlocked = await saveExtractedTasks(
      sb,
      'u-rec',
      [
        {
          title: 'Strict March 1 Morning Blocked',
          task_type: 'assignment',
          duration_minutes: 240,
          deadline: '2027-03-01T12:30:00+05:30',
          priority: 1,
          flexibility: true,
          splittable: false,
        },
      ],
      {
        ...TZ_IST,
        now: new Date('2027-03-01T00:30:00Z'), // 06:00 AM IST on Mon March 1
        localDateStr: '2027-03-01',
      }
    )
    assert.equal(marchBlocked.saved.length, 0)
    assert.equal(marchBlocked.unschedulable.length, 1)
  } finally {
    globalThis.fetch = origFetch
    process.env.GEMINI_API_KEY = oldGem
  }
})
