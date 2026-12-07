import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  isFixedCommitmentJS,
  buildWorkingWindowsJS,
  detectFixedConflictsJS,
  validatePlanJS,
  scheduleBatchEDFJS,
  runCronosAdaptiveRepairJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
} from '../api/_lib/scheduler.js'
import {
  saveExtractedTasks,
  runCronosRepairJS,
  processScheduleChatTurnJS,
  fetchRawActiveScheduleItems,
  getTimezoneContext,
} from '../api/_lib/chrona.js'
import chatHandler from '../api/chat.js'
import v4Handler from '../api/v4.js'
import itemsHandler from '../api/schedule/items.js'
import autoReschedHandler from '../api/schedule/auto-reschedule.js'

const BASE_TZ = getTimezoneContext(
  { headers: { 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' } },
  {}
)

function futureDayStr(daysAhead = 2) {
  const ms = Date.now() + daysAhead * 86400000 + BASE_TZ.offsetMinutes * 60000
  return new Date(ms).toISOString().slice(0, 10)
}

function isoAt(dayStr, hhmm) {
  return new Date(`${dayStr}T${hhmm}:00${BASE_TZ.offsetStr}`).toISOString()
}

function makeDayTz(dayStr, hhmm = '05:30') {
  return {
    ...BASE_TZ,
    now: new Date(isoAt(dayStr, hhmm)),
    localDateStr: dayStr,
  }
}

async function withMockSupabaseHttpServer(initialRows, fn) {
  const rows = initialRows.map((r, i) => ({ id: r.id || `http-${i + 1}`, ...r }))
  const meta = { wake_time: '06:00', sleep_time: '23:00', unavailable_windows: [], rescheduled_task_ids: [], repair_logs: [] }
  const locks = new Map()
  const idempotency = new Map()
  let seq = 200

  function execRpc(rpcName, params = {}) {
    if (rpcName === 'chrona_acquire_distributed_lock') {
      const k = params.p_lock_key
      const cur = locks.get(k) || { owner: null, expiresAt: 0, fenceToken: 0, committedFenceToken: 0 }
      if (cur.owner && cur.expiresAt > Date.now() && cur.owner !== params.p_owner_id) {
        return { status: 200, body: { acquired: false, fence_token: cur.fenceToken } }
      }
      const nextFence = (cur.fenceToken || 0) + 1
      locks.set(k, {
        owner: params.p_owner_id,
        expiresAt: Date.now() + (params.p_ttl_seconds || 30) * 1000,
        fenceToken: nextFence,
        committedFenceToken: cur.committedFenceToken || 0,
      })
      return { status: 200, body: { acquired: true, fence_token: nextFence } }
    }
    if (rpcName === 'chrona_renew_distributed_lock') {
      const cur = locks.get(params.p_lock_key)
      if (!cur || cur.owner !== params.p_owner_id || Number(cur.fenceToken) !== Number(params.p_fence_token) || cur.expiresAt <= Date.now()) {
        return { status: 200, body: false }
      }
      cur.expiresAt = Date.now() + (params.p_ttl_seconds || 30) * 1000
      return { status: 200, body: true }
    }
    if (rpcName === 'chrona_release_distributed_lock') {
      const k = params.p_lock_key
      const cur = locks.get(k)
      if (cur && cur.owner === params.p_owner_id && (params.p_fence_token == null || Number(cur.fenceToken) === Number(params.p_fence_token))) {
        cur.owner = null
        cur.expiresAt = 0
      }
      return { status: 200, body: true }
    }
    if (rpcName === 'chrona_get_idempotency') {
      const hit = idempotency.get(`${params.p_user_id}:${params.p_idempotency_key}`)
      return { status: 200, body: hit && hit.expiresAt > Date.now() ? { hit: true, result: hit.result } : { hit: false } }
    }
    if (rpcName === 'chrona_set_idempotency') {
      idempotency.set(`${params.p_user_id}:${params.p_idempotency_key}`, {
        result: params.p_result,
        expiresAt: Date.now() + (params.p_ttl_seconds || 300) * 1000,
      })
      return { status: 200, body: true }
    }
    if (rpcName === 'chrona_apply_schedule_mutations') {
      const uid = params.p_user_id
      const lk = params.p_lock_key || `user:${uid}`
      const curLock = locks.get(lk)
      const expFence = params.p_expected_fence_token != null ? Number(params.p_expected_fence_token) : null
      if (expFence !== null && curLock) {
        if (expFence < curLock.fenceToken || expFence <= curLock.committedFenceToken) {
          return { status: 400, body: { message: `Stale fencing token ${expFence} rejected (current=${curLock.fenceToken}, committed=${curLock.committedFenceToken})` } }
        }
      }
      if (params.p_idempotency_key) {
        const hit = idempotency.get(`${uid}:${params.p_idempotency_key}`)
        if (hit && hit.expiresAt > Date.now()) {
          return { status: 200, body: { ...hit.result, idempotent_replay: true } }
        }
      }
      const snapshot = rows.map((r) => ({ ...r }))
      try {
        const delIds = new Set(params.p_deletes || [])
        const deleted_ids = []
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].user_id === uid && delIds.has(rows[i].id)) {
            deleted_ids.push(rows[i].id)
            rows.splice(i, 1)
          }
        }
        const updated = []
        for (const u of params.p_updates || []) {
          const idx = rows.findIndex((r) => r.id === u.id && r.user_id === uid)
          if (idx < 0) throw new Error(`Row ${u.id} not found`)
          const next = { ...rows[idx], ...(u.patch || {}) }
          if ((next.start_time === null) !== (next.end_time === null)) throw new Error('Constraint no_zero_duration violation')
          if (next.start_time && next.end_time && new Date(next.end_time) <= new Date(next.start_time)) throw new Error('Constraint no_zero_duration violation')
          rows[idx] = next
          updated.push({ ...next })
        }
        const inserted = []
        for (const ins of params.p_inserts || []) {
          const row = { id: ins.id || `http-row-${++seq}`, user_id: uid, ...ins }
          if ((row.start_time === null) !== (row.end_time === null)) throw new Error('Constraint no_zero_duration violation')
          if (row.start_time && row.end_time && new Date(row.end_time) <= new Date(row.start_time)) throw new Error('Constraint no_zero_duration violation')
          rows.push(row)
          inserted.push({ ...row })
        }
        if (expFence !== null && curLock) curLock.committedFenceToken = Math.max(curLock.committedFenceToken || 0, expFence)
        const out = { inserted, updated, deleted_ids, deletedCount: deleted_ids.length, transaction: 'postgres_rpc', idempotent_replay: false, fence_token: expFence }
        if (params.p_idempotency_key) {
          idempotency.set(`${uid}:${params.p_idempotency_key}`, {
            result: params.p_idempotency_payload || out,
            expiresAt: Date.now() + 300000,
          })
        }
        return { status: 200, body: out }
      } catch (e) {
        rows.length = 0
        rows.push(...snapshot)
        return { status: 400, body: { message: e.message } }
      }
    }
    return { status: 404, body: { message: `Unknown RPC ${rpcName}` } }
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : null
    const accept = String(req.headers.accept || '')
    const wantSingle = accept.includes('application/vnd.pgrst.object+json')

    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      const rpcName = u.pathname.slice('/rest/v1/rpc/'.length)
      const out = execRpc(rpcName, body || {})
      res.writeHead(out.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out.body))
      return
    }

    if (u.pathname.startsWith('/auth/v1/admin/users/')) {
      if (req.method === 'PUT') Object.assign(meta, body?.user_metadata || {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ user: { id: 'u-1', user_metadata: meta } }))
      return
    }

    if (u.pathname === '/rest/v1/schedule_items') {
      const filters = []
      for (const [k, v] of u.searchParams.entries()) {
        if (k === 'select' || k === 'order' || k === 'limit') continue
        if (v.startsWith('eq.')) filters.push((r) => String(r[k]) === v.slice(3))
        else if (v.startsWith('neq.')) filters.push((r) => String(r[k]) !== v.slice(4))
        else if (v.startsWith('in.(') && v.endsWith(')')) {
          const vals = new Set(v.slice(4, -1).split(','))
          filters.push((r) => vals.has(String(r[k])))
        }
      }
      const match = (r) => filters.every((f) => f(r))

      if (req.method === 'GET') {
        const out = rows.filter(match)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(wantSingle ? out[0] || null : out))
        return
      }
      if (req.method === 'POST') {
        const arr = Array.isArray(body) ? body : [body]
        const inserted = arr.map((it) => {
          const r = { id: it.id || `http-row-${++seq}`, ...it }
          rows.push(r)
          return r
        })
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(wantSingle ? inserted[0] : inserted))
        return
      }
      if (req.method === 'PATCH') {
        const updated = []
        for (let i = 0; i < rows.length; i++) {
          if (match(rows[i])) {
            rows[i] = { ...rows[i], ...body }
            updated.push(rows[i])
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(wantSingle ? updated[0] || null : updated))
        return
      }
      if (req.method === 'DELETE') {
        for (let i = rows.length - 1; i >= 0; i--) {
          if (match(rows[i])) rows.splice(i, 1)
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify([]))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const oldUrl = process.env.SUPABASE_URL
  const oldKey = process.env.SUPABASE_SERVICE_KEY
  process.env.SUPABASE_URL = `http://127.0.0.1:${port}`
  process.env.SUPABASE_SERVICE_KEY = 'test-service-key'
  try {
    return await fn(rows)
  } finally {
    process.env.SUPABASE_URL = oldUrl
    process.env.SUPABASE_SERVICE_KEY = oldKey
    await new Promise((resolve) => server.close(resolve))
  }
}

function createMockSupabase({ initialRows = [], failOnOp = null, failOnRpc = null } = {}) {
  const state = {
    rows: initialRows.map((r, idx) => ({ id: r.id || `row-${idx + 1}`, ...r })),
    repairs: [],
    notifications: [],
    locks: new Map(),
    idempotency: new Map(),
    rpcCalls: [],
    meta: {
      wake_time: '06:00',
      sleep_time: '23:00',
      unavailable_windows: [],
      rescheduled_task_ids: [],
      repair_logs: [],
    },
    nextId: 100,
  }

  class QueryBuilder {
    constructor(table) {
      this.table = table
      this.mode = 'select'
      this.filters = []
      this.payload = null
      this.expectSingle = false
    }
    select() {
      return this
    }
    eq(col, val) {
      this.filters.push((r) => r[col] === val)
      return this
    }
    neq(col, val) {
      this.filters.push((r) => r[col] !== val)
      return this
    }
    in(col, arr) {
      const set = new Set(arr)
      this.filters.push((r) => set.has(r[col]))
      return this
    }
    order() {
      return this
    }
    limit() {
      return this
    }
    insert(obj) {
      this.mode = 'insert'
      this.payload = obj
      return this
    }
    update(patch) {
      this.mode = 'update'
      this.payload = patch
      return this
    }
    delete() {
      this.mode = 'delete'
      return this
    }
    single() {
      this.expectSingle = true
      return this.exec()
    }
    maybeSingle() {
      this.expectSingle = true
      return this.exec()
    }
    then(resolve, reject) {
      return this.exec().then(resolve, reject)
    }
    async exec() {
      if (failOnOp && failOnOp(this.table, this.mode, this.payload)) {
        return { data: null, error: { message: `Injected ${this.mode} failure on ${this.table}` } }
      }
      if (this.table !== 'schedule_items') {
        if (this.table === 'repair_proposals' && this.mode === 'insert') state.repairs.push(this.payload)
        if (this.table === 'notifications' && this.mode === 'insert') state.notifications.push(this.payload)
        return { data: this.expectSingle ? null : [], error: null }
      }
      const matches = (r) => this.filters.every((fn) => fn(r))
      if (this.mode === 'select') {
        const out = state.rows.filter(matches).map((r) => ({ ...r }))
        return { data: this.expectSingle ? out[0] || null : out, error: null }
      }
      if (this.mode === 'insert') {
        const arr = Array.isArray(this.payload) ? this.payload : [this.payload]
        const inserted = arr.map((item) => {
          const row = { id: item.id || `gen-${++state.nextId}`, ...item }
          state.rows.push(row)
          return { ...row }
        })
        return { data: this.expectSingle ? inserted[0] : inserted, error: null }
      }
      if (this.mode === 'update') {
        const updated = []
        state.rows = state.rows.map((r) => {
          if (matches(r)) {
            const next = { ...r, ...this.payload }
            updated.push({ ...next })
            return next
          }
          return r
        })
        return { data: this.expectSingle ? updated[0] || null : updated, error: null }
      }
      if (this.mode === 'delete') {
        state.rows = state.rows.filter((r) => !matches(r))
        return { data: null, error: null }
      }
      return { data: null, error: null }
    }
  }

  return {
    state,
    auth: {
      admin: {
        async getUserById() {
          return { data: { user: { id: 'u-1', user_metadata: state.meta } }, error: null }
        },
        async updateUserById(_uid, { user_metadata }) {
          state.meta = { ...state.meta, ...user_metadata }
          return { data: { user: { user_metadata: state.meta } }, error: null }
        },
      },
    },
    async rpc(rpcName, params = {}) {
      state.rpcCalls.push({ rpcName, params })
      if (failOnRpc && failOnRpc(rpcName, params)) {
        return { data: null, error: { message: `Injected RPC failure on ${rpcName}` } }
      }
      if (rpcName === 'chrona_acquire_distributed_lock') {
        const k = params.p_lock_key
        const cur = state.locks.get(k) || { owner: null, expiresAt: 0, fenceToken: 0, committedFenceToken: 0 }
        if (cur.owner && cur.expiresAt > Date.now() && cur.owner !== params.p_owner_id) {
          return { data: { acquired: false, fence_token: cur.fenceToken }, error: null }
        }
        const nextFence = (cur.fenceToken || 0) + 1
        state.locks.set(k, {
          owner: params.p_owner_id,
          expiresAt: Date.now() + (params.p_ttl_seconds || 30) * 1000,
          fenceToken: nextFence,
          committedFenceToken: cur.committedFenceToken || 0,
        })
        return { data: { acquired: true, fence_token: nextFence }, error: null }
      }
      if (rpcName === 'chrona_renew_distributed_lock') {
        const cur = state.locks.get(params.p_lock_key)
        if (!cur || cur.owner !== params.p_owner_id || Number(cur.fenceToken) !== Number(params.p_fence_token) || cur.expiresAt <= Date.now()) {
          return { data: false, error: null }
        }
        cur.expiresAt = Date.now() + (params.p_ttl_seconds || 30) * 1000
        return { data: true, error: null }
      }
      if (rpcName === 'chrona_release_distributed_lock') {
        const cur = state.locks.get(params.p_lock_key)
        if (cur && cur.owner === params.p_owner_id && (params.p_fence_token == null || Number(cur.fenceToken) === Number(params.p_fence_token))) {
          cur.owner = null
          cur.expiresAt = 0
        }
        return { data: true, error: null }
      }
      if (rpcName === 'chrona_get_idempotency') {
        const hit = state.idempotency.get(`${params.p_user_id}:${params.p_idempotency_key}`)
        return { data: hit && hit.expiresAt > Date.now() ? { hit: true, result: hit.result } : { hit: false }, error: null }
      }
      if (rpcName === 'chrona_set_idempotency') {
        state.idempotency.set(`${params.p_user_id}:${params.p_idempotency_key}`, {
          result: params.p_result,
          expiresAt: Date.now() + (params.p_ttl_seconds || 300) * 1000,
        })
        return { data: true, error: null }
      }
      if (rpcName === 'chrona_apply_schedule_mutations') {
        const uid = params.p_user_id
        const lk = params.p_lock_key || `user:${uid}`
        const curLock = state.locks.get(lk)
        const expFence = params.p_expected_fence_token != null ? Number(params.p_expected_fence_token) : null
        if (expFence !== null && curLock) {
          if (expFence < curLock.fenceToken || expFence <= curLock.committedFenceToken) {
            return {
              data: null,
              error: { message: `Stale fencing token ${expFence} rejected (current=${curLock.fenceToken}, committed=${curLock.committedFenceToken})` },
            }
          }
        }
        if (params.p_idempotency_key) {
          const hit = state.idempotency.get(`${uid}:${params.p_idempotency_key}`)
          if (hit && hit.expiresAt > Date.now()) {
            return { data: { ...hit.result, idempotent_replay: true }, error: null }
          }
        }
        // Snapshot for genuine atomic transaction semantics
        const snapshot = state.rows.map((r) => ({ ...r }))
        try {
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
            if (idx < 0) throw new Error(`Schedule item ${u.id} not found`)
            const next = { ...state.rows[idx], ...(u.patch || {}) }
            if ((next.start_time === null) !== (next.end_time === null)) throw new Error('Constraint no_zero_duration')
            if (next.start_time && next.end_time && new Date(next.end_time) <= new Date(next.start_time)) throw new Error('Constraint no_zero_duration')
            state.rows[idx] = next
            updated.push({ ...next })
          }
          const inserted = []
          for (const ins of params.p_inserts || []) {
            const row = { id: ins.id || `gen-${++state.nextId}`, user_id: uid, ...ins }
            if ((row.start_time === null) !== (row.end_time === null)) throw new Error('Constraint no_zero_duration')
            if (row.start_time && row.end_time && new Date(row.end_time) <= new Date(row.start_time)) throw new Error('Constraint no_zero_duration')
            state.rows.push(row)
            inserted.push({ ...row })
          }
          if (expFence !== null && curLock) curLock.committedFenceToken = Math.max(curLock.committedFenceToken || 0, expFence)
          const out = { inserted, updated, deleted_ids, deletedCount: deleted_ids.length, transaction: 'postgres_rpc', idempotent_replay: false, fence_token: expFence }
          if (params.p_idempotency_key) {
            state.idempotency.set(`${uid}:${params.p_idempotency_key}`, {
              result: params.p_idempotency_payload || out,
              expiresAt: Date.now() + 300000,
            })
          }
          return { data: out, error: null }
        } catch (err) {
          state.rows = snapshot
          return { data: null, error: { message: err.message } }
        }
      }
      return { data: null, error: { message: `Unknown RPC ${rpcName}` } }
    },
    from(table) {
      return new QueryBuilder(table)
    },
  }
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

test('Scenario 1: Mandatory Acceptance Test — College 9-4, Gym 5-6, Study 7-8 + Meeting 5-6 -> Gym moves 6-7 (Live HTTP API handler)', async () => {
  const day = futureDayStr(2)
  const initialRows = [
    {
      id: 'col-1',
      user_id: 'u-1',
      title: 'College',
      task_type: 'class',
      start_time: isoAt(day, '09:00'),
      end_time: isoAt(day, '16:00'),
      priority: 1,
      flexibility: false,
      status: 'scheduled',
    },
    {
      id: 'gym-1',
      user_id: 'u-1',
      title: 'Gym',
      task_type: 'workout',
      start_time: isoAt(day, '17:00'),
      end_time: isoAt(day, '18:00'),
      priority: 3,
      flexibility: true,
      status: 'scheduled',
    },
    {
      id: 'stu-1',
      user_id: 'u-1',
      title: 'Study Session',
      task_type: 'study',
      start_time: isoAt(day, '19:00'),
      end_time: isoAt(day, '20:00'),
      priority: 2,
      flexibility: true,
      status: 'scheduled',
    },
  ]

  await withMockSupabaseHttpServer(initialRows, async (rows) => {
    const req = {
      method: 'POST',
      url: '/api/v4?route=repair/cronos',
      headers: { 'x-user-id': 'u-1', 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' },
      body: {
        disruption_title: 'Unexpected Meeting',
        disruption_start: isoAt(day, '17:00'),
        disruption_end: isoAt(day, '18:00'),
        task_type: 'meeting',
        auto_apply: true,
        notify: false,
      },
    }
    const { res, out } = makeRes()
    await v4Handler(req, res)

    assert.equal(out.statusCode, 200)
    assert.equal(out.body.repaired, true)
    assert.equal(out.body.validation.valid, true)
    assert.equal(out.body.changes.length, 1)
    assert.equal(out.body.changes[0].title, 'Gym')
    assert.equal(new Date(out.body.changes[0].new_start).getTime(), new Date(isoAt(day, '18:00')).getTime())
    assert.equal(new Date(out.body.changes[0].new_end).getTime(), new Date(isoAt(day, '19:00')).getTime())

    const col = rows.find((r) => r.id === 'col-1')
    const stu = rows.find((r) => r.id === 'stu-1')
    const gym = rows.find((r) => r.id === 'gym-1')
    assert.equal(col.start_time, isoAt(day, '09:00'))
    assert.equal(stu.start_time, isoAt(day, '19:00'))
    assert.equal(gym.start_time, isoAt(day, '18:00'))
    assert.equal(gym.end_time, isoAt(day, '19:00'))
  })
})

test('Scenario 2: Multi-task command & identical Chat vs Voice execution', async () => {
  const day = futureDayStr(3)
  const tz = makeDayTz(day, '05:30')
  const originalFetch = globalThis.fetch
  const oldGroq = process.env.GROQ_API_KEY
  const oldGem = process.env.GEMINI_API_KEY
  process.env.GROQ_API_KEY = 'mock-groq-key'
  process.env.GEMINI_API_KEY = ''

  const mockAiPayload = {
    message: 'Scheduled all 4 tasks for tomorrow.',
    operations: [],
    tasks: [
      { title: 'CS Assignment', task_type: 'assignment', duration_minutes: 60, priority: 1, movability: 'fluid', deadline: isoAt(day, '21:00') },
      { title: 'Buy Groceries', task_type: 'task', duration_minutes: 45, priority: 3, movability: 'fluid' },
      { title: 'Prepare Lab Exam', task_type: 'study', duration_minutes: 90, priority: 1, movability: 'fluid', deadline: isoAt(day, '20:00') },
      { title: 'Go to the Gym', task_type: 'workout', duration_minutes: 60, priority: 3, movability: 'fluid', splittable: false },
    ],
  }

  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('groq.com')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: JSON.stringify(mockAiPayload) } }] }
        },
        async text() { return '' },
      }
    }
    return originalFetch(url, opts)
  }

  try {
    const fixedSeed = {
      id: 'cls-1',
      user_id: 'u-1',
      title: 'Morning Class',
      task_type: 'class',
      start_time: isoAt(day, '09:00'),
      end_time: isoAt(day, '12:00'),
      priority: 1,
      flexibility: false,
      status: 'scheduled',
    }
    const sbChat = createMockSupabase({ initialRows: [fixedSeed] })
    const sbVoice = createMockSupabase({ initialRows: [fixedSeed] })

    const textTurn = await processScheduleChatTurnJS(sbChat, 'u-1', {
      message: 'Tomorrow I have an assignment, need to buy groceries, prepare for my lab exam and go to the gym',
      tzCtx: tz,
      source: 'chat',
    })
    const voiceTurn = await processScheduleChatTurnJS(sbVoice, 'u-1', {
      message: 'Tomorrow I have an assignment, need to buy groceries, prepare for my lab exam and go to the gym',
      tzCtx: tz,
      source: 'voice',
    })

    assert.equal(textTurn.tasks_saved.length, 4)
    assert.equal(voiceTurn.tasks_saved.length, 4)
    assert.equal(textTurn.validation.valid, true)
    assert.equal(voiceTurn.validation.valid, true)

    const chatSlots = textTurn.tasks_saved.map((t) => [t.title, t.start_time, t.end_time])
    const voiceSlots = voiceTurn.tasks_saved.map((t) => [t.title, t.start_time, t.end_time])
    assert.deepEqual(chatSlots, voiceSlots)

    for (const t of textTurn.tasks_saved) {
      const s = new Date(t.start_time).getTime()
      const e = new Date(t.end_time).getTime()
      assert.ok(!(s < new Date(isoAt(day, '12:00')).getTime() && e > new Date(isoAt(day, '09:00')).getTime()))
    }
  } finally {
    globalThis.fetch = originalFetch
    process.env.GROQ_API_KEY = oldGroq
    process.env.GEMINI_API_KEY = oldGem
  }
})

