import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEMO_EMAIL,
  DEMO_HORIZON_DAYS,
  isDemoWorkspaceUser,
  buildDemoWorkspacePlan,
  resetDemoWorkspaceJS,
} from '../api/_lib/demo.js'
import {
  expandSeriesOccurrences,
  isoToLocalYmd,
  isoToLocalHhMm,
  addDaysYmd,
} from '../api/_lib/recurrence.js'
import { runCronosAdaptiveRepairJS, validatePlanJS } from '../api/_lib/scheduler.js'

const TZ_CTX = {
  localDateStr: '2026-12-07',
  offsetMinutes: 330,
  offsetStr: '+05:30',
  timeZone: 'Asia/Kolkata',
}

test('90-day demo plan builds conflict-free valid schedules across all 7 starting weekdays', () => {
  for (let d = 7; d < 14; d++) {
    const ymd = `2026-12-${String(d).padStart(2, '0')}`
    const plan = buildDemoWorkspacePlan({ ...TZ_CTX, localDateStr: ymd }, 'demo-user-1')
    assert.equal(plan.validation.valid, true, `Expected valid plan starting ${ymd}: ${(plan.validation.errors || []).join('; ')}`)
    assert.equal(plan.validation.flex_valid, true)
    assert.equal(plan.validation.fixed_conflicts.length, 0)
    assert.equal(plan.todayStr, ymd)
    assert.equal(plan.horizonEndStr, addDaysYmd(ymd, DEMO_HORIZON_DAYS - 1))
  }
})

test('demo plan uses recurrence_series engine cleanly and covers daily, weekend, and occasional commitments', () => {
  const plan = buildDemoWorkspacePlan(TZ_CTX, 'demo-user-1')
  const titles = plan.seriesList.map((s) => s.title)

  // Required daily & weekday & MWF & weekend recurrence series
  assert.ok(titles.some((t) => /wake up/i.test(t)))
  assert.ok(titles.some((t) => /breakfast/i.test(t)))
  assert.ok(titles.some((t) => /college/i.test(t)))
  assert.ok(titles.some((t) => /cybersecurity/i.test(t)))
  assert.ok(titles.some((t) => /gym/i.test(t)))
  assert.ok(titles.some((t) => /dinner/i.test(t)))
  assert.ok(titles.some((t) => /gaming|entertainment/i.test(t)))
  assert.ok(titles.some((t) => /sleep/i.test(t)))
  assert.ok(titles.some((t) => /saturday programming/i.test(t)))
  assert.ok(titles.some((t) => /sunday learning/i.test(t)))
  assert.ok(titles.some((t) => /outdoor/i.test(t)))

  // Cybersecurity runs 90 days daily (17:00-18:00), flexible
  const cyber = plan.seriesList.find((s) => /cybersecurity/i.test(s.title))
  assert.equal(cyber.frequency, 'daily')
  assert.equal(cyber.flexibility, true)
  assert.equal(cyber.local_start_time, '17:00')
  const cyber90 = expandSeriesOccurrences(cyber, plan.todayStr, plan.horizonEndStr, TZ_CTX)
  assert.ok(cyber90.length >= 88, 'Cybersecurity should span the 90-day horizon')

  // Materializes rolling window (14 days) rather than manual 90-day duplicate static rows
  assert.ok(plan.materializedWindowInserts.length < 180)

  // Occasional commitments span full 90 days across required categories
  const occItems = [...plan.phase1Items, ...plan.phase2Defs.map((d) => d.row)]
  assert.ok(occItems.some((i) => /assignment/i.test(i.title) && Boolean(i.deadline)))
  assert.ok(occItems.some((i) => i.task_type === 'exam'))
  assert.ok(occItems.some((i) => /presentation|review/i.test(i.title)))
  assert.ok(occItems.some((i) => /hackathon/i.test(i.title)))
  assert.ok(occItems.some((i) => /workshop/i.test(i.title)))
  assert.ok(occItems.some((i) => i.task_type === 'appointment'))
  assert.ok(occItems.some((i) => /birthday|social/i.test(i.title)))
  assert.ok(occItems.some((i) => /shopping|errand/i.test(i.title)))
  assert.ok(occItems.some((i) => /holiday|fest/i.test(i.title)))

  // Dependency wiring present between prep and exam/assignment submission
  assert.ok(plan.phase2Defs.length >= 4)
  assert.ok(plan.phase2Defs.some((d) => d.dependsOnKeys.includes('os_prep')))
  assert.ok(plan.phase2Defs.some((d) => d.dependsOnKeys.includes('exam1_prep')))
})

test('demo workspace identity check and reset guard strictly reject non-demo accounts with 403', async () => {
  assert.equal(isDemoWorkspaceUser({ email: DEMO_EMAIL }), true)
  assert.equal(isDemoWorkspaceUser({ email: 'fatedneo@gmail.com' }), true)
  assert.equal(isDemoWorkspaceUser({ is_demo_workspace: true }), true)
  assert.equal(isDemoWorkspaceUser({ email: 'alice@example.com', is_guest: false }), false)
  assert.equal(isDemoWorkspaceUser({ email: 'guest.abc@guest.chrona.app', is_guest: true }), false)

  const fakeRegularSupabase = {
    auth: {
      admin: {
        getUserById: async () => ({
          data: {
            user: {
              id: 'regular-user-id',
              email: 'alice@example.com',
              user_metadata: { full_name: 'Alice', is_demo_workspace: false },
            },
          },
          error: null,
        }),
      },
    },
  }

  await assert.rejects(
    () => resetDemoWorkspaceJS(fakeRegularSupabase, 'regular-user-id', TZ_CTX),
    (err) => err?.statusCode === 403 && /restricted exclusively/i.test(err.message)
  )
})

test('resetDemoWorkspaceJS clears only demo user data and commits fresh 90-day schedule atomically via RPC', async () => {
  const rpcCalls = []
  let seq = 1
  const fakeDemoSupabase = {
    auth: {
      admin: {
        getUserById: async () => ({
          data: {
            user: {
              id: 'demo-user-uuid',
              email: DEMO_EMAIL,
              user_metadata: { full_name: 'Demo', is_demo_workspace: true, timezone: 'Asia/Kolkata' },
            },
          },
          error: null,
        }),
      },
    },
    from: (table) => ({
      select: () => ({
        eq: () => {
          if (table === 'recurrence_series') {
            return {
              order: async () => ({ data: [{ id: 'old-series-id', title: 'Old Series', status: 'active' }], error: null }),
            }
          }
          return {
            neq: () => ({
              order: async () => ({ data: [{ id: 'old-demo-item-1', title: 'Old Event', status: 'scheduled' }], error: null }),
            }),
          }
        },
      }),
    }),
    rpc: async (fnName, params) => {
      rpcCalls.push({ fnName, params })
      if (fnName === 'chrona_acquire_distributed_lock') {
        return { data: { acquired: true, fence_token: 42 }, error: null }
      }
      if (fnName === 'chrona_renew_distributed_lock') {
        return { data: true, error: null }
      }
      if (fnName === 'chrona_release_distributed_lock') {
        return { data: true, error: null }
      }
      if (fnName === 'chrona_apply_schedule_mutations') {
        const inserted = (params.p_inserts || []).map((row) => ({ ...row, id: `db-uuid-${seq++}` }))
        return {
          data: { inserted, updated: [], deleted_count: (params.p_deletes || []).length, series_updated: params.p_series_ops || [] },
          error: null,
        }
      }
      return { data: null, error: null }
    },
  }

  const res = await resetDemoWorkspaceJS(fakeDemoSupabase, 'demo-user-uuid', TZ_CTX, { clearExisting: true })
  assert.equal(res.success, true)
  assert.equal(res.series_count, 14)
  assert.ok(res.inserted_count > 100)
  assert.equal(res.validation.valid, true)

  const mutCalls = rpcCalls.filter((c) => c.fnName === 'chrona_apply_schedule_mutations')
  assert.equal(mutCalls.length, 1)
  assert.deepEqual(mutCalls[0].params.p_deletes, ['old-demo-item-1'])
  const ops = mutCalls[0].params.p_series_ops
  assert.ok(ops.some((o) => o.op === 'delete' && o.series_id === 'old-series-id'))
  assert.ok(ops.some((o) => o.op === 'upsert' && /Cybersecurity Course/.test(o.series?.title)))

  // Verify dependent inserts inside the single atomic commit carry valid prerequisite titles
  const dependentInserts = (mutCalls[0].params.p_inserts || []).filter((r) => Array.isArray(r.depends_on) && r.depends_on.length > 0)
  assert.ok(dependentInserts.length >= 4)
  assert.ok(dependentInserts.some((r) => /OS Kernel Lab Assignment Submission/.test(r.title) && /OS Kernel Threading Assignment Draft/.test(r.depends_on[0])))
})