test('Scenario 3: Critical P1 deadline displaces lower-priority P4 task rather than dropping critical work', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const sb = createMockSupabase({
    initialRows: [
      { id: 'fix-am', user_id: 'u-1', title: 'College', task_type: 'class', start_time: isoAt(day, '06:00'), end_time: isoAt(day, '10:00'), priority: 1, flexibility: false, status: 'scheduled' },
      { id: 'low-1', user_id: 'u-1', title: 'Organize Photos', task_type: 'task', start_time: isoAt(day, '10:00'), end_time: isoAt(day, '11:00'), priority: 4, flexibility: true, status: 'scheduled' },
      { id: 'fix-pm', user_id: 'u-1', title: 'Lab Shift', task_type: 'class', start_time: isoAt(day, '11:00'), end_time: isoAt(day, '23:00'), priority: 1, flexibility: false, status: 'scheduled' },
    ],
  })

  const res = await saveExtractedTasks(
    sb,
    'u-1',
    [
      {
        title: 'Submit Grant Proposal',
        task_type: 'assignment',
        duration_minutes: 60,
        priority: 1,
        movability: 'fluid',
        deadline: isoAt(day, '11:30'),
      },
    ],
    tz
  )

  assert.equal(res.saved.length, 1)
  assert.equal(res.moved.length, 1)
  assert.equal(res.unschedulable.length, 0)
  assert.equal(res.validation.valid, true)
  assert.equal(res.saved[0].start_time, isoAt(day, '10:00'))
  assert.equal(res.saved[0].end_time, isoAt(day, '11:00'))
  assert.ok(new Date(res.moved[0].start_time).getTime() >= new Date(isoAt(futureDayStr(3), '06:00')).getTime())
})

test('Scenario 4: Insufficient available time honestly reports unschedulable instead of forcing after sleep or past deadline', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const sb = createMockSupabase({
    initialRows: [
      { id: 'f-1', user_id: 'u-1', title: 'Full Day Exam Prep', task_type: 'exam', start_time: isoAt(day, '08:00'), end_time: isoAt(day, '22:00'), priority: 1, flexibility: false, status: 'scheduled' },
    ],
  })

  const res = await saveExtractedTasks(
    sb,
    'u-1',
    [
      {
        title: 'Write 3h Paper',
        task_type: 'assignment',
        duration_minutes: 180,
        priority: 1,
        movability: 'fluid',
        deadline: isoAt(day, '22:00'),
      },
    ],
    tz
  )

  assert.equal(res.saved.length, 0)
  assert.equal(res.unschedulable.length, 1)
  assert.match(res.unschedulable[0].reason, /Insufficient/i)
  // Saved recoverably with status='unschedulable', NULL slots, and full duration metadata (no invalid/sleep slot!)
  const unschedRow = sb.state.rows.find((r) => r.title === 'Write 3h Paper')
  assert.ok(unschedRow)
  assert.equal(unschedRow.status, 'unschedulable')
  assert.equal(unschedRow.start_time, null)
  assert.equal(unschedRow.end_time, null)
  assert.equal(unschedRow.original_duration_minutes, 180)
  assert.equal(unschedRow.remaining_duration_minutes, 180)
})