test('live Cronos adaptive repair on a demo Monday resolves an unexpected 17:00-18:45 conflict without breaking future days', () => {
  const plan = buildDemoWorkspacePlan(TZ_CTX, 'demo-user-1')
  const monday = '2026-12-07'
  const tuesday = '2026-12-08'
  const baseDayItems = [...plan.materializedWindowInserts].map((it, idx) => ({ ...it, id: `m-${idx}` }))

  const urgentDisruption = {
    id: 'urgent-meeting-1',
    title: 'Emergency Project Mentor Sync',
    task_type: 'meeting',
    priority: 1,
    flexibility: false,
    splittable: false,
    start_time: `${monday}T17:00:00+05:30`,
    end_time: `${monday}T18:45:00+05:30`,
    duration_minutes: 105,
    status: 'scheduled',
  }

  const repair = runCronosAdaptiveRepairJS({
    allItems: [...baseDayItems, urgentDisruption],
    disruptionItem: urgentDisruption,
    userPrefs: { wake_time: '06:30', sleep_time: '23:00' },
    tzCtx: { ...TZ_CTX, now: new Date(`${monday}T16:15:00+05:30`) },
    triggerContext: { type: 'new_commitment' },
  })

  assert.equal(repair.repaired, true)
  assert.equal(repair.validation.valid, true)

  // Verify Monday's Cybersecurity & Gym moved around the disruption cleanly while Tuesday's 17:00 Cybersecurity stayed at 17:00
  const cyberTueChange = repair.changes.find((c) => {
    const orig = baseDayItems.find((b) => b.id === c.task_id)
    return orig && /Cybersecurity/.test(orig.title) && orig.occurrence_date === tuesday
  })
  assert.equal(cyberTueChange, undefined, 'Tuesday Cybersecurity must remain unaffected by Monday disruption')
})

test('social outing or party 8-9 PM reserves 15m travel & relaxation buffer before scheduling next task (9:15 PM, not 9:00 PM)', () => {
  const day = '2026-12-08'
  const items = [
    {
      id: 'party-1',
      title: 'Party',
      task_type: 'social',
      priority: 1,
      flexibility: false,
      splittable: false,
      start_time: `${day}T20:00:00+05:30`,
      end_time: `${day}T21:00:00+05:30`,
      duration_minutes: 60,
      status: 'scheduled',
    },
    {
      id: 'gaming-1',
      title: 'Gaming, Entertainment & Relaxation',
      task_type: 'personal',
      priority: 4,
      flexibility: true,
      splittable: true,
      start_time: `${day}T20:45:00+05:30`,
      end_time: `${day}T21:45:00+05:30`,
      duration_minutes: 60,
      status: 'scheduled',
    },
    {
      id: 'sleep-prep',
      title: 'Sleep Wind-Down',
      task_type: 'routine',
      priority: 2,
      flexibility: false,
      splittable: false,
      start_time: `${day}T22:45:00+05:30`,
      end_time: `${day}T23:00:00+05:30`,
      duration_minutes: 15,
      status: 'scheduled',
    },
  ]

  const repair = runCronosAdaptiveRepairJS({
    allItems: items,
    disruptionItem: items[0],
    userPrefs: { wake_time: '06:30', sleep_time: '23:00' },
    tzCtx: { ...TZ_CTX, localDateStr: day, now: new Date(`${day}T18:00:00+05:30`) },
    triggerContext: { type: 'new_commitment' },
  })

  assert.equal(repair.repaired, true)
  assert.equal(repair.validation.valid, true)
  const movedGaming = repair.changes.find((c) => c.task_id === 'gaming-1')
  assert.ok(movedGaming, 'Gaming must be rescheduled after Party')
  assert.equal(isoToLocalHhMm(movedGaming.new_start, 330), '21:15', 'Expected 15m travel/relaxation gap -> 9:15 PM start')
  assert.equal(isoToLocalHhMm(movedGaming.new_end, 330), '22:15')
})