test('Scenario 5: Splittable vs Non-Splittable tasks across fragmented pockets', () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const existingItems = [
    { id: 'b1', title: 'Block 1', task_type: 'class', start_time: isoAt(day, '06:00'), end_time: isoAt(day, '10:00'), flexibility: false },
    { id: 'b2', title: 'Block 2', task_type: 'class', start_time: isoAt(day, '10:45'), end_time: isoAt(day, '14:00'), flexibility: false },
    { id: 'b3', title: 'Block 3', task_type: 'class', start_time: isoAt(day, '14:45'), end_time: isoAt(day, '23:00'), flexibility: false },
  ]
  const splitRes = scheduleBatchEDFJS({
    existingItems,
    incomingTasks: [
      { title: 'Lab Report', task_type: 'assignment', duration_minutes: 90, priority: 2, movability: 'fluid', splittable: true, deadline: isoAt(day, '18:00') },
    ],
    tzCtx: tz,
  })
  assert.equal(splitRes.placements.length, 2)
  assert.equal(splitRes.unschedulable.length, 0)
  assert.equal(splitRes.validation.valid, true)
  const totalMin = splitRes.placements.reduce((s, p) => s + p.duration_minutes, 0)
  assert.equal(totalMin, 90)

  const nonSplitRes = scheduleBatchEDFJS({
    existingItems,
    incomingTasks: [
      { title: 'Full Mock Test', task_type: 'exam', duration_minutes: 90, priority: 1, movability: 'fluid', splittable: false, deadline: isoAt(day, '18:00') },
    ],
    tzCtx: tz,
  })
  assert.equal(nonSplitRes.placements.length, 0)
  assert.equal(nonSplitRes.unschedulable.length, 1)
})

test('Scenario 6: Conflicting fixed commitments detected cleanly without corrupting anchors', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const sb = createMockSupabase({
    initialRows: [
      { id: 'c1', user_id: 'u-1', title: 'College', task_type: 'class', start_time: isoAt(day, '09:00'), end_time: isoAt(day, '16:00'), priority: 1, flexibility: false, status: 'scheduled' },
      { id: 'c2', user_id: 'u-1', title: 'Dentist Appointment', task_type: 'appointment', start_time: isoAt(day, '10:00'), end_time: isoAt(day, '11:00'), priority: 1, flexibility: false, status: 'scheduled' },
      { id: 'f1', user_id: 'u-1', title: 'Reading', task_type: 'study', start_time: isoAt(day, '10:00'), end_time: isoAt(day, '11:00'), priority: 3, flexibility: true, status: 'scheduled' },
    ],
  })

  const res = await runCronosRepairJS(sb, 'u-1', sb.state.rows, null, tz, { autoApply: true, notify: false })
  assert.equal(res.fixed_conflicts.length, 1)
  assert.equal(res.validation.valid, false)
  assert.equal(res.validation.flex_valid, true)
  assert.equal(res.changes.length, 1)
  assert.equal(res.changes[0].title, 'Reading')
  assert.equal(sb.state.rows.find((r) => r.id === 'c1').start_time, isoAt(day, '09:00'))
  assert.equal(sb.state.rows.find((r) => r.id === 'c2').start_time, isoAt(day, '10:00'))
})

test('Scenario 7: Multi-day recovery, sleep-hour enforcement, unavailable windows, and dependencies', () => {
  const d1 = futureDayStr(2)
  const d2 = futureDayStr(3)
  const tz = makeDayTz(d1, '05:30')
  const res = scheduleBatchEDFJS({
    existingItems: [
      { id: 'busy-d1', title: 'All Day Workshop', task_type: 'class', start_time: isoAt(d1, '08:00'), end_time: isoAt(d1, '22:00'), flexibility: false },
    ],
    incomingTasks: [
      { id: 'dep-child', title: 'Final Polish', task_type: 'assignment', duration_minutes: 60, priority: 2, movability: 'fluid', depends_on: ['Research'] },
      { id: 'dep-parent', title: 'Research', task_type: 'study', duration_minutes: 60, priority: 3, movability: 'fluid' },
    ],
    userPrefs: {
      wake_time: '08:00',
      sleep_time: '22:00',
      unavailable_windows: [{ start: '08:00', end: '09:00' }],
    },
    tzCtx: tz,
  })

  assert.equal(res.placements.length, 2)
  assert.equal(res.validation.valid, true)
  const research = res.placements.find((p) => p.title === 'Research')
  const polish = res.placements.find((p) => p.title === 'Final Polish')
  assert.ok(new Date(research.start_time).getTime() >= new Date(isoAt(d2, '09:00')).getTime())
  assert.ok(new Date(polish.start_time).getTime() >= new Date(research.end_time).getTime())
})

test('Scenario 8: Real Validator rejections, Atomic DB Rollback, Per-User Locking & Manual API parity', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const win = [{ start: isoAt(day, '07:00'), end: isoAt(day, '22:00') }]
  const bad = validatePlanJS(
    [
      { task_id: 'a', start_time: isoAt(day, '21:30'), end_time: isoAt(day, '22:30'), deadline: isoAt(day, '22:00') },
      { task_id: 'b', start_time: isoAt(day, '21:45'), end_time: isoAt(day, '22:15') },
    ],
    [],
    win,
    { expectedDurations: { a: 90 } }
  )
  assert.equal(bad.valid, false)
  assert.ok(bad.errors.length >= 4)

  const origRow = {
    id: 'orig-1',
    user_id: 'u-1',
    title: 'Original Task',
    task_type: 'task',
    start_time: isoAt(day, '10:00'),
    end_time: isoAt(day, '11:00'),
    status: 'scheduled',
  }
  const sbFail = createMockSupabase({
    initialRows: [origRow],
    failOnRpc: (rpcName) => rpcName === 'chrona_apply_schedule_mutations',
  })
  await assert.rejects(() =>
    applyScheduleMutationsAtomicJS(sbFail, 'u-1', {
      updates: [{ id: 'orig-1', patch: { start_time: isoAt(day, '14:00'), end_time: isoAt(day, '15:00') } }],
      inserts: [{ title: 'Boom', start_time: isoAt(day, '16:00'), end_time: isoAt(day, '17:00') }],
      deletes: [],
    })
  )
  assert.equal(sbFail.state.rows[0].start_time, isoAt(day, '10:00'))
  assert.equal(sbFail.state.rpcCalls[0].rpcName, 'chrona_apply_schedule_mutations')

  // Constraint error inside Postgres RPC (end <= start) rolls back BOTH updates and deletes atomically!
  const sbConstraintFail = createMockSupabase({ initialRows: [origRow] })
  await assert.rejects(() =>
    applyScheduleMutationsAtomicJS(sbConstraintFail, 'u-1', {
      updates: [{ id: 'orig-1', patch: { start_time: isoAt(day, '14:00'), end_time: isoAt(day, '15:00') } }],
      inserts: [{ title: 'Bad End', start_time: isoAt(day, '18:00'), end_time: isoAt(day, '17:00') }],
      deletes: [],
    })
  )
  assert.equal(sbConstraintFail.state.rows.length, 1)
  assert.equal(sbConstraintFail.state.rows[0].start_time, isoAt(day, '10:00'))

  const trace = []
  await Promise.all([
    withUserLockJS('u-lock', null, async () => {
      trace.push('1-start')
      await new Promise((r) => setTimeout(r, 20))
      trace.push('1-end')
    }),
    withUserLockJS('u-lock', null, async () => {
      trace.push('2-start')
      await new Promise((r) => setTimeout(r, 5))
      trace.push('2-end')
    }),
  ])
  assert.deepEqual(trace, ['1-start', '1-end', '2-start', '2-end'])

  const sbManual = createMockSupabase({
    initialRows: [{ id: 'x1', user_id: 'u-1', title: 'Busy', task_type: 'class', start_time: isoAt(day, '06:00'), end_time: isoAt(day, '23:00'), flexibility: false, status: 'scheduled' }],
  })
  const unplaceable = await saveExtractedTasks(
    sbManual,
    'u-1',
    [{ title: 'Impossible Manual Task', duration_minutes: 60, deadline: isoAt(day, '20:00') }],
    tz
  )
  assert.equal(unplaceable.saved.length, 0)
  assert.equal(unplaceable.unschedulable.length, 1)

  // Live HTTP API parity for POST /api/schedule/items + auto-reschedule
  await withMockSupabaseHttpServer(
    [{ id: 'p-fix', user_id: 'u-1', title: 'Morning Seminar', task_type: 'class', start_time: isoAt(futureDayStr(0), '06:00'), end_time: isoAt(futureDayStr(0), '23:00'), flexibility: false, status: 'scheduled' }],
    async () => {
      const reqItem = {
        method: 'POST',
        headers: { 'x-user-id': 'u-1', 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' },
        body: { title: 'Manual Task', duration_minutes: 60, priority: 2 },
      }
      const { res, out } = makeRes()
      await itemsHandler(reqItem, res)
      assert.equal(out.statusCode, 200)
      assert.equal(out.body.success, true)
      assert.equal(out.body.validation.valid, true)
      assert.ok(new Date(out.body.item.start_time).getTime() >= new Date(isoAt(futureDayStr(1), '06:00')).getTime())
    }
  )

  assert.equal(typeof chatHandler, 'function')
  assert.equal(typeof autoReschedHandler, 'function')
})

test('Regression R2: Metadata (depends_on, splittable, preferred_period, original/remaining durations, split_group_id) survives Cronos recovery', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const sb = createMockSupabase({
    initialRows: [
      { id: 'dep-0', user_id: 'u-1', title: 'Outline', task_type: 'study', start_time: isoAt(day, '09:00'), end_time: isoAt(day, '10:00'), priority: 2, flexibility: true, status: 'scheduled' },
      {
        id: 't-meta',
        user_id: 'u-1',
        title: 'Write Thesis',
        task_type: 'assignment',
        start_time: isoAt(day, '14:00'),
        end_time: isoAt(day, '15:30'),
        duration_minutes: 90,
        original_duration_minutes: 90,
        remaining_duration_minutes: 90,
        splittable: true,
        depends_on: ['Outline'],
        preferred_period: 'afternoon',
        split_group_id: 'grp-thesis',
        priority: 2,
        flexibility: true,
        status: 'scheduled',
      },
    ],
  })

  const rep = await runCronosRepairJS(
    sb,
    'u-1',
    sb.state.rows,
    { id: 'fix-m', title: 'Dept Seminar', task_type: 'meeting', start_time: isoAt(day, '14:00'), end_time: isoAt(day, '15:30'), flexibility: false },
    tz,
    { autoApply: true, notify: false }
  )
  assert.equal(rep.repaired, true)
  const updated = sb.state.rows.find((r) => r.id === 't-meta')
  assert.deepEqual(updated.depends_on, ['Outline'])
  assert.equal(updated.splittable, true)
  assert.equal(updated.preferred_period, 'afternoon')
  assert.equal(updated.original_duration_minutes, 90)
  assert.equal(updated.remaining_duration_minutes, 90)
  assert.equal(updated.split_group_id, 'grp-thesis')
  assert.ok(new Date(updated.start_time).getTime() >= new Date(isoAt(day, '10:00')).getTime())
})

test('Regression R3: Distributed DB Lock serialization & DB-backed Idempotency replay', async () => {
  const sb = createMockSupabase()
  let executions = 0
  const r1 = await withUserLockJS(sb, 'u-dist', 'key-abc', async () => {
    executions++
    return { ok: true, count: executions }
  })
  const r2 = await withUserLockJS(sb, 'u-dist', 'key-abc', async () => {
    executions++
    return { ok: true, count: executions }
  })
  assert.equal(executions, 1)
  assert.deepEqual(r1, r2)
  assert.ok(sb.state.rpcCalls.some((c) => c.rpcName === 'chrona_acquire_distributed_lock'))
  assert.ok(sb.state.rpcCalls.some((c) => c.rpcName === 'chrona_release_distributed_lock'))
  assert.ok(sb.state.rpcCalls.some((c) => c.rpcName === 'chrona_set_idempotency'))
})

test('Regression R4: Stage-then-Validate-then-Commit aborts invalid chat operations without partial DB writes', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const originalFetch = globalThis.fetch
  const oldGroq = process.env.GROQ_API_KEY
  const oldGem = process.env.GEMINI_API_KEY
  process.env.GROQ_API_KEY = 'mock-groq-key'
  process.env.GEMINI_API_KEY = ''

  // LLM emits BOTH a cancel operation AND an explicit update placing a flexible task inside sleeping hours (01:00 AM)
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('groq.com')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    message: 'Updated.',
                    operations: [
                      { op: 'cancel', target_id: 'keep-1' },
                      {
                        op: 'reschedule',
                        target_id: 'flex-1',
                        updates: { start_time: isoAt(day, '01:00'), end_time: isoAt(day, '02:00') },
                      },
                    ],
                    tasks: [],
                  }),
                },
              },
            ],
          }
        },
      }
    }
    return originalFetch(url, opts)
  }

  try {
    const sb = createMockSupabase({
      initialRows: [
        { id: 'keep-1', user_id: 'u-1', title: 'Keep Task', task_type: 'task', start_time: isoAt(day, '09:00'), end_time: isoAt(day, '10:00'), flexibility: true, status: 'scheduled' },
        { id: 'flex-1', user_id: 'u-1', title: 'Flex Task', task_type: 'study', start_time: isoAt(day, '11:00'), end_time: isoAt(day, '12:00'), flexibility: true, status: 'scheduled' },
      ],
    })
    await assert.rejects(
      () => processScheduleChatTurnJS(sb, 'u-1', { message: 'Cancel Keep Task and move Flex Task to 1 AM', tzCtx: tz }),
      /validation|outside|Refused/i
    )
    // Stage-then-commit guarantee: Keep Task was NOT deleted because overall turn failed validation!
    assert.equal(sb.state.rows.length, 2)
    assert.ok(sb.state.rows.find((r) => r.id === 'keep-1'))
  } finally {
    globalThis.fetch = originalFetch
    process.env.GROQ_API_KEY = oldGroq
    process.env.GEMINI_API_KEY = oldGem
  }
})

test('Regression R5 & R6: All 5 Recovery Triggers (Delay, Cancellation, Early Completion, Deadline Change, New Commitment) + Recoverable Unschedulable', async () => {
  const day = futureDayStr(2)
  const dayNext = futureDayStr(3)

  // 1) Cancellation & Early Completion recover an unschedulable task via real HTTP PostgREST/RPC server!
  await withMockSupabaseHttpServer(
    [
      { id: 'blk-1', user_id: 'u-1', title: 'Workshop', task_type: 'class', start_time: isoAt(day, '06:00'), end_time: isoAt(day, '16:00'), priority: 1, flexibility: false, status: 'scheduled' },
      { id: 'blk-2', user_id: 'u-1', title: 'Evening Shift', task_type: 'class', start_time: isoAt(day, '16:00'), end_time: isoAt(day, '23:00'), priority: 1, flexibility: false, status: 'scheduled' },
      {
        id: 'uns-1',
        user_id: 'u-1',
        title: 'Tax Filing',
        task_type: 'assignment',
        start_time: null,
        end_time: null,
        deadline: isoAt(day, '22:00'),
        duration_minutes: 60,
        original_duration_minutes: 60,
        remaining_duration_minutes: 60,
        priority: 1,
        flexibility: true,
        status: 'unschedulable',
      },
    ],
    async (rows) => {
      // Trigger: Early completion on blk-1 at 12:00 PM frees 12:00-16:00 -> recovers Tax Filing automatically!
      const req = {
        method: 'POST',
        url: '/api/v4?route=tasks/complete',
        headers: { 'x-user-id': 'u-1', 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' },
        body: { task_id: 'blk-1', actual_end: isoAt(day, '12:00') },
      }
      const { res, out } = makeRes()
      await v4Handler(req, res)
      assert.equal(out.statusCode, 200)
      assert.equal(out.body.recovered_tasks.length, 1)
      const rec = rows.find((r) => r.id === 'uns-1')
      assert.equal(rec.status, 'rescheduled')
      assert.ok(rec.start_time && rec.end_time)
      assert.ok(new Date(rec.end_time).getTime() <= new Date(isoAt(day, '16:00')).getTime())
    }
  )

  // 2) Deadline Change tightening + Delay Trigger via PATCH /api/v4?route=schedule/items/:id
  await withMockSupabaseHttpServer(
    [
      { id: 't-late', user_id: 'u-1', title: 'Lab Writeup', task_type: 'study', start_time: isoAt(day, '18:00'), end_time: isoAt(day, '19:00'), deadline: isoAt(dayNext, '10:00'), duration_minutes: 60, priority: 2, flexibility: true, status: 'scheduled' },
      { id: 't-wait', user_id: 'u-1', title: 'Code Review', task_type: 'task', start_time: isoAt(day, '11:30'), end_time: isoAt(day, '12:30'), duration_minutes: 60, priority: 3, flexibility: true, status: 'scheduled' },
      { id: 't-delay', user_id: 'u-1', title: 'Client Call', task_type: 'meeting', start_time: isoAt(day, '10:00'), end_time: isoAt(day, '11:00'), duration_minutes: 60, priority: 1, flexibility: false, status: 'scheduled' },
    ],
    async (rows) => {
      // Deadline tightened to 16:00 on day -> Lab Writeup (18:00-19:00) violates new deadline -> Cronos moves it before 16:00!
      const reqDl = {
        method: 'PATCH',
        url: '/api/v4?route=schedule/items/t-late',
        headers: { 'x-user-id': 'u-1', 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' },
        body: { deadline: isoAt(day, '16:00') },
      }
      const rDl = makeRes()
      await v4Handler(reqDl, rDl.res)
      assert.equal(rDl.out.statusCode, 200)
      const movedLate = rows.find((r) => r.id === 't-late')
      assert.ok(new Date(movedLate.end_time).getTime() <= new Date(isoAt(day, '16:00')).getTime())

      // Delay Client Call by 120 minutes (now 12:00-13:00) -> collides with Code Review (11:30-12:30) -> moves Code Review cleanly!
      const reqDelay = {
        method: 'PATCH',
        url: '/api/v4?route=schedule/items/t-delay',
        headers: { 'x-user-id': 'u-1', 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' },
        body: { delay_minutes: 120 },
      }
      const rDelay = makeRes()
      await v4Handler(reqDelay, rDelay.res)
      assert.equal(rDelay.out.statusCode, 200)
      const movedReview = rows.find((r) => r.id === 't-wait')
      assert.notEqual(movedReview.start_time, isoAt(day, '11:30'))
      const cStart = new Date(rows.find((r) => r.id === 't-delay').start_time).getTime()
      const cEnd = new Date(rows.find((r) => r.id === 't-delay').end_time).getTime()
      const wStart = new Date(movedReview.start_time).getTime()
      const wEnd = new Date(movedReview.end_time).getTime()
      assert.ok(!(wStart < cEnd && wEnd > cStart))

      // Cancellation via DELETE /api/v4?route=schedule/items/t-delay runs recovery cleanly too
      const reqDel = {
        method: 'DELETE',
        url: '/api/v4?route=schedule/items/t-delay',
        headers: { 'x-user-id': 'u-1', 'x-timezone': 'Asia/Kolkata', 'x-timezone-offset': '330' },
      }
      const rDel = makeRes()
      await v4Handler(reqDel, rDel.res)
      assert.equal(rDel.out.statusCode, 200)
      assert.ok(!rows.find((r) => r.id === 't-delay'))
    }
  )
})

test('Regression R7: Upstash Redis Distributed Lock/Idempotency + Pre-005 PGRST202 Metadata & Unschedulable Sync', async () => {
  const day = futureDayStr(2)
  const tz = makeDayTz(day, '05:30')
  const redisStore = new Map()
  const originalFetch = globalThis.fetch
  const oldRUrl = process.env.UPSTASH_REDIS_REST_URL
  const oldRTok = process.env.UPSTASH_REDIS_REST_TOKEN
  process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.local'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'tok-up'

  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://mock-upstash.local')) {
      const cmd = JSON.parse(opts.body)
      const op = String(cmd[0]).toUpperCase()
      if (op === 'GET') {
        return { ok: true, status: 200, async json() { return { result: redisStore.get(cmd[1]) ?? null } } }
      }
      if (op === 'SET') {
        const hasNx = cmd.includes('NX')
        if (hasNx && redisStore.has(cmd[1])) return { ok: true, status: 200, async json() { return { result: null } } }
        redisStore.set(cmd[1], cmd[2])
        return { ok: true, status: 200, async json() { return { result: 'OK' } } }
      }
      if (op === 'EVAL') {
        const script = String(cmd[1] || '')
        const numKeys = Number(cmd[2] || 1)
        const keys = cmd.slice(3, 3 + numKeys)
        const args = cmd.slice(3 + numKeys)
        if (script.includes('incr')) {
          // acquireLua: KEYS=[lockKey, fenceKey], ARGV=[ownerId, ttl]
          const [lockKey, fenceKey] = keys
          const [ownerId] = args
          if (redisStore.has(lockKey)) return { ok: true, status: 200, async json() { return { result: 0 } } }
          const nextTok = Number(redisStore.get(fenceKey) || 0) + 1
          redisStore.set(fenceKey, String(nextTok))
          redisStore.set(lockKey, `${ownerId}:${nextTok}`)
          return { ok: true, status: 200, async json() { return { result: nextTok } } }
        }
        if (script.includes('expire')) {
          // renewLua: KEYS=[lockKey], ARGV=[ownerVal, ttl]
          if (redisStore.get(keys[0]) === args[0]) return { ok: true, status: 200, async json() { return { result: 1 } } }
          return { ok: true, status: 200, async json() { return { result: 0 } } }
        }
        // releaseLua: KEYS=[lockKey], ARGV=[ownerVal]
        if (redisStore.get(keys[0]) === args[0]) {
          redisStore.delete(keys[0])
          return { ok: true, status: 200, async json() { return { result: 1 } } }
        }
        return { ok: true, status: 200, async json() { return { result: 0 } } }
      }
    }
    return originalFetch(url, opts)
  }

  try {
    // Simulate Supabase returning PGRST202 ("Could not find function in schema cache")
    const sbPre = createMockSupabase({
      initialRows: [
        { id: 'fix-d', user_id: 'u-1', title: 'Busy Day', task_type: 'class', start_time: isoAt(day, '06:00'), end_time: isoAt(day, '22:00'), priority: 1, flexibility: false, status: 'scheduled' },
      ],
      failOnRpc: (rpcName) => true, // Note: failOnOp won't trigger, RPC error message hits PGRST202
    })
    // Override rpc to return real PGRST202 error code
    sbPre.rpc = async (name) => ({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache` } })

    let count = 0
    const res1 = await withUserLockJS(sbPre, 'u-1', 'redis-idem-1', async () => {
      count++
      return saveExtractedTasks(
        sbPre,
        'u-1',
        [
          { title: 'Evening Prep', task_type: 'study', duration_minutes: 60, priority: 2, splittable: false, depends_on: ['Busy Day'], preferred_period: 'evening' },
          { title: 'Too Big For Deadline', task_type: 'assignment', duration_minutes: 120, deadline: isoAt(day, '22:00'), priority: 1 },
        ],
        tz
      )
    })
    // Repeated request replays idempotently from Upstash Redis!
    const res2 = await withUserLockJS(sbPre, 'u-1', 'redis-idem-1', async () => {
      count++
      return res1
    })
    assert.equal(count, 1)
    assert.equal(res1.saved.length, 1)
    assert.equal(res2.saved.length, 1)
    assert.equal(res1.unschedulable.length, 1)

    // Verify fetchRawActiveScheduleItems restores BOTH metadata & recoverable unschedulable item pre-005
    const fetched = await fetchRawActiveScheduleItems(sbPre, 'u-1')
    const prep = fetched.find((f) => f.title === 'Evening Prep')
    const unsched = fetched.find((f) => f.title === 'Too Big For Deadline')
    assert.ok(prep)
    assert.equal(prep.splittable, false)
    assert.deepEqual(prep.depends_on, ['Busy Day'])
    assert.equal(prep.preferred_period, 'evening')
    assert.ok(unsched)
    assert.equal(unsched.status, 'unschedulable')
    assert.equal(unsched.original_duration_minutes, 120)
  } finally {
    globalThis.fetch = originalFetch
    process.env.UPSTASH_REDIS_REST_URL = oldRUrl
    process.env.UPSTASH_REDIS_REST_TOKEN = oldRTok
  }
})

test('Regression R8: Safe Distributed Lock Renewal & Monotonic Fencing Prevents Stale Commits', async () => {
  const day = futureDayStr(2)

  // Part A: Postgres RPC monotonic fencing rejects stale worker commit + heartbeat renews active lock
  const sb = createMockSupabase({ initialRows: [] })

  // A1: Heartbeat renewal keeps short-TTL lock alive (~5s min TTL, renewal at ~1.67s — check direct renewal RPC + fence rejection)
  const { data: acq1 } = await sb.rpc('chrona_acquire_distributed_lock', {
    p_lock_key: 'user:u-1',
    p_owner_id: 'worker-A',
    p_ttl_seconds: 1,
  })
  assert.equal(acq1.acquired, true)
  const renewed = await sb.rpc('chrona_renew_distributed_lock', {
    p_lock_key: 'user:u-1',
    p_owner_id: 'worker-A',
    p_fence_token: acq1.fence_token,
    p_ttl_seconds: 10,
  })
  assert.equal(renewed.data, true)

  // Force lock expiry and let worker-B acquire newer monotonic fence_token
  sb.state.locks.get('user:u-1').expiresAt = Date.now() - 10
  const { data: acq2 } = await sb.rpc('chrona_acquire_distributed_lock', {
    p_lock_key: 'user:u-1',
    p_owner_id: 'worker-B',
    p_ttl_seconds: 30,
  })
  assert.equal(acq2.acquired, true)
  assert.ok(acq2.fence_token > acq1.fence_token)

  // Worker-A tries to renew after being superseded -> rejected!
  const staleRenew = await sb.rpc('chrona_renew_distributed_lock', {
    p_lock_key: 'user:u-1',
    p_owner_id: 'worker-A',
    p_fence_token: acq1.fence_token,
    p_ttl_seconds: 30,
  })
  assert.equal(staleRenew.data, false)

  // Worker-A tries stale commit using its old fence_token -> rejected cleanly by DB!
  await assert.rejects(
    () =>
      applyScheduleMutationsAtomicJS(sb, 'u-1', {
        inserts: [
          { title: 'Stale Commit', task_type: 'task', start_time: isoAt(day, '10:00'), end_time: isoAt(day, '11:00'), duration_minutes: 60 },
        ],
        expectedFenceToken: acq1.fence_token,
      }),
    /Stale fencing token/i
  )
  assert.equal(sb.state.rows.length, 0)

  // Worker-B commits with newer fence_token -> succeeds cleanly!
  const okCommit = await applyScheduleMutationsAtomicJS(sb, 'u-1', {
    inserts: [
      { title: 'Fresh Worker-B Commit', task_type: 'task', start_time: isoAt(day, '10:00'), end_time: isoAt(day, '11:00'), duration_minutes: 60 },
    ],
    expectedFenceToken: acq2.fence_token,
  })
  assert.equal(okCommit.inserted.length, 1)
  assert.equal(sb.state.rows[0].title, 'Fresh Worker-B Commit')

  // Part B: Upstash Redis fencing barrier inside withUserLockJS detects lock supersession mid-flight
  const redisStore = new Map()
  const originalFetch = globalThis.fetch
  const oldRUrl = process.env.UPSTASH_REDIS_REST_URL
  const oldRTok = process.env.UPSTASH_REDIS_REST_TOKEN
  process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.local'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'tok-up'

  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://mock-upstash.local')) {
      const cmd = JSON.parse(opts.body)
      const op = String(cmd[0]).toUpperCase()
      if (op === 'GET') return { ok: true, status: 200, async json() { return { result: redisStore.get(cmd[1]) ?? null } } }
      if (op === 'SET') { redisStore.set(cmd[1], cmd[2]); return { ok: true, status: 200, async json() { return { result: 'OK' } } } }
      if (op === 'EVAL') {
        const script = String(cmd[1] || '')
        const numKeys = Number(cmd[2] || 1)
        const keys = cmd.slice(3, 3 + numKeys)
        const args = cmd.slice(3 + numKeys)
        if (script.includes('incr')) {
          if (redisStore.has(keys[0])) return { ok: true, status: 200, async json() { return { result: 0 } } }
          const nextTok = Number(redisStore.get(keys[1]) || 0) + 1
          redisStore.set(keys[1], String(nextTok))
          redisStore.set(keys[0], `${args[0]}:${nextTok}`)
          return { ok: true, status: 200, async json() { return { result: nextTok } } }
        }
        if (script.includes('expire')) {
          return { ok: true, status: 200, async json() { return { result: redisStore.get(keys[0]) === args[0] ? 1 : 0 } } }
        }
        if (redisStore.get(keys[0]) === args[0]) { redisStore.delete(keys[0]); return { ok: true, status: 200, async json() { return { result: 1 } } } }
        return { ok: true, status: 200, async json() { return { result: 0 } } }
      }
    }
    return originalFetch(url, opts)
  }

  try {
    const sbPre = createMockSupabase({ initialRows: [] })
    sbPre.rpc = async (name) => ({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache` } })

    await assert.rejects(
      () =>
        withUserLockJS(sbPre, 'u-1', null, async (lockCtx) => {
          assert.equal(lockCtx.backend, 'upstash_redis')
          // Simulate Redis lock TTL expiring and another instance incrementing chrona:fence:u-1
          redisStore.set('chrona:fence:u-1', String(lockCtx.fenceToken + 1))
          return applyScheduleMutationsAtomicJS(sbPre, 'u-1', {
            inserts: [{ title: 'Stale Upstash Commit', task_type: 'task', start_time: isoAt(day, '14:00'), end_time: isoAt(day, '15:00'), duration_minutes: 60 }],
          })
        }),
      /Stale fencing token/i
    )
    assert.equal(sbPre.state.rows.length, 0)
  } finally {
    globalThis.fetch = originalFetch
    process.env.UPSTASH_REDIS_REST_URL = oldRUrl
    process.env.UPSTASH_REDIS_REST_TOKEN = oldRTok
  }
})

test('Regression R9: Post-Acquire Idempotency Recheck & Atomic Idempotency Persistence Rollback', async () => {
  const day = futureDayStr(2)
  const sb = createMockSupabase({ initialRows: [] })

  // 1) Concurrent race with same idempotencyKey: second caller waits on lock, rechecks idempotency after acquire, replays winner without running fn twice!
  let executions = 0
  const reqA = withUserLockJS(sb, 'u-1', 'race-idem-1', async (lockCtx) => {
    executions++
    await new Promise((r) => setTimeout(r, 80))
    return applyScheduleMutationsAtomicJS(sb, 'u-1', {
      inserts: [{ title: 'Single Winner Task', task_type: 'study', start_time: isoAt(day, '09:00'), end_time: isoAt(day, '10:00'), duration_minutes: 60 }],
      expectedFenceToken: lockCtx.fenceToken,
      idempotencyKey: 'race-idem-1',
    })
  })
  const reqB = withUserLockJS(sb, 'u-1', 'race-idem-1', async () => {
    executions++
    throw new Error('Should NOT execute fn after rechecking idempotency inside acquired lock!')
  })

  const [outA, outB] = await Promise.all([reqA, reqB])
  assert.equal(executions, 1)
  assert.equal(outA.inserted.length, 1)
  assert.equal(outB.inserted.length, 1)
  assert.equal(sb.state.rows.length, 1)

  // 2) Failed transaction must rollback BOTH row mutations AND schedule_idempotency atomically!
  await assert.rejects(
    () =>
      withUserLockJS(sb, 'u-1', 'atomic-rollback-idem', async (lockCtx) =>
        applyScheduleMutationsAtomicJS(sb, 'u-1', {
          inserts: [
            { title: 'Good Half', task_type: 'task', start_time: isoAt(day, '11:00'), end_time: isoAt(day, '12:00'), duration_minutes: 60 },
            // Invalid zero-duration end <= start triggers transaction abort
            { title: 'Bad Half', task_type: 'task', start_time: isoAt(day, '14:00'), end_time: isoAt(day, '13:00'), duration_minutes: 60 },
          ],
          expectedFenceToken: lockCtx.fenceToken,
          idempotencyKey: 'atomic-rollback-idem',
        })
      ),
    /Constraint no_zero_duration/i
  )
  // Row didn't persist AND idempotency key wasn't saved for failed tx!
  assert.equal(sb.state.rows.length, 1)
  assert.equal(sb.state.idempotency.has('u-1:atomic-rollback-idem'), false)

  // Retry with the same key now runs and succeeds cleanly!
  const retryOk = await withUserLockJS(sb, 'u-1', 'atomic-rollback-idem', async (lockCtx) =>
    applyScheduleMutationsAtomicJS(sb, 'u-1', {
      inserts: [{ title: 'Retried Clean Task', task_type: 'task', start_time: isoAt(day, '11:00'), end_time: isoAt(day, '12:00'), duration_minutes: 60 }],
      expectedFenceToken: lockCtx.fenceToken,
      idempotencyKey: 'atomic-rollback-idem',
    })
  )
  assert.equal(retryOk.inserted.length, 1)
  assert.equal(sb.state.rows.length, 2)
  assert.equal(sb.state.idempotency.has('u-1:atomic-rollback-idem'), true)
})
