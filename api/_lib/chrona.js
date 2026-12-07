import { createClient } from '@supabase/supabase-js'
import { GoogleGenerativeAI } from '@google/generative-ai'
import {
  parseIsoMs,
  isFixedCommitmentJS,
  requiredGapMinutesBetween,
  buildWorkingWindowsJS,
  detectFixedConflictsJS,
  validatePlanJS,
  scheduleBatchEDFJS,
  runCronosAdaptiveRepairJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
  toDbScheduleRow,
  toDbSchedulePatch,
  findBestWindowForDuration,
  localDateStrFromMs,
  getActiveLockContext,
} from './scheduler.js'
import {
  parseRecurrenceRuleFromNL,
  detectRecurrenceScope,
  parseVacationRange,
  expandSeriesOccurrences,
  buildSeriesMaterializedInserts,
  mergeProjectedOccurrences,
  detectLongTermRecurrenceConflicts,
  fetchRecurrenceSeriesJS,
  upsertRecurrenceSeriesJS,
  deleteAllRecurrenceSeriesJS,
  recordSeriesOccurrenceExceptionJS,
  matchRecurrenceSeries,
  buildScopedSeriesPlan,
  formatRecurrenceSummary,
  newSeriesId,
  addDaysYmd,
  isoToLocalYmd,
  projectSeriesIntoHorizon,
  ensureRollingWindowMaterializedJS,
  makeSeriesUpsertOp,
  makeSeriesExceptionOp,
  makeSeriesDeleteOp,
} from './recurrence.js'

export {
  isFixedCommitmentJS,
  buildWorkingWindowsJS,
  detectFixedConflictsJS,
  validatePlanJS,
  scheduleBatchEDFJS,
  runCronosAdaptiveRepairJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
  toDbScheduleRow,
  toDbSchedulePatch,
  parseRecurrenceRuleFromNL,
  detectRecurrenceScope,
  parseVacationRange,
  expandSeriesOccurrences,
  buildSeriesMaterializedInserts,
  mergeProjectedOccurrences,
  detectLongTermRecurrenceConflicts,
  fetchRecurrenceSeriesJS,
  upsertRecurrenceSeriesJS,
  deleteAllRecurrenceSeriesJS,
  recordSeriesOccurrenceExceptionJS,
  matchRecurrenceSeries,
  buildScopedSeriesPlan,
  formatRecurrenceSummary,
  newSeriesId,
  addDaysYmd,
  isoToLocalYmd,
  projectSeriesIntoHorizon,
  ensureRollingWindowMaterializedJS,
  makeSeriesUpsertOp,
  makeSeriesExceptionOp,
  makeSeriesDeleteOp,
}

export const DEFAULT_USER_ID = '00000000-0000-0000-0000-000000000001'

const GEMINI_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
]

export function getSupabase() {
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY
  if (!url || !key) return null
  try {
    return createClient(url, key)
  } catch (e) {
    console.warn('Could not initialize Supabase:', e.message)
    return null
  }
}

export function setCors(res, methods = 'GET, POST, PATCH, DELETE, OPTIONS') {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', methods)
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-User-ID, X-Timezone, X-Timezone-Offset'
  )
}

export function getUserId(req) {
  return req.headers['x-user-id'] || DEFAULT_USER_ID
}

export async function resolveUserId(req, res, requireAuth = false) {
  const authHeader = String(req.headers['authorization'] || '').trim()
  const headerUid = String(req.headers['x-user-id'] || '').trim()

  if (authHeader) {
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      res.status(401).json({ detail: 'Invalid Authorization header format' })
      return null
    }
    const token = authHeader.split(' ', 2)[1].trim()
    const supabase = getSupabase()
    if (!supabase) {
      res.status(500).json({ detail: 'Supabase not configured' })
      return null
    }
    try {
      const { data, error } = await supabase.auth.getUser(token)
      if (error || !data?.user?.id) {
        res.status(401).json({ detail: 'Invalid or expired authentication token' })
        return null
      }
      const tokenUid = data.user.id
      if (headerUid && headerUid !== tokenUid) {
        res.status(403).json({ detail: 'Access denied: user ID mismatch' })
        return null
      }
      return tokenUid
    } catch {
      res.status(401).json({ detail: 'Token verification failed' })
      return null
    }
  }

  if (requireAuth) {
    res.status(401).json({ detail: 'Authentication required. Please log in.' })
    return null
  }
  return headerUid || DEFAULT_USER_ID
}

export function getTimezoneContext(req, body = null) {
  const tzName =
    (body && body.timezone) ||
    req.headers['x-timezone'] ||
    'Asia/Kolkata'

  let offsetMinutes = null
  const now = new Date()
  let ianaOffset = null
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tzName,
      timeZoneName: 'shortOffset',
    }).formatToParts(now)
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value || ''
    const m = tzPart.match(/GMT(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/)
    if (m) {
      if (!m[1]) ianaOffset = 0
      else {
        const sign = m[1] === '-' ? -1 : 1
        ianaOffset = sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10))
      }
    }
  } catch {}

  const rawOffset = (body && body.timezone_offset) || req.headers['x-timezone-offset']
  if (rawOffset !== undefined && rawOffset !== null && rawOffset !== '') {
    const parsed = Number(rawOffset)
    if (!Number.isNaN(parsed) && Math.abs(parsed) <= 840) {
      // Guard against inverted JS Date.getTimezoneOffset() sign when an IANA zone is explicitly given
      offsetMinutes = ianaOffset !== null && parsed !== 0 && parsed === -ianaOffset ? ianaOffset : parsed
    }
  }
  if (offsetMinutes === null) offsetMinutes = ianaOffset !== null ? ianaOffset : 330

  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMinutes)
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0')
  const mm = String(absMin % 60).padStart(2, '0')
  const offsetStr = `${sign}${hh}:${mm}`

  const localMs = now.getTime() + offsetMinutes * 60 * 1000
  const localDate = new Date(localMs)
  const localIso = localDate.toISOString().slice(0, 19) + offsetStr
  const localDateStr = localDate.toISOString().slice(0, 10)
  const weekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][
    localDate.getUTCDay()
  ]

  return {
    tzName,
    offsetMinutes,
    offsetStr,
    now,
    localDateStr,
    localIso,
    weekday,
    nowDisplay: `${localDateStr} (${weekday}) ${localDate.toISOString().slice(11, 16)} ${offsetStr}`,
  }
}

function stripJsonFences(text) {
  let clean = (text || '').trim()
  if (clean.startsWith('```')) {
    clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  }
  return clean.trim()
}

export async function callGemini({ parts, jsonMode = false, perModelTimeoutMs = 15000 }) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim()
  const errors = []

  if (apiKey) {
    const genAI = new GoogleGenerativeAI(apiKey)
    for (const modelName of GEMINI_MODELS) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            responseMimeType: jsonMode ? 'application/json' : 'text/plain',
            temperature: 0.15,
            maxOutputTokens: 4096,
          },
        })

        let tid
        let result
        try {
          result = await Promise.race([
            model.generateContent(parts),
            new Promise((_, reject) => {
              tid = setTimeout(() => reject(new Error(`${modelName} timeout`)), perModelTimeoutMs)
              if (typeof tid.unref === 'function') tid.unref()
            }),
          ])
        } finally {
          clearTimeout(tid)
        }

        const text = result?.response?.text?.() || ''
        if (!text.trim()) {
          errors.push(`${modelName}: empty response`)
          continue
        }

        if (jsonMode) {
          return JSON.parse(stripJsonFences(text))
        }
        return text.trim()
      } catch (err) {
        errors.push(`${modelName}: ${err.message}`)
      }
    }
  } else {
    errors.push('GEMINI_API_KEY not set')
  }

  // Groq text fallback if Gemini fails or quota exhausted
  const groqKey = (process.env.GROQ_API_KEY || process.env.GROQ_KEY_CHAT || '').trim()
  const textOnly = Array.isArray(parts) && parts.every((p) => typeof p?.text === 'string')
  if (groqKey && textOnly) {
    try {
      const promptText = parts.map((p) => p.text).join('\n\n')
      const gResp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: promptText }],
          temperature: 0.2,
          max_tokens: 4096,
          ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
      })
      if (gResp.ok) {
        const gData = await gResp.json()
        const content = gData?.choices?.[0]?.message?.content?.trim() || ''
        if (content) {
          return jsonMode ? JSON.parse(stripJsonFences(content)) : content
        }
      }
    } catch (gErr) {
      errors.push(`groq: ${gErr.message}`)
    }
  }

  throw new Error(`AI request failed (${errors.slice(-2).join(' | ')})`)
}

export async function fetchRawActiveScheduleItems(supabase, userId) {
  if (!supabase) return []
  try {
    const [{ data, error }, meta] = await Promise.all([
      supabase
        .from('schedule_items')
        .select('*')
        .eq('user_id', userId)
        .neq('status', 'cancelled')
        .order('start_time', { ascending: true }),
      getUserMeta(supabase, userId).catch(() => ({})),
    ])
    const schedMetaMap = meta?.task_sched_meta || {}
    const tableRows = !error && Array.isArray(data)
      ? data.map((row) => enrichScheduleItem({ ...(schedMetaMap[row.id] || {}), ...row }))
      : []

    const existingIds = new Set(tableRows.map((r) => r.id))
    const metaUnsched = Array.isArray(meta?.unschedulable_items)
      ? meta.unschedulable_items
          .filter((u) => u && u.id && !existingIds.has(u.id) && u.status !== 'cancelled')
          .map((u) => enrichScheduleItem(u))
      : []

    return [...tableRows, ...metaUnsched]
  } catch (err) {
    console.warn('fetchRawActiveScheduleItems error:', err.message)
    return []
  }
}

export async function fetchActiveScheduleItems(supabase, userId, offsetMinutes = 330) {
  const raw = await fetchRawActiveScheduleItems(supabase, userId)
  return deduplicateScheduleItems(raw, offsetMinutes)
}

function formatItemForPrompt(item, tzCtx) {
  let when = 'Unscheduled / Flexible'
  if (item.start_time) {
    const sMs = new Date(item.start_time).getTime()
    const eMs = item.end_time ? new Date(item.end_time).getTime() : NaN
    if (!Number.isNaN(sMs)) {
      const sLoc = new Date(sMs + tzCtx.offsetMinutes * 60000).toISOString().slice(0, 16).replace('T', ' ')
      const dayIdx = new Date(sMs + tzCtx.offsetMinutes * 60000).getUTCDay()
      const dayName = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dayIdx]
      const eStr = !Number.isNaN(eMs)
        ? new Date(eMs + tzCtx.offsetMinutes * 60000).toISOString().slice(11, 16)
        : ''
      when = `${sLoc}${eStr ? `-${eStr}` : ''} (${dayName})`
    }
  }
  return `- id="${item.id}" | title="${item.title}" | type=${item.task_type || 'task'} | status=${item.status || 'scheduled'} | when=${when} | duration=${item.duration_minutes || 60}m | movability=${item.movability || 'fluid'}`
}

export function buildChatAgentPrompt(tzCtx, existingItems = [], userMessage = '', history = [], seriesList = []) {
  const scheduleLines =
    existingItems.length > 0
      ? existingItems.map((it) => formatItemForPrompt(it, tzCtx)).join('\n')
      : '(Schedule is currently empty)'

  const seriesLines =
    Array.isArray(seriesList) && seriesList.length > 0
      ? seriesList
          .filter((s) => s && s.status !== 'cancelled')
          .map(
            (s) =>
              `- series_id="${s.id}" | title="${s.title}" | cadence="${formatRecurrenceSummary(s)}" | time=${s.local_start_time || 'flexible'} | dur=${s.duration_minutes}m | start=${s.start_date} | end=${s.end_date || 'indefinite'} | movability=${s.movability || (s.flexibility === false ? 'immovable' : 'fluid')}`
          )
          .join('\n')
      : '(No active recurring series)'

  const historyLines =
    Array.isArray(history) && history.length > 0
      ? history
          .slice(-6)
          .map((h) => `${h.role === 'user' ? 'User' : 'Chrona'}: ${String(h.content || '').slice(0, 300)}`)
          .join('\n')
      : ''

  return `You are Chrona, an intelligent AI time-management copilot with FULL control over the user's schedule and recurring routines.

Current user local date & time: ${tzCtx.nowDisplay} (Timezone: ${tzCtx.tzName}, offset ${tzCtx.offsetStr})

CURRENT SCHEDULE ITEMS IN DATABASE:
${scheduleLines}

ACTIVE RECURRING SERIES RULES:
${seriesLines}

${historyLines ? `RECENT CONVERSATION:\n${historyLines}\n` : ''}USER MESSAGE:
${userMessage}

You can perform ANY schedule or recurring routine request:
1. ADD new one-off OR recurring task(s)/commitment(s) -> put them in "tasks". For recurring routines (daily, weekdays, Mon/Wed/Fri, alternate days, weekly, monthly, custom intervals, finite like "for 3 months" / "for 10 sessions", or indefinite), set "recurrence" / "recurrence_rule" (and keep "start_time"/"end_time" on the first date if clock time was stated). NEVER unroll dozens of dates into "tasks" manually — put ONE entry with its recurrence rule!
2. MODIFY / RESCHEDULE / SKIP / CANCEL recurring or one-off commitments -> put operation in "operations":
   - If targeting a recurring series, set "target_series_id", "match_title", and "scope":
     * "this_only": temporary disruption, today only, or skipping one session (default unless permanent routine change is explicitly asked!).
     * "this_and_future": changing routine from a given date onward ("from Monday onwards", "starting next week"). Set "effective_date": "YYYY-MM-DD".
     * "entire_series": permanent routine change or cancelling entire series ("permanently move gym to 7pm", "cancel entire daily course").
   - For vacations / breaks ("on vacation Dec 20 to Dec 28", "pause routines next week") -> emit "op": "vacation", "vacation_start": "YYYY-MM-DD", "vacation_end": "YYYY-MM-DD".
   - For missed sessions -> emit "op": "missed", "target_series_id" / "target_id", "effective_date": "YYYY-MM-DD".
3. CLEAR A DATE / WEEK / MONTH / ENTIRE SCHEDULE -> put "clear_range" (with "range_start" and "range_end" ISO datetimes with offset ${tzCtx.offsetStr}) or "clear_all" in "operations".
4. MARK COMPLETE -> put "complete" operation in "operations".
5. ANSWER QUESTIONS -> leave "operations": [] and "tasks": [] and answer accurately from CURRENT SCHEDULE ITEMS & ACTIVE RECURRING SERIES above.

Return ONLY valid JSON with this exact structure:
{
  "message": "Clear, concise reply confirming exact actions taken or answering the user's question.",
  "operations": [
    {
      "op": "reschedule|update|cancel|delete|complete|delay|skip|missed|vacation|clear_range|clear_all",
      "target_id": "exact UUID from CURRENT SCHEDULE ITEMS if targeting a specific item, else null",
      "target_series_id": "exact UUID from ACTIVE RECURRING SERIES RULES if targeting a series, else null",
      "scope": "this_only|this_and_future|entire_series|null",
      "effective_date": "optional YYYY-MM-DD date",
      "match_title": "optional title/keyword to match when target_id is null",
      "match_date": "optional YYYY-MM-DD local date",
      "all_matching": false,
      "vacation_start": "optional YYYY-MM-DD",
      "vacation_end": "optional YYYY-MM-DD",
      "vacation_reason": "optional string",
      "new_recurrence": "optional new cadence if changing routine pattern (e.g. 'daily', 'weekdays')",
      "range_start": "ISO datetime with offset ${tzCtx.offsetStr} (for clear_range only, else null)",
      "range_end": "ISO datetime with offset ${tzCtx.offsetStr} (for clear_range only, else null)",
      "updates": {
        "title": "optional new/preserved title",
        "start_time": "optional new ISO datetime with offset ${tzCtx.offsetStr}",
        "end_time": "optional new ISO datetime with offset ${tzCtx.offsetStr}",
        "deadline": "optional new ISO deadline datetime with offset ${tzCtx.offsetStr}",
        "actual_end": "optional ISO datetime if completed early/late",
        "delay_minutes": 0,
        "duration_minutes": 60,
        "priority": 2,
        "movability": "immovable|negotiable|fluid",
        "completion_note": "optional note"
      }
    }
  ],
  "tasks": [
    {
      "title": "ONLY brand-new tasks or recurring commitments to add",
      "category": "exam|quiz|assignment|class|meeting|study|workout|family|social|appointment|personal|reminder|project|other",
      "task_type": "exam|quiz|assignment|class|meeting|study|workout|family|social|appointment|task",
      "venue": "string or null",
      "start_time": "ISO 8601 datetime with offset ${tzCtx.offsetStr} (first occurrence) or null if flexible",
      "end_time": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null",
      "deadline": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null",
      "duration_minutes": 60,
      "priority": 2,
      "movability": "immovable|negotiable|fluid",
      "splittable": true,
      "depends_on": ["optional prerequisite task title or id"],
      "preferred_period": "morning|afternoon|evening|null",
      "recurrence": "none|daily|weekdays|selected_days|alternate_days|weekly|monthly|custom",
      "recurrence_text": "exact phrase if recurring (e.g. 'daily for 3 months', 'every alternate day 5-6pm', 'weekdays 9am-4pm')",
      "recurrence_rule": {
        "frequency": "daily|weekdays|selected_days|alternate_days|weekly|monthly|custom",
        "interval_value": 1,
        "interval_unit": "day|week|month",
        "by_days": [1, 3, 5],
        "by_month_day": null,
        "start_date": "YYYY-MM-DD",
        "end_date": "YYYY-MM-DD or null if indefinite",
        "max_occurrences": null
      },
      "transition_reason": "short buffer note or null"
    }
  ],
  "clarification_needed": null
}

Critical Rules:
- RECURRING TASKS: NEVER expand recurring tasks into dozens of individual entries in "tasks"; emit ONE task entry with "recurrence" / "recurrence_rule" (0=Sun, 1=Mon..6=Sat for by_days). Fixed classes/timetables use "movability": "immovable"; flexible study/workouts use "fluid" or "negotiable".
- MULTI-TASK EXTRACTION: Extract EVERY separate one-off or recurring commitment separately inside "tasks".
- CONSTRAINTS & DEPENDENCIES: Extract explicit deadlines into "deadline", set "depends_on" when ordered, and set "splittable": false only when uninterrupted/in one sitting.
- Always use timezone offset ${tzCtx.offsetStr} on all ISO datetimes.`
}

function itemLocalDate(item, offsetMinutes) {
  if (!item?.start_time) return null
  const ms = new Date(item.start_time).getTime()
  if (Number.isNaN(ms)) return null
  return new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 10)
}

function findOperationTargets(op, workingItems, offsetMinutes) {
  if (op.target_id) {
    const exact = workingItems.find((it) => it.id === op.target_id)
    if (exact) {
      // Include any duplicate sibling rows of the same task so no ghost copy remains
      const siblings = workingItems.filter(
        (it) =>
          it.id !== exact.id &&
          it.status !== 'cancelled' &&
          isDuplicateCandidate(it, exact.title, exact.start_time, !!exact.start_time, offsetMinutes)
      )
      return [exact, ...siblings]
    }
  }

  const matchDate = (op.match_date || '').trim()
  const matchTitle = (op.match_title || '').trim().toLowerCase()

  let candidates = workingItems.filter((it) => it.status !== 'cancelled')
  if (matchDate) {
    candidates = candidates.filter((it) => itemLocalDate(it, offsetMinutes) === matchDate)
  }
  if (matchTitle) {
    const tokB = coreTitleTokens(matchTitle)
    const filtered = candidates.filter((it) => {
      const tLow = (it.title || '').toLowerCase()
      const typeLow = (it.task_type || '').toLowerCase()
      if (tLow.includes(matchTitle) || matchTitle.includes(tLow) || typeLow === matchTitle) {
        return true
      }
      const tokA = coreTitleTokens(it.title)
      return tokB.some((t) => tokA.includes(t))
    })
    candidates = filtered
  }

  if (op.all_matching) return candidates
  if (candidates.length === 0) return []
  const primary = candidates[0]
  const siblings = candidates
    .slice(1)
    .filter((it) =>
      isDuplicateCandidate(it, primary.title, primary.start_time, !!primary.start_time, offsetMinutes)
    )
  return [primary, ...siblings]
}

async function deleteRowsFromSupabase(supabase, userId, ids) {
  if (!supabase || !ids || ids.length === 0) return
  const { error } = await supabase
    .from('schedule_items')
    .delete()
    .eq('user_id', userId)
    .in('id', ids)
  if (error) {
    // Fallback to soft-cancel if a foreign-key constraint (e.g. behavior_events) blocks hard delete
    console.warn('Hard delete failed, falling back to status=cancelled:', error.message)
    const { error: updErr } = await supabase
      .from('schedule_items')
      .update({ status: 'cancelled' })
      .eq('user_id', userId)
      .in('id', ids)
    if (updErr) {
      throw new Error(`Failed to remove schedule items: ${updErr.message}`)
    }
  }
}

/**
 * Pure in-memory staging for schedule operations. Produces staged deletes,
 * updates, resulting working items, and Cronos recovery triggers without mutating DB.
 */
export function stageScheduleOperations(operations, existingItems, tzCtx, userPrefs = {}) {
  const updatedTasks = []
  const cancelledTasks = []
  const completedTasks = []
  const deleteIds = new Set()
  const stagedUpdates = new Map()
  let workingItems = [...(existingItems || [])]

  const triggers = {
    hasDelay: false,
    hasCancellation: false,
    hasEarlyCompletion: false,
    hasDeadlineChange: false,
    hasMove: false,
    delayedItems: [],
    freedWindows: [],
  }

  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      updatedTasks,
      cancelledTasks,
      completedTasks,
      deleteIds: [],
      stagedUpdates,
      workingItems,
      triggers,
    }
  }

  const upsertStagedUpdate = (id, patch) => {
    const prev = stagedUpdates.get(id) || {}
    stagedUpdates.set(id, { ...prev, ...patch })
  }

  for (const op of operations) {
    const kind = String(op?.op || '').toLowerCase()
    if (!kind) continue

    if (kind === 'clear_all') {
      const targets = workingItems.filter((it) => it.status !== 'cancelled')
      for (const t of targets) {
        if (t.id) {
          deleteIds.add(t.id)
          stagedUpdates.delete(t.id)
        }
      }
      cancelledTasks.push(...targets)
      workingItems = []
      triggers.hasCancellation = triggers.hasCancellation || targets.length > 0
      continue
    }

    if (kind === 'clear_range') {
      const rStartIso = normalizeIso(op.range_start, tzCtx.offsetStr)
      const rEndIso = normalizeIso(op.range_end, tzCtx.offsetStr)
      if (!rStartIso || !rEndIso) continue
      const rStartMs = new Date(rStartIso).getTime()
      const rEndMs = new Date(rEndIso).getTime()

      const targets = workingItems.filter((it) => {
        const refTime = it.start_time || it.deadline
        if (!refTime) return false
        const ms = new Date(refTime).getTime()
        return !Number.isNaN(ms) && ms >= rStartMs && ms <= rEndMs
      })

      const removedIds = new Set()
      for (const t of targets) {
        if (t.id) {
          deleteIds.add(t.id)
          stagedUpdates.delete(t.id)
          removedIds.add(t.id)
        }
      }
      cancelledTasks.push(...targets)
      workingItems = workingItems.filter((it) => !removedIds.has(it.id))
      if (targets.length > 0) triggers.hasCancellation = true
      continue
    }

    const targets = findOperationTargets(op, workingItems, tzCtx.offsetMinutes)
    if (targets.length === 0) continue

    if (kind === 'cancel' || kind === 'delete') {
      const removedIds = new Set()
      for (const t of targets) {
        if (t.id) {
          deleteIds.add(t.id)
          stagedUpdates.delete(t.id)
          removedIds.add(t.id)
        }
        if (t.start_time && t.end_time) {
          triggers.freedWindows.push({ start: t.start_time, end: t.end_time })
        }
      }
      cancelledTasks.push(...targets)
      workingItems = workingItems.filter((it) => !removedIds.has(it.id))
      triggers.hasCancellation = true
      continue
    }

    if (kind === 'complete') {
      const u = op.updates || {}
      const nowIso = normalizeIso(u.actual_end, tzCtx.offsetStr) || new Date().toISOString()
      const actualEndMs = new Date(nowIso).getTime()
      for (const t of targets) {
        const patch = toDbSchedulePatch({
          status: 'completed',
          actual_end: nowIso,
          remaining_duration_minutes: 0,
          completion_note: u.completion_note || t.completion_note || null,
        })
        if (t.id) upsertStagedUpdate(t.id, patch)
        const schedEndMs = t.end_time ? new Date(t.end_time).getTime() : NaN
        if (!Number.isNaN(schedEndMs) && !Number.isNaN(actualEndMs) && schedEndMs - actualEndMs >= 15 * 60000) {
          triggers.hasEarlyCompletion = true
          triggers.freedWindows.push({ start: nowIso, end: new Date(schedEndMs).toISOString() })
        }
        const doneItem = enrichScheduleItem({ ...t, ...patch })
        completedTasks.push(doneItem)
        workingItems = workingItems.map((it) => (it.id === t.id ? doneItem : it))
      }
      continue
    }

    if (kind === 'reschedule' || kind === 'update' || kind === 'move' || kind === 'delay') {
      const u = op.updates || {}
      const primary = targets[0]
      const duplicateSiblings = targets.slice(1)
      if (duplicateSiblings.length > 0) {
        const dupSet = new Set()
        for (const d of duplicateSiblings) {
          if (d.id) {
            deleteIds.add(d.id)
            stagedUpdates.delete(d.id)
            dupSet.add(d.id)
          }
        }
        workingItems = workingItems.filter((it) => !dupSet.has(it.id))
      }

      const target = primary
      const origDurMin = Math.max(
        15,
        Number(target.original_duration_minutes || target.duration_minutes) || 60
      )
      const durMin = Math.max(
        15,
        Math.min(720, Number(u.duration_minutes || target.duration_minutes || origDurMin) || 60)
      )
      let newStartIso = normalizeIso(u.start_time, tzCtx.offsetStr)
      let newEndIso = normalizeIso(u.end_time, tzCtx.offsetStr)
      const newDeadlineIso = u.deadline !== undefined ? normalizeIso(u.deadline, tzCtx.offsetStr) : target.deadline
      const delayMin = Number(u.delay_minutes || 0)

      if ((kind === 'delay' || delayMin > 0) && !newStartIso && target.start_time) {
        const shiftMin = delayMin > 0 ? delayMin : 30
        const sMs = new Date(target.start_time).getTime()
        const eMs = target.end_time ? new Date(target.end_time).getTime() : sMs + durMin * 60000
        if (!Number.isNaN(sMs)) {
          newStartIso = new Date(sMs + shiftMin * 60000).toISOString()
          newEndIso = new Date(eMs + shiftMin * 60000).toISOString()
          triggers.hasDelay = true
          triggers.delayedItems.push(target.id || target.title)
        }
      }

      if (!newStartIso && kind === 'reschedule') {
        const others = workingItems.filter((it) => it.id !== target.id)
        const oldMs = target.start_time ? new Date(target.start_time).getTime() : null
        const slot = findNextOpenSlot(durMin, others, tzCtx, oldMs, userPrefs, newDeadlineIso)
        if (slot?.startIso) {
          newStartIso = slot.startIso
          newEndIso = slot.endIso
        } else {
          // Leave existing start/end intact for Cronos recovery/unschedulable marking
          triggers.hasMove = true
        }
      }

      if (newStartIso && (!newEndIso || new Date(newEndIso).getTime() <= new Date(newStartIso).getTime())) {
        newEndIso = new Date(new Date(newStartIso).getTime() + durMin * 60000).toISOString()
      }

      const finalStartIso = newStartIso || target.start_time
      const finalEndIso = newEndIso || target.end_time
      if (finalStartIso && finalEndIso && new Date(finalEndIso) <= new Date(finalStartIso)) {
        throw new Error(`Invalid time range for '${target.title}': end_time must be after start_time.`)
      }

      const isMoveOrReschedule = kind === 'reschedule' || kind === 'move' || kind === 'delay' || Boolean(newStartIso)
      if (isMoveOrReschedule) triggers.hasMove = true
      if (delayMin > 0 || kind === 'delay' || (finalStartIso && target.start_time && new Date(finalStartIso) > new Date(target.start_time))) {
        triggers.hasDelay = true
      }
      if (u.deadline !== undefined && newDeadlineIso !== target.deadline) {
        triggers.hasDeadlineChange = true
      }

      const patch = toDbSchedulePatch({
        status: u.status || (isMoveOrReschedule ? 'rescheduled' : target.status || 'scheduled'),
        title: u.title && u.title.trim() ? u.title.trim() : undefined,
        start_time: newStartIso || undefined,
        end_time: newEndIso || undefined,
        deadline: u.deadline !== undefined ? newDeadlineIso : undefined,
        priority: u.priority !== undefined ? Math.max(1, Math.min(4, Number(u.priority) || 3)) : undefined,
        flexibility: u.movability ? u.movability !== 'immovable' : undefined,
        duration_minutes: durMin,
        original_duration_minutes: origDurMin,
        remaining_duration_minutes: durMin,
        completion_note:
          u.completion_note !== undefined
            ? u.completion_note
            : kind === 'delay' || delayMin > 0
            ? `Delayed (${delayMin || 30}m)`
            : isMoveOrReschedule
            ? 'Rescheduled via Chrona AI'
            : undefined,
      })

      if (target.id) upsertStagedUpdate(target.id, patch)
      const updatedRow = enrichScheduleItem({
        ...target,
        ...patch,
        movability: u.movability || target.movability,
        auto_rescheduled: kind === 'reschedule',
      })
      updatedTasks.push(updatedRow)
      workingItems = workingItems.map((it) => (it.id === target.id ? updatedRow : it))
    }
  }

  return {
    updatedTasks,
    cancelledTasks,
    completedTasks,
    deleteIds: [...deleteIds],
    stagedUpdates,
    workingItems,
    triggers,
  }
}

export async function executeScheduleOperations(supabase, userId, operations, existingItems, tzCtx, options = {}) {
  const userPrefs =
    options.userPrefs || (supabase ? await getUserMeta(supabase, userId).catch(() => ({})) : {})
  const staged = stageScheduleOperations(operations, existingItems, tzCtx, userPrefs)

  if (options.stageOnly) {
    return staged
  }

  if (staged.deleteIds.length === 0 && staged.stagedUpdates.size === 0) {
    return staged
  }

  // Run Cronos recovery + complete-plan validation BEFORE committing any change to Postgres!
  const recovery = runCronosAdaptiveRepairJS({
    allItems: staged.workingItems,
    disruptionItem: hasAnyOverlapJS(staged.workingItems),
    userPrefs,
    tzCtx,
    triggerContext: {
      type: staged.triggers.hasDelay
        ? 'delay'
        : staged.triggers.hasDeadlineChange
        ? 'deadline_change'
        : staged.triggers.hasCancellation
        ? 'cancellation'
        : staged.triggers.hasEarlyCompletion
        ? 'early_completion'
        : 'manual_reschedule',
      freedWindow: staged.triggers.freedWindows[0] || null,
    },
  })

  if (recovery.validation && recovery.validation.flex_valid === false) {
    throw new Error(`Constraint validation failed: ${(recovery.validation.errors || []).join('; ')}`)
  }

  for (const ch of recovery.changes || []) {
    if (!ch.task_id) continue
    const prev = staged.stagedUpdates.get(ch.task_id) || {}
    staged.stagedUpdates.set(
      ch.task_id,
      toDbSchedulePatch({
        ...prev,
        ...(ch.is_split ? { title: ch.title } : {}),
        start_time: ch.new_start,
        end_time: ch.new_end,
        status: ch.status || (ch.unschedulable ? 'unschedulable' : 'rescheduled'),
        duration_minutes: ch.duration_minutes,
        original_duration_minutes: ch.original_duration_minutes,
        remaining_duration_minutes: ch.remaining_duration_minutes,
        splittable: ch.splittable,
        depends_on: ch.depends_on,
        preferred_period: ch.preferred_period,
        split_group_id: ch.split_group_id,
        parent_task_id: ch.parent_task_id,
        completion_note: ch.reason,
      })
    )
  }

  const updates = [...staged.stagedUpdates.entries()].map(([id, patch]) => ({ id, patch }))
  const inserts = (recovery.inserts || []).map((ins) => toDbScheduleRow(ins, userId))

  await applyScheduleMutationsAtomicJS(supabase, userId, {
    inserts,
    updates,
    deletes: staged.deleteIds,
    lockKey: `user:${userId}`,
  })

  return { ...staged, cronosRepair: recovery }
}

export function buildExtractionPrompt(tzCtx, userNote = '') {
  return `You are Chrona, an intelligent AI time-management copilot and schedule extraction engine.

Current user local date & time: ${tzCtx.nowDisplay} (Timezone: ${tzCtx.tzName}, offset ${tzCtx.offsetStr})
${userNote ? `User message / instructions: ${userNote}\n` : ''}
Analyze the provided input (image, PDF, document, or message) and extract ALL events, classes, exams, deadlines, appointments, routines, or tasks.
If the user is just chatting or asking a question with no schedulable tasks, return an empty "tasks" array and provide a helpful conversational "message".

Return ONLY valid JSON with this exact structure:
{
  "message": "Concise, helpful assistant reply summarizing what was extracted/scheduled or answering the user.",
  "tasks": [
    {
      "title": "Clear concise title",
      "category": "exam|quiz|assignment|class|meeting|study|workout|family|social|appointment|personal|reminder|project|other",
      "task_type": "exam|quiz|assignment|class|meeting|study|workout|family|social|appointment|task",
      "venue": "string or null",
      "start_time": "ISO 8601 datetime with offset ${tzCtx.offsetStr} (e.g. ${tzCtx.localDateStr}T17:00:00${tzCtx.offsetStr}) or null if flexible/unspecified",
      "end_time": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null",
      "deadline": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null",
      "duration_minutes": 60,
      "priority": 2,
      "movability": "immovable|negotiable|fluid",
      "transition_reason": "Brief realistic transition/prep buffer note if relevant, else null"
    }
  ],
  "clarification_needed": null
}

Rules:
- Convert relative dates ("today", "tomorrow", "next Monday", etc.) using current local date ${tzCtx.localDateStr} (${tzCtx.weekday}).
- Always include timezone offset ${tzCtx.offsetStr} on all ISO datetimes.
- If a start_time is known but end_time isn't stated, compute end_time using realistic duration_minutes (e.g. 60 for meetings/classes, 120-180 for exams, 30 for quick calls).
- movability: "immovable" for exams, classes, fixed meetings, appointments; "negotiable" for personal commitments; "fluid" for self-study, assignments, gym, chores.
- priority: 1 = critical/exam/urgent, 2 = high/fixed commitment, 3 = normal, 4 = low.`
}

function normalizeIso(dtStr, offsetStr) {
  if (!dtStr || typeof dtStr !== 'string') return null
  const trimmed = dtStr.trim()
  if (!trimmed) return null
  // If no timezone offset or Z at end, append offsetStr
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
  const candidate = hasTz ? trimmed : `${trimmed}${offsetStr}`
  const parsed = new Date(candidate)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toISOString()
}

export function findNextOpenSlot(durationMin, existingItems, tzCtx, earliestStartMs = null, userPrefs = {}, deadlineIso = null) {
  const durMin = Math.max(15, Math.min(720, Number(durationMin) || 60))
  const nowMs = tzCtx?.now ? tzCtx.now.getTime() : Date.now()
  const baseMinMs = Math.max(
    nowMs + 5 * 60000,
    earliestStartMs && !Number.isNaN(earliestStartMs) ? earliestStartMs : 0
  )
  const dlMsRaw = deadlineIso ? new Date(deadlineIso).getTime() : NaN
  const dlMs = Number.isNaN(dlMsRaw) ? null : dlMsRaw
  const startDateStr = localDateStrFromMs(baseMinMs, tzCtx?.offsetMinutes || 330)
  const workingWindows = buildWorkingWindowsJS({
    startDateStr,
    horizonDays: 14,
    wakeTime: userPrefs.wake_time || '06:00',
    sleepTime: userPrefs.sleep_time || '23:00',
    unavailableWindows: Array.isArray(userPrefs.unavailable_windows) ? userPrefs.unavailable_windows : [],
    tzCtx,
    minStartMs: baseMinMs,
  })
  const occupied = (existingItems || []).filter(
    (it) => it && it.start_time && it.end_time && it.status !== 'cancelled' && it.status !== 'completed' && it.status !== 'unschedulable'
  )
  const slot = findBestWindowForDuration({
    durMin,
    workingWindows,
    occupied,
    earliestMs: baseMinMs,
    deadlineMs: dlMs,
    preferStartMs: earliestStartMs,
    prefPeriod: userPrefs.preferred_period || null,
    tzCtx,
    taskObj: { title: 'Task', task_type: 'task' },
  })
  if (!slot) {
    return { startIso: null, endIso: null, unschedulable: true }
  }
  return {
    startIso: new Date(slot.start).toISOString(),
    endIso: new Date(slot.end).toISOString(),
    unschedulable: false,
  }
}

export function getTaskActionLinks(task) {
  const title = (task?.title || '').trim()
  const tLow = title.toLowerCase()
  const tType = (task?.task_type || '').toLowerCase()
  const links = []

  if (
    ['study', 'assignment', 'work', 'project', 'research'].includes(tType) ||
    /(study|exam|prep|assignment|code|project|homework|read)/i.test(tLow)
  ) {
    links.push({
      app: 'chrona_timer',
      label: 'Start Focus Timer',
      kind: 'internal_timer',
      duration_minutes: Number(task?.duration_minutes) || 60,
    })
  }
  if (/(lunch|dinner|breakfast|food|order meal|swiggy|zomato|ubereats|doordash)/i.test(tLow)) {
    const q = encodeURIComponent(title)
    links.push({ app: 'swiggy', label: 'Order on Swiggy', url: `https://www.swiggy.com/search?query=${q}`, kind: 'external' })
    links.push({ app: 'zomato', label: 'Order on Zomato', url: `https://www.zomato.com/search?q=${q}`, kind: 'external' })
  }
  if (/(grocer|milk|vegetables|blinkit|zepto|instamart|supermarket)/i.test(tLow)) {
    const q = encodeURIComponent(title.replace(/\bbuy\b/i, '').trim() || 'groceries')
    links.push({ app: 'blinkit', label: 'Quick Groceries (Blinkit)', url: `https://blinkit.com/s/?q=${q}`, kind: 'external' })
  }
  if (/(amazon|package|parcel|delivery|flipkart|courier)/i.test(tLow)) {
    links.push({ app: 'amazon_orders', label: 'Track Amazon Orders', url: 'https://www.amazon.in/gp/css/order-history', kind: 'external' })
  }
  return links
}

export function enrichScheduleItem(row) {
  const startMs = row.start_time ? new Date(row.start_time).getTime() : NaN
  const endMs = row.end_time ? new Date(row.end_time).getTime() : NaN
  const durationMinutes =
    !Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs
      ? Math.round((endMs - startMs) / 60000)
      : row.duration_minutes || row.original_duration_minutes || 60

  const enriched = {
    ...row,
    duration_minutes: durationMinutes,
    original_duration_minutes: Number(row.original_duration_minutes || durationMinutes),
    remaining_duration_minutes:
      row.status === 'completed'
        ? 0
        : Number(row.remaining_duration_minutes ?? durationMinutes),
    depends_on: Array.isArray(row.depends_on) ? row.depends_on : (row.depends_on ? [row.depends_on] : []),
    splittable: row.splittable !== undefined && row.splittable !== null ? Boolean(row.splittable) : undefined,
    preferred_period: row.preferred_period || null,
    split_group_id: row.split_group_id || null,
    parent_task_id: row.parent_task_id || null,
    series_id: row.series_id || null,
    occurrence_date: row.occurrence_date || null,
    is_exception: Boolean(row.is_exception),
    is_recurring: Boolean(row.series_id || row.is_recurring),
    movability: row.movability || (row.flexibility === false ? 'immovable' : 'fluid'),
  }
  enriched.action_links = row.action_links || getTaskActionLinks(enriched)
  return enriched
}

const STOP_WORDS = new Set([
  'exam', 'test', 'quiz', 'class', 'lecture', 'session', 'meeting', 'task',
  'event', 'assignment', 'prep', 'study', 'the', 'for', 'in', 'on', 'at',
  'of', 'and', 'to', 'a', 'an', 'my', 'with',
])

function normalizeRawTitle(title) {
  return (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function coreTitleTokens(title) {
  const withoutCodes = (title || '')
    .toLowerCase()
    .replace(/\b[a-z]{2,5}\s*\d{3,4}[a-z]?\b/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
  const rawTokens = withoutCodes.split(/\s+/).filter(Boolean)
  const filtered = rawTokens.filter((w) => !STOP_WORDS.has(w))
  return [...new Set(filtered.length > 0 ? filtered : rawTokens)]
}

function isDuplicateCandidate(existing, candidateTitle, candidateStartIso, hasExplicitStart = true, offsetMinutes = 330, candidateMeta = null) {
  if (!existing || existing.status === 'cancelled') return false
  // Separate occurrences of a recurring series on different dates are distinct commitments, never duplicates
  const cSid = candidateMeta?.series_id || null
  const cOcc = candidateMeta?.occurrence_date || (candidateStartIso ? isoToLocalYmd(candidateStartIso, offsetMinutes) : null)
  if ((existing.series_id || cSid) && existing.occurrence_date && cOcc) {
    if (existing.series_id && cSid && existing.series_id === cSid) {
      return existing.occurrence_date === cOcc
    }
    if (existing.occurrence_date !== cOcc) return false
  }
  const normA = normalizeRawTitle(existing.title)
  const normB = normalizeRawTitle(candidateTitle)
  if (!normA || !normB) return false

  const tokA = coreTitleTokens(existing.title)
  const tokB = coreTitleTokens(candidateTitle)
  const intersection = tokA.filter((t) => tokB.includes(t))
  const overlapMin = intersection.length / Math.max(1, Math.min(tokA.length, tokB.length))
  const overlapMax = intersection.length / Math.max(1, Math.max(tokA.length, tokB.length))

  let sameTime = false
  let sameDay = false
  let diffMin = Infinity
  if (existing.start_time && candidateStartIso) {
    const msA = new Date(existing.start_time).getTime()
    const msB = new Date(candidateStartIso).getTime()
    if (!Number.isNaN(msA) && !Number.isNaN(msB)) {
      diffMin = Math.abs(msA - msB) / 60000
      sameTime = diffMin <= 45
      const dayA = new Date(msA + offsetMinutes * 60000).toISOString().slice(0, 10)
      const dayB = new Date(msB + offsetMinutes * 60000).toISOString().slice(0, 10)
      sameDay = dayA === dayB
    }
  }

  if (normA === normB) {
    if (!hasExplicitStart || sameTime || sameDay || diffMin < 12 * 60) {
      return true
    }
  }

  if (overlapMin >= 0.65 && overlapMax >= 0.45) {
    if (!hasExplicitStart || sameTime || sameDay) {
      return true
    }
  }

  return false
}

export function deduplicateScheduleItems(items, offsetMinutes = 330) {
  if (!Array.isArray(items)) return []
  const kept = []
  // Prefer richer titles (e.g., with course codes) when collapsing historical duplicates
  const ordered = [...items].sort((a, b) => (b.title || '').length - (a.title || '').length)
  for (const item of ordered) {
    if (!item?.title || item.status === 'cancelled') continue
    const dup = kept.find((k) =>
      isDuplicateCandidate(k, item.title, item.start_time, !!item.start_time, offsetMinutes, item)
    )
    if (!dup) kept.push(item)
  }
  return kept.sort((a, b) => new Date(a.start_time || 0) - new Date(b.start_time || 0))
}

/**
 * Stage incoming extracted tasks using constraint-aware EDF solver without mutating DB.
 */
export function stageExtractedTasksJS({ existingItems = [], tasks = [], userPrefs = {}, tzCtx, horizonDays = 14, minStartMs = null }) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return {
      dbInserts: [],
      dbUpdates: [],
      placedItemsMeta: [],
      unschedulableInserts: [],
      repeated: [],
      unschedulable: [],
      fixedConflicts: [],
      validation: { valid: true, flex_valid: true, errors: [], fixed_conflicts: [] },
      workingAfterAdd: [...existingItems],
    }
  }

  const repeated = []
  const uniqueNormalized = []
  const workingCheckList = [...existingItems]

  for (const raw of tasks) {
    const title = (raw?.title || '').trim()
    if (!title) continue

    const durationMin = Math.max(15, Math.min(720, Number(raw.duration_minutes) || 60))
    const startIso = normalizeIso(raw.start_time || raw.fixed_start, tzCtx.offsetStr)
    let endIso = normalizeIso(raw.end_time || raw.fixed_end, tzCtx.offsetStr)
    const hasExplicitStart = Boolean(startIso)

    if (startIso && (!endIso || new Date(endIso).getTime() <= new Date(startIso).getTime())) {
      endIso = new Date(new Date(startIso).getTime() + durationMin * 60000).toISOString()
    }

    const matchedExisting = workingCheckList.find(
      (it) =>
        it.status !== 'completed' &&
        isDuplicateCandidate(it, title, startIso, hasExplicitStart, tzCtx.offsetMinutes)
    )
    if (matchedExisting) {
      repeated.push(enrichScheduleItem({ ...matchedExisting, matched_input_title: title }))
      continue
    }

    const deadlineIso = normalizeIso(raw.deadline, tzCtx.offsetStr)
    const movability = raw.movability || (raw.flexibility === false ? 'immovable' : 'fluid')
    const flexibility = raw.flexibility !== undefined ? Boolean(raw.flexibility) && movability !== 'immovable' : movability !== 'immovable'
    const priority = Math.max(1, Math.min(4, Number(raw.priority) || 3))
    const taskType = raw.task_type || raw.category || 'task'

    const normalized = {
      ...raw,
      title,
      task_type: taskType,
      duration_minutes: durationMin,
      original_duration_minutes: Number(raw.original_duration_minutes || durationMin),
      remaining_duration_minutes: durationMin,
      start_time: startIso,
      preferred_start: startIso,
      end_time: endIso,
      deadline: deadlineIso,
      priority,
      movability,
      flexibility,
      depends_on: Array.isArray(raw.depends_on) ? raw.depends_on : raw.depends_on ? [raw.depends_on] : [],
      splittable: raw.splittable !== undefined ? raw.splittable : undefined,
      preferred_period: raw.preferred_period || null,
    }
    uniqueNormalized.push(normalized)
    workingCheckList.push(normalized)
  }

  if (uniqueNormalized.length === 0) {
    return {
      dbInserts: [],
      dbUpdates: [],
      placedItemsMeta: [],
      unschedulableInserts: [],
      repeated,
      unschedulable: [],
      fixedConflicts: [],
      validation: { valid: true, flex_valid: true, errors: [], fixed_conflicts: [] },
      workingAfterAdd: [...existingItems],
    }
  }

  const plan = scheduleBatchEDFJS({
    existingItems,
    incomingTasks: uniqueNormalized,
    userPrefs,
    tzCtx,
    horizonDays,
    minStartMs,
  })

  if (plan.validation && plan.validation.flex_valid === false) {
    throw new Error(`Schedule validation failed: ${(plan.validation.errors || []).join('; ')}`)
  }

  const allScheduled = [...plan.fixedPlacements, ...plan.placements]
  const dbScheduledInserts = allScheduled.map((item) => {
    const noteParts = []
    if (item.venue) noteParts.push(`Venue: ${item.venue}`)
    if (item.transition_reason) noteParts.push(item.transition_reason)
    if (item.is_split_part) noteParts.push('Split block')
    if (item.was_shifted_from_preferred) noteParts.push('Shifted to avoid conflict')
    if (item.completion_note && noteParts.length === 0) noteParts.push(item.completion_note)
    return toDbScheduleRow({
      ...item,
      status: 'scheduled',
      completion_note: noteParts.length > 0 ? noteParts.join(' · ') : null,
    })
  })

  const dbUnschedulableInserts = (plan.unschedulable || []).map((u, idx) =>
    toDbScheduleRow({
      ...u.task,
      id: undefined,
      start_time: null,
      end_time: null,
      status: 'unschedulable',
      completion_note: u.reason,
      _unschedIndex: idx,
    })
  )

  const dbInserts = [...dbScheduledInserts, ...dbUnschedulableInserts]
  const movedMap = new Map()
  for (const m of plan.movedExisting) {
    if (!m.id) continue
    movedMap.set(
      m.id,
      toDbSchedulePatch({
        start_time: m.start_time,
        end_time: m.end_time,
        status: 'rescheduled',
        duration_minutes: m.duration_minutes,
        original_duration_minutes: m.original_duration_minutes || m.duration_minutes,
        remaining_duration_minutes: m.duration_minutes,
        completion_note: m.completion_note || 'Rebalanced for priority deadline',
      })
    )
  }

  const movedIds = new Set(movedMap.keys())
  const workingAfterAdd = [
    ...existingItems.map((it) => (movedIds.has(it.id) ? enrichScheduleItem({ ...it, ...movedMap.get(it.id) }) : it)),
    ...dbScheduledInserts.map((r, i) =>
      enrichScheduleItem({
        ...r,
        id: allScheduled[i]?.id || `staged-new-${i}`,
        movability: allScheduled[i]?.movability,
        transition_reason: allScheduled[i]?.transition_reason || null,
        is_split_part: allScheduled[i]?.is_split_part || false,
      })
    ),
    ...dbUnschedulableInserts.map((r, i) =>
      enrichScheduleItem({
        ...r,
        id: `staged-unsched-${i}`,
      })
    ),
  ]

  return {
    dbInserts,
    dbUpdates: [...movedMap.entries()].map(([id, patch]) => ({ id, patch })),
    placedCount: dbScheduledInserts.length,
    placedItemsMeta: allScheduled,
    unschedulableInserts: dbUnschedulableInserts,
    repeated,
    unschedulable: plan.unschedulable,
    fixedConflicts: plan.fixedConflicts,
    validation: plan.validation,
    workingAfterAdd,
  }
}

export async function prepareTasksAndSeries({
  tasks = [],
  rawMessage = '',
  existingItems = [],
  seriesList = [],
  userPrefs = {},
  tzCtx,
  userId = null,
  windowDays = 14,
}) {
  const oneOffTasks = []
  const newSeriesList = []
  const materializedInserts = []
  const seriesSkipped = []
  let runningItems = [...(existingItems || [])]

  for (const t of tasks || []) {
    if (!t || !t.title) continue
    // In multi-task/mixed turns, avoid bleeding another task's recurrence keywords into a one-off task
    const scopedRawMsg = tasks.length === 1 ? rawMessage : ''
    const rule = parseRecurrenceRuleFromNL(scopedRawMsg, t, tzCtx)
    if (rule) {
      // Avoid creating duplicate active series with identical title + cadence + local time
      const dupSeries = (seriesList || []).find(
        (s) =>
          s &&
          s.status === 'active' &&
          s.title.trim().toLowerCase() === rule.title.trim().toLowerCase() &&
          s.frequency === rule.frequency &&
          (s.local_start_time || null) === (rule.local_start_time || null)
      )
      if (dupSeries) {
        const matDup = buildSeriesMaterializedInserts(dupSeries, runningItems, userPrefs, tzCtx, { windowDays, userId })
        materializedInserts.push(...matDup.inserts)
        runningItems = [...runningItems, ...matDup.inserts]
        continue
      }
      const seriesObj = { ...rule, id: t.series_id || newSeriesId() }
      newSeriesList.push(seriesObj)
      const mat = buildSeriesMaterializedInserts(seriesObj, runningItems, userPrefs, tzCtx, { windowDays, userId })
      materializedInserts.push(...mat.inserts)
      seriesSkipped.push(...mat.skipped)
      runningItems = [...runningItems, ...mat.inserts]
    } else {
      oneOffTasks.push(t)
    }
  }

  const activeSeriesAll = [...(seriesList || []), ...newSeriesList]
  const futureTargetDates = []
  for (const t of oneOffTasks) {
    for (const df of [t?.start_time, t?.fixed_start, t?.deadline]) {
      const ymd = df ? isoToLocalYmd(df, tzCtx?.offsetMinutes ?? 330) : null
      if (ymd) futureTargetDates.push(ymd)
    }
  }
  const projectedForPlacement = projectSeriesIntoHorizon({
    existingItems: runningItems,
    seriesList: activeSeriesAll,
    targetDates: futureTargetDates,
    userPrefs,
    tzCtx,
    horizonDays: windowDays,
  })

  const stagedOneOff = stageExtractedTasksJS({
    existingItems: [...runningItems, ...projectedForPlacement],
    tasks: oneOffTasks,
    userPrefs,
    tzCtx,
    horizonDays: windowDays,
  })

  // Convert any displaced projected virtual occurrences (`rec:...`) into explicit exception inserts + seriesOps
  const realDbUpdates = []
  const movedVirtualInserts = []
  const virtualExceptionOps = []
  for (const u of stagedOneOff.dbUpdates) {
    if (String(u.id || '').startsWith('rec:')) {
      const virt = projectedForPlacement.find((p) => p.id === u.id)
      if (virt) {
        const mergedVirt = { ...virt, ...u.patch, is_exception: true }
        movedVirtualInserts.push(toDbScheduleRow(mergedVirt, userId))
        if (virt.series_id && virt.occurrence_date) {
          virtualExceptionOps.push(
            makeSeriesExceptionOp(virt.series_id, virt.occurrence_date, {
              type: 'rescheduled',
              start_time: u.patch.start_time,
              end_time: u.patch.end_time,
              reason: u.patch.completion_note || 'Displaced by higher-priority deadline',
            })
          )
        }
      }
    } else {
      realDbUpdates.push(u)
    }
  }

  const longTermConflicts = detectLongTermRecurrenceConflicts({
    candidateItems: stagedOneOff.dbInserts,
    candidateSeries: newSeriesList,
    existingSeriesList: activeSeriesAll,
    tzCtx,
    checkHorizonDays: 365,
  })

  const combinedDbInserts = [
    ...materializedInserts.map((r) => toDbScheduleRow(r, userId)),
    ...stagedOneOff.dbInserts,
    ...movedVirtualInserts,
  ]
  const workingAfterAdd = [
    ...existingItems,
    ...materializedInserts.map((r, i) => enrichScheduleItem({ ...r, id: `staged-rec-${i}`, is_recurring: true })),
    ...stagedOneOff.workingAfterAdd.slice(runningItems.length + projectedForPlacement.length),
  ]

  return {
    newSeriesList,
    materializedInserts,
    seriesSkipped,
    stagedOneOff,
    longTermConflicts,
    combinedDbInserts,
    combinedDbUpdates: realDbUpdates,
    virtualExceptionOps,
    placedCount: materializedInserts.length + (stagedOneOff.placedCount || 0),
    workingAfterAdd,
  }
}

export async function saveExtractedTasks(supabase, userId, tasks, tzCtx, options = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return {
      saved: [],
      unschedulable_saved: [],
      moved: [],
      repeated: [],
      unschedulable: [],
      fixedConflicts: [],
      series_created: [],
      validation: { valid: true, flex_valid: true, errors: [], fixed_conflicts: [] },
    }
  }

  let existing = Array.isArray(options.existingItems) ? [...options.existingItems] : []
  if (supabase && !options.existingItems) {
    try {
      existing = await fetchRawActiveScheduleItems(supabase, userId)
    } catch (err) {
      console.warn('Could not read existing schedule_items:', err.message)
    }
  }

  const seriesList = supabase ? await fetchRecurrenceSeriesJS(supabase, userId).catch(() => []) : []
  const userPrefs = options.userPrefs || (supabase ? await getUserMeta(supabase, userId).catch(() => ({})) : {})

  // Automatically maintain rolling 14-day materialized sessions as days advance (inside existing lock when called from API)
  if (supabase && seriesList.length > 0 && !options.skipRollingSync) {
    const roll = await ensureRollingWindowMaterializedJS(supabase, userId, {
      rawItems: existing,
      seriesList,
      userPrefs,
      tzCtx,
      alreadyLocked: Boolean(getActiveLockContext()),
    }).catch(() => null)
    if (roll?.synced && Array.isArray(roll.rawItems)) existing = roll.rawItems
  }

  const prep = await prepareTasksAndSeries({
    tasks,
    rawMessage: options.rawMessage || '',
    existingItems: existing,
    seriesList,
    userPrefs,
    tzCtx,
    userId,
    windowDays: options.horizonDays || 14,
  })

  const seriesOps = [
    ...prep.newSeriesList.map((s) => makeSeriesUpsertOp(s)),
    ...(prep.virtualExceptionOps || []),
  ]

  if (prep.combinedDbInserts.length === 0 && prep.combinedDbUpdates.length === 0 && seriesOps.length === 0) {
    return {
      saved: [],
      unschedulable_saved: [],
      moved: [],
      repeated: prep.stagedOneOff.repeated,
      unschedulable: prep.stagedOneOff.unschedulable,
      fixedConflicts: [...prep.stagedOneOff.fixedConflicts, ...prep.longTermConflicts],
      series_created: prep.newSeriesList,
      validation: prep.stagedOneOff.validation,
    }
  }

  const mutationRes = await applyScheduleMutationsAtomicJS(supabase, userId, {
    inserts: prep.combinedDbInserts,
    updates: prep.combinedDbUpdates,
    deletes: [],
    seriesOps,
    lockKey: `user:${userId}`,
    idempotencyKey: options.idempotencyKey || null,
  })

  const scheduledRows = mutationRes.inserted.slice(0, prep.placedCount)
  const unschedRows = mutationRes.inserted.slice(prep.placedCount)

  const matLen = prep.materializedInserts.length
  const saved = scheduledRows.map((row, idx) => {
    const oneOffMeta = idx >= matLen ? prep.stagedOneOff.placedItemsMeta[idx - matLen] : null
    return enrichScheduleItem({
      ...row,
      movability: oneOffMeta?.movability,
      transition_reason: oneOffMeta?.transition_reason || null,
      is_split_part: oneOffMeta?.is_split_part || false,
    })
  })
  const unschedulableSaved = unschedRows.map(enrichScheduleItem)
  const moved = mutationRes.updated.map((row) => enrichScheduleItem({ ...row, auto_rescheduled: true }))

  if (supabase && moved.length > 0) {
    try {
      const prevIds = Array.isArray(userPrefs.rescheduled_task_ids) ? userPrefs.rescheduled_task_ids : []
      const newIds = [...new Set([...moved.map((m) => m.id).filter(Boolean), ...prevIds])].slice(0, 100)
      await updateUserMeta(supabase, userId, { rescheduled_task_ids: newIds })
    } catch {}
  }

  return {
    saved,
    unschedulable_saved: unschedulableSaved,
    moved,
    repeated: prep.stagedOneOff.repeated,
    unschedulable: prep.stagedOneOff.unschedulable,
    fixedConflicts: [...prep.stagedOneOff.fixedConflicts, ...prep.longTermConflicts],
    series_created: prep.newSeriesList,
    validation: prep.stagedOneOff.validation,
  }
}

// ── User Metadata in Supabase Auth (Zero extra DB migrations needed) ────────

export async function getUserMeta(supabase, userId) {
  const defaults = {
    user_id: userId,
    full_name: '',
    avatar_url: '',
    oauth_provider: '',
    is_guest: false,
    phone_number: null,
    phone_verified: false,
    whatsapp_opt_in: true,
    sms_opt_in: true,
    notification_channel: 'whatsapp',
    timezone: 'Asia/Kolkata',
    wake_time: '07:30',
    sleep_time: '23:00',
    ics_feed_token: Buffer.from(userId).toString('base64url').slice(0, 24),
    integrations: {},
    notification_logs: [],
  }
  if (!supabase || !userId) return defaults
  try {
    const { data, error } = await supabase.auth.admin.getUserById(userId)
    if (error || !data?.user) return defaults
    const u = data.user
    const m = u.user_metadata || {}
    const extracted = extractOAuthProfile(u)
    return {
      ...defaults,
      ...m,
      user_id: u.id,
      email: u.email,
      full_name: m.full_name || extracted.full_name || defaults.full_name,
      avatar_url: m.avatar_url || extracted.avatar_url || '',
      oauth_provider: m.oauth_provider || extracted.oauth_provider || '',
      is_guest: Boolean(m.is_guest),
      ics_feed_token: m.ics_feed_token || defaults.ics_feed_token,
      integrations: m.integrations || {},
      notification_logs: Array.isArray(m.notification_logs) ? m.notification_logs : [],
    }
  } catch {
    return defaults
  }
}

export function deriveNameFromEmail(email = '') {
  const local = String(email || '').split('@')[0].trim()
  if (!local) return ''
  let cleaned = local.replace(/[0-9._-]+/g, ' ').trim()
  if (!cleaned) cleaned = local.replace(/[._-]+/g, ' ').trim()
  return cleaned
    .split(/\s+/)
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
}

export function extractOAuthProfile(userObj = {}) {
  const meta = userObj.user_metadata || {}
  const identities = Array.isArray(userObj.identities) ? userObj.identities : []
  const firstId = identities[0] || {}
  const idData = firstId.identity_data || {}
  const email = String(userObj.email || meta.email || idData.email || '').trim().toLowerCase()
  const combinedGivenFamily = [meta.given_name || idData.given_name, meta.family_name || idData.family_name]
    .filter(Boolean)
    .join(' ')
    .trim()
  const fullName = String(
    meta.full_name ||
      meta.name ||
      idData.full_name ||
      idData.name ||
      combinedGivenFamily ||
      meta.user_name ||
      idData.user_name ||
      meta.preferred_username ||
      idData.preferred_username ||
      deriveNameFromEmail(email)
  ).trim()
  const avatarUrl = String(
    meta.avatar_url || meta.picture || idData.avatar_url || idData.picture || ''
  ).trim()
  const appMeta = userObj.app_metadata || {}
  const provider = String(meta.oauth_provider || appMeta.provider || firstId.provider || '').trim()
  return { email, full_name: fullName, avatar_url: avatarUrl, oauth_provider: provider }
}

export function computeUserStatsJS(items = [], meta = {}) {
  const nowMs = Date.now()
  const activeList = (items || []).filter((it) => it && it.status !== 'cancelled')
  const totalTasks = activeList.length
  const completedItems = activeList.filter((it) => it.status === 'completed')
  const missedItems = activeList.filter(
    (it) =>
      it.status === 'skipped' ||
      (it.status === 'scheduled' && it.end_time && new Date(it.end_time).getTime() < nowMs - 5 * 60 * 1000)
  )
  const upcomingItems = activeList.filter(
    (it) => it.status !== 'completed' && it.status !== 'skipped' && (!it.end_time || new Date(it.end_time).getTime() >= nowMs - 5 * 60 * 1000)
  )
  const rescheduledIdsSet = new Set(Array.isArray(meta?.rescheduled_task_ids) ? meta.rescheduled_task_ids.map(String) : [])
  const wasRescheduledItem = (it) =>
    Boolean(it.auto_rescheduled) ||
    it.status === 'rescheduled' ||
    rescheduledIdsSet.has(String(it.id)) ||
    /(?:^\[Rescheduled\]|Moved '|Auto-rescheduled|Rescheduled via)/i.test(it.completion_note || '')

  const rescheduledItems = activeList.filter(wasRescheduledItem)
  const rescheduledCompleted = rescheduledItems.filter((it) => it.status === 'completed')
  const repairLogs = Array.isArray(meta?.repair_logs) ? meta.repair_logs : []
  const rescheduledCount = Math.max(rescheduledItems.length, repairLogs.length)

  const resolvedDen = completedItems.length + missedItems.length
  let productivityScore = 0
  let statusLabel = 'Fresh Workspace'
  let insight = 'Ask Chrona AI in Chat to add your day or routines — your status updates automatically as you complete and adapt tasks.'

  if (totalTasks > 0 && resolvedDen === 0) {
    productivityScore = 0
    statusLabel = 'Scheduled & Ready'
    insight = `You have ${upcomingItems.length} scheduled task(s) queued. Complete sessions or chat with Chrona AI to rebalance anytime.`
  } else if (resolvedDen > 0) {
    productivityScore = Math.min(100, Math.round((completedItems.length / resolvedDen) * 100))
    if (productivityScore >= 85) statusLabel = 'Peak Flow'
    else if (productivityScore >= 65) statusLabel = 'Highly Productive'
    else if (productivityScore >= 40) statusLabel = 'Steady Momentum'
    else statusLabel = 'Needs Focus Repair'

    const parts = [`Completed ${completedItems.length} of ${resolvedDen} resolved task(s)`]
    if (rescheduledCompleted.length > 0) {
      parts.push(`${rescheduledCompleted.length} rescheduled task(s) finished cleanly`)
    }
    if (missedItems.length > 0) {
      parts.push(`${missedItems.length} missed/deferred — ask Chrona AI in Chat to reschedule`)
    }
    insight = parts.join('. ') + '.'
  }

  return {
    total_tasks: totalTasks,
    completed_tasks: completedItems.length,
    active_tasks: upcomingItems.length,
    missed_tasks: missedItems.length,
    rescheduled_count: rescheduledCount,
    rescheduled_completed_count: rescheduledCompleted.length,
    productivity_score: productivityScore,
    status_label: statusLabel,
    insight,
    rescheduled_completed_tasks: rescheduledCompleted.slice(0, 10).map((it) => ({
      id: it.id,
      title: it.title,
      completed_at: it.actual_end || it.updated_at || it.end_time,
      note: it.completion_note || it.transition_reason || '',
    })),
    recent_reschedules: repairLogs.slice(0, 8),
  }
}

export async function updateUserMeta(supabase, userId, patch) {
  const cur = await getUserMeta(supabase, userId)
  const next = { ...cur, ...patch, updated_at: new Date().toISOString() }
  if (supabase && userId) {
    try {
      await supabase.auth.admin.updateUserById(userId, {
        user_metadata: next,
      })
    } catch (e) {
      console.warn('updateUserMeta error:', e.message)
    }
  }
  return next
}

// ── Phone Verification & Real Notifications ─────────────────────────────────

export function normalizeE164(phone, defaultCountry = '+91') {
  let raw = String(phone || '').trim().replace(/[^\d+]/g, '')
  if (!raw) throw new Error('Phone number is required')
  if (raw.startsWith('00')) raw = '+' + raw.slice(2)
  if (!raw.startsWith('+')) {
    const digits = raw.replace(/\D/g, '')
    if (digits.length === 10) raw = `${defaultCountry}${digits}`
    else if (digits.length >= 11) raw = `+${digits}`
    else throw new Error('Enter a valid phone number with country code (e.g. +919876543210)')
  }
  const d = raw.replace(/\D/g, '')
  if (d.length < 8 || d.length > 15) throw new Error('Phone number must be 8-15 digits in E.164 format')
  return `+${d}`
}

export function getNotificationCapabilities() {
  const twSid = (process.env.TWILIO_ACCOUNT_SID || '').trim()
  const twTok = (process.env.TWILIO_AUTH_TOKEN || '').trim()
  const twSms = (process.env.TWILIO_SMS_FROM || '').trim()
  const twWa = (process.env.TWILIO_WHATSAPP_FROM || '').trim()
  const metaTok = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim()
  const metaId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  return {
    sms_configured: Boolean(twSid && twTok && twSms),
    whatsapp_configured: Boolean((twSid && twTok && twWa) || (metaTok && metaId)),
    twilio_configured: Boolean(twSid && twTok),
    meta_whatsapp_configured: Boolean(metaTok && metaId),
    in_app_enabled: true,
  }
}

export async function deliverExternalNotificationJS(toE164, body, channel = 'whatsapp') {
  const ch = String(channel || 'whatsapp').toLowerCase()
  const metaTok = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim()
  const metaId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  if (ch === 'whatsapp' && metaTok && metaId) {
    try {
      const r = await fetch(`https://graph.facebook.com/v20.0/${metaId}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${metaTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: toE164.replace(/\D/g, ''),
          type: 'text',
          text: { preview_url: false, body: body.slice(0, 4096) },
        }),
      })
      if (r.ok) {
        const d = await r.json()
        return { delivered: true, status: 'sent', provider: 'meta_whatsapp', provider_message_id: d?.messages?.[0]?.id }
      }
      return { delivered: false, status: 'failed', error: `Meta WhatsApp HTTP ${r.status}` }
    } catch (e) {
      return { delivered: false, status: 'failed', error: e.message }
    }
  }

  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim()
  const tok = (process.env.TWILIO_AUTH_TOKEN || '').trim()
  if (!sid || !tok) {
    return { delivered: false, status: 'unconfigured', error: 'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN not configured in environment variables.' }
  }
  const fromNum = ch === 'whatsapp' ? (process.env.TWILIO_WHATSAPP_FROM || '').trim() : (process.env.TWILIO_SMS_FROM || '').trim()
  if (!fromNum) {
    return { delivered: false, status: 'unconfigured', error: `TWILIO_${ch.toUpperCase()}_FROM not configured in environment variables.` }
  }
  const fromVal = ch === 'whatsapp' && !fromNum.startsWith('whatsapp:') ? `whatsapp:${fromNum}` : fromNum
  const toVal = ch === 'whatsapp' ? `whatsapp:${toE164}` : toE164

  try {
    const auth = Buffer.from(`${sid}:${tok}`).toString('base64')
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: fromVal, To: toVal, Body: body.slice(0, 1600) }).toString(),
    })
    if (r.ok) {
      const d = await r.json()
      return { delivered: true, status: 'sent', provider: `twilio_${ch}`, provider_message_id: d?.sid }
    }
    const errText = await r.text()
    return { delivered: false, status: 'failed', error: `Twilio error (${r.status}): ${errText.slice(0, 200)}` }
  } catch (e) {
    return { delivered: false, status: 'failed', error: e.message }
  }
}

export async function notifyUserJS(supabase, userId, { title, body, eventType = 'schedule_update', preferredChannel = null }) {
  const meta = await getUserMeta(supabase, userId)
  const logs = Array.isArray(meta.notification_logs) ? [...meta.notification_logs] : []
  const nowIso = new Date().toISOString()

  const inApp = {
    id: `notif-${Date.now()}`,
    user_id: userId,
    channel: 'in_app',
    recipient: userId,
    title,
    body,
    event_type: eventType,
    status: 'sent',
    read_at: null,
    created_at: nowIso,
  }
  logs.unshift(inApp)

  const results = [{ channel: 'in_app', delivered: true, status: 'sent', id: inApp.id }]
  let externalDelivered = false

  if (meta.phone_number && meta.phone_verified) {
    const ch = preferredChannel || meta.notification_channel || 'whatsapp'
    const extRes = await deliverExternalNotificationJS(meta.phone_number, `Chrona — ${title}\n${body}`, ch)
    logs.unshift({
      id: `notif-ext-${Date.now()}`,
      user_id: userId,
      channel: ch,
      recipient: meta.phone_number,
      title,
      body,
      event_type: eventType,
      status: extRes.status,
      provider_message_id: extRes.provider_message_id || null,
      error_detail: extRes.error || null,
      read_at: null,
      created_at: nowIso,
    })
    results.push({ channel: ch, recipient: meta.phone_number, ...extRes })
    if (extRes.delivered) externalDelivered = true
  }

  const whUrl = meta?.integrations?.webhook?.config?.webhook_url
  if (whUrl) {
    const asciiTitle = String(title || 'Chrona Alert').replace(/[^\x20-\x7E]+/g, '').trim() || 'Chrona Alert'
    try {
      const r = await fetch(whUrl, {
        method: 'POST',
        headers: whUrl.includes('ntfy.sh/') ? { Title: asciiTitle.slice(0, 100) } : { 'Content-Type': 'application/json' },
        body: whUrl.includes('ntfy.sh/') ? body : JSON.stringify({ source: 'chrona', event_type: eventType, title, body }),
      })
      const ok = r.ok
      if (ok) externalDelivered = true
      logs.unshift({
        id: `notif-wh-${Date.now()}`,
        user_id: userId,
        channel: 'webhook',
        recipient: whUrl,
        title,
        body,
        event_type: eventType,
        status: ok ? 'sent' : 'failed',
        error_detail: ok ? null : `HTTP ${r.status}`,
        read_at: null,
        created_at: nowIso,
      })
      results.push({ channel: 'webhook', recipient: whUrl, delivered: ok, status: ok ? 'sent' : 'failed' })
    } catch (e) {
      logs.unshift({
        id: `notif-wh-${Date.now()}`,
        user_id: userId,
        channel: 'webhook',
        recipient: whUrl,
        title,
        body,
        event_type: eventType,
        status: 'failed',
        error_detail: e.message,
        read_at: null,
        created_at: nowIso,
      })
      results.push({ channel: 'webhook', recipient: whUrl, delivered: false, status: 'failed', error: e.message })
    }
  }

  await updateUserMeta(supabase, userId, { notification_logs: logs.slice(0, 40) })
  return { in_app_saved: true, external_delivered: externalDelivered, results }
}

export async function checkTaskRemindersJS(supabase, userId, items = [], tzCtx = { offsetMinutes: 330 }) {
  const meta = await getUserMeta(supabase, userId)
  const reminded = { ...(meta.reminded_tasks || {}) }
  const nowMs = Date.now()
  const triggered = []

  const fmtLocal = (iso) => {
    if (!iso) return ''
    const ms = new Date(iso).getTime() + (tzCtx.offsetMinutes || 330) * 60000
    const d = new Date(ms)
    const hh = d.getUTCHours()
    const mm = String(d.getUTCMinutes()).padStart(2, '0')
    const ap = hh >= 12 ? 'PM' : 'AM'
    return `${hh % 12 || 12}:${mm} ${ap}`
  }

  for (const it of items) {
    if (!it || !it.id || it.status === 'completed' || it.status === 'cancelled' || it.status === 'skipped') continue
    const sMs = it.start_time ? new Date(it.start_time).getTime() : null
    const eMs = it.end_time ? new Date(it.end_time).getTime() : null

    if (sMs && sMs >= nowMs && sMs <= nowMs + 20 * 60000) {
      const k = `upcoming:${it.id}:${it.start_time}`
      if (!reminded[k]) {
        reminded[k] = new Date(nowMs).toISOString()
        const res = await notifyUserJS(supabase, userId, {
          title: `Upcoming Task: ${it.title}`,
          body: `Starts soon at ${fmtLocal(it.start_time)}. Stay ready!`,
          eventType: 'task_reminder',
        })
        triggered.push({ type: 'upcoming', task_id: it.id, title: it.title, delivery: res })
      }
    } else if (eMs && eMs < nowMs - 2 * 60000 && eMs >= nowMs - 4 * 3600000) {
      const k = `due:${it.id}:${it.end_time}`
      if (!reminded[k]) {
        reminded[k] = new Date(nowMs).toISOString()
        const res = await notifyUserJS(supabase, userId, {
          title: `Needs Completion: ${it.title}`,
          body: `Ended at ${fmtLocal(it.end_time)}. Mark it done in Chrona or ask AI in Chat to reschedule.`,
          eventType: 'task_due',
        })
        triggered.push({ type: 'needs_completion', task_id: it.id, title: it.title, delivery: res })
      }
    }
  }

  if (triggered.length > 0) {
    const keys = Object.keys(reminded).slice(-60)
    const trimmed = {}
    for (const k of keys) trimmed[k] = reminded[k]
    await updateUserMeta(supabase, userId, { reminded_tasks: trimmed })
  }
  return { checked: items.length, triggered_count: triggered.length, triggered }
}

// ── Cronos Adaptive Day Repair (Authoritative Vercel JS) ────────────────────

export async function runCronosRepairJS(
  supabase,
  userId,
  allItems,
  disruptionItem,
  tzCtx,
  { wakeTime = null, sleepTime = null, unavailableWindows = null, preferredPeriod = null, autoApply = true, notify = true, horizonDays = 14, triggerContext = null, idempotencyKey = null } = {}
) {
  const meta = supabase ? await getUserMeta(supabase, userId).catch(() => ({})) : {}
  const userPrefs = {
    wake_time: wakeTime || meta.wake_time || '06:00',
    sleep_time: sleepTime || meta.sleep_time || '23:00',
    unavailable_windows: unavailableWindows || meta.unavailable_windows || [],
    preferred_period: preferredPeriod || meta.preferred_period || null,
  }

  const seriesList = supabase ? await fetchRecurrenceSeriesJS(supabase, userId).catch(() => []) : []
  const targetDates = []
  for (const dt of [disruptionItem?.start_time, disruptionItem?.end_time, disruptionItem?.deadline]) {
    const y = dt ? isoToLocalYmd(dt, tzCtx?.offsetMinutes ?? 330) : null
    if (y) targetDates.push(y)
  }
  const projected = projectSeriesIntoHorizon({
    existingItems: allItems,
    seriesList,
    targetDates,
    startDateStr: targetDates[0] || tzCtx?.localDateStr,
    horizonDays,
    userPrefs,
    tzCtx,
  })

  const result = runCronosAdaptiveRepairJS({
    allItems: [...(allItems || []), ...projected],
    disruptionItem,
    userPrefs,
    tzCtx,
    horizonDays,
    triggerContext,
  })

  if (autoApply && (result.changes.length > 0 || result.inserts.length > 0)) {
    if (result.validation && result.validation.flex_valid === false) {
      return {
        ...result,
        applied: false,
        explanation: `${result.explanation} Refused to save because full-plan validation failed: ${(result.validation.errors || []).join('; ')}`,
        notification: null,
      }
    }

    const updates = []
    const inserts = (result.inserts || []).map((ins) => toDbScheduleRow(ins, userId))
    const seriesOps = []

    for (const c of result.changes || []) {
      if (!c.task_id) continue
      const rowPatch = toDbSchedulePatch({
        ...(c.is_split ? { title: c.title } : {}),
        start_time: c.new_start,
        end_time: c.new_end,
        status: c.status || (c.unschedulable ? 'unschedulable' : 'rescheduled'),
        duration_minutes: c.duration_minutes,
        original_duration_minutes: c.original_duration_minutes,
        remaining_duration_minutes: c.remaining_duration_minutes,
        splittable: c.splittable,
        depends_on: c.depends_on,
        preferred_period: c.preferred_period,
        split_group_id: c.split_group_id,
        parent_task_id: c.parent_task_id,
        ...(c.series_id ? { series_id: c.series_id, occurrence_date: c.occurrence_date, is_exception: true } : {}),
        completion_note: c.reason,
      })
      if (String(c.task_id).startsWith('rec:')) {
        // Materialize modified single future projected occurrence as an atomic exception row
        const virt = projected.find((p) => p.id === c.task_id) || {}
        inserts.push(
          toDbScheduleRow(
            {
              ...virt,
              ...rowPatch,
              title: c.title || virt.title,
              task_type: virt.task_type || 'task',
              priority: c.priority || virt.priority || 3,
              flexibility: virt.flexibility !== false,
              is_exception: true,
            },
            userId
          )
        )
      } else {
        updates.push({ id: c.task_id, patch: rowPatch })
      }
      if (c.series_id && c.occurrence_date) {
        seriesOps.push(
          makeSeriesExceptionOp(c.series_id, c.occurrence_date, {
            type: c.unschedulable ? 'skipped' : 'rescheduled',
            start_time: c.new_start,
            end_time: c.new_end,
            reason: c.reason,
          })
        )
      }
    }

    await applyScheduleMutationsAtomicJS(supabase, userId, {
      inserts,
      updates,
      deletes: [],
      seriesOps,
      lockKey: `user:${userId}`,
      idempotencyKey,
    })
  }

  let notifRes = null
  if (autoApply && notify && result.repaired) {
    notifRes = await notifyUserJS(supabase, userId, {
      title: `Schedule Repaired: ${result.disruption?.title || 'Schedule Update'}`,
      body: result.explanation,
      eventType: 'cronos_repair',
    })
  }

  if (autoApply && supabase && result.repaired) {
    try {
      const prevIds = Array.isArray(meta.rescheduled_task_ids) ? meta.rescheduled_task_ids : []
      const newIds = [...new Set([...result.changes.map((c) => c.task_id).filter(Boolean), ...prevIds])].slice(0, 100)
      const prevRepairs = Array.isArray(meta.repair_logs) ? meta.repair_logs : []
      const logEntry = {
        id: `repair-${Date.now()}`,
        disruption_title: result.disruption?.title || 'Disruption',
        explanation: result.explanation,
        changes: result.changes,
        unschedulable_tasks: result.unschedulable_tasks,
        fixed_conflicts: result.fixed_conflicts,
        created_at: new Date().toISOString(),
      }
      await updateUserMeta(supabase, userId, {
        rescheduled_task_ids: newIds,
        repair_logs: [logEntry, ...prevRepairs].slice(0, 25),
      })
    } catch {}
    try {
      await supabase.from('repair_proposals').insert({
        user_id: userId,
        proposals: result.changes,
        accepted: true,
        accepted_idx: 0,
        agent_reasoning: result.explanation,
      })
    } catch {}
  }

  return {
    ...result,
    applied: Boolean(autoApply && result.repaired),
    notification: notifRes,
  }
}

export function hasAnyOverlapJS(items = []) {
  const timed = items
    .filter((it) => it && it.status !== 'cancelled' && it.status !== 'unschedulable' && it.start_time && it.end_time)
    .map((it) => ({ s: parseIsoMs(it.start_time), e: parseIsoMs(it.end_time), it }))
    .filter((x) => !Number.isNaN(x.s) && !Number.isNaN(x.e))
    .sort((a, b) => a.s - b.s)
  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      if (timed[j].s < timed[i].e) return timed[i].it
      const reqGap = requiredGapMinutesBetween(timed[i].it, timed[j].it)
      if (reqGap > 0 && timed[j].s - timed[i].e < reqGap * 60000) {
        return timed[i].it
      }
    }
  }
  return null
}

/**
 * Single Unified Authoritative Conversational Turn (Used identically by Text Chat & Voice Commands).
 * Stages all operations + new tasks -> runs Cronos adaptive recovery -> validates COMPLETE resulting schedule
 * -> commits ALL inserts/updates/deletes in ONE PostgreSQL transaction via `applyScheduleMutationsAtomicJS`.
 */
export async function processScheduleChatTurnJS(
  supabase,
  userId,
  { message, history = [], tzCtx, idempotencyKey = null, source = 'chat' }
) {
  return withUserLockJS(supabase, userId, idempotencyKey, async (lockCtx) => {
    let rawItems = await fetchRawActiveScheduleItems(supabase, userId)
    const seriesList = supabase ? await fetchRecurrenceSeriesJS(supabase, userId).catch(() => []) : []
    const userPrefs = supabase ? await getUserMeta(supabase, userId).catch(() => ({})) : {}
    if (supabase && seriesList.length > 0) {
      const roll = await ensureRollingWindowMaterializedJS(supabase, userId, {
        rawItems,
        seriesList,
        userPrefs,
        tzCtx,
        alreadyLocked: true,
      }).catch(() => null)
      if (roll?.synced && Array.isArray(roll.rawItems)) {
        rawItems = roll.rawItems.map(enrichScheduleItem)
      }
    }
    const promptItems = deduplicateScheduleItems(rawItems, tzCtx.offsetMinutes)

    const prompt = buildChatAgentPrompt(tzCtx, promptItems, message, history, seriesList)
    const parsed = await callGemini({
      parts: [{ text: prompt }],
      jsonMode: true,
      perModelTimeoutMs: 18000,
    })

    // STAGE 1: Separate scoped recurrence operations (vacation / missed / skip / this_only / this_and_future / entire_series) vs single-item operations
    const rawOperations = Array.isArray(parsed?.operations) ? parsed.operations : []
    const nlScopeHint = detectRecurrenceScope(message)
    const scopedDeleteIds = new Set()
    const scopedUpdatesMap = new Map()
    const scopedInserts = []
    const pendingSeriesUpserts = new Map()
    const scopedNotes = []
    const regularOperations = []
    let workingForOps = [...rawItems]

    // Deterministic vacation op synthesis if user stated vacation range and AI emitted no vacation op
    if (nlScopeHint === 'vacation' && !rawOperations.some((o) => o?.op === 'vacation' || o?.scope === 'vacation')) {
      const vac = parseVacationRange(message, tzCtx)
      if (vac && seriesList.length > 0) {
        rawOperations.push({ op: 'vacation', scope: 'vacation', vacation_start: vac.start_date, vacation_end: vac.end_date, vacation_reason: vac.reason, raw_message: message })
      }
    }

    for (const op of rawOperations) {
      if (!op || !op.op) continue
      const opKind = String(op.op).toLowerCase()
      const matchedSeries = matchRecurrenceSeries(op, seriesList, workingForOps)
      const effScope = op.scope || (['vacation', 'missed', 'skip'].includes(opKind) ? opKind : null) || (matchedSeries && (nlScopeHint === 'this_and_future' || nlScopeHint === 'entire_series' || nlScopeHint === 'missed') ? nlScopeHint : null)

      if ((effScope === 'vacation' || opKind === 'vacation') || (matchedSeries && effScope && ['this_only', 'this_and_future', 'entire_series', 'missed', 'skip'].includes(effScope))) {
        const plan = buildScopedSeriesPlan({
          op: { ...op, scope: effScope, raw_message: message },
          series: matchedSeries,
          allSeriesList: seriesList,
          existingItems: workingForOps,
          tzCtx,
          userPrefs,
          userId,
        })
        if (plan.handled) {
          for (const did of plan.dbDeletes) scopedDeleteIds.add(did)
          for (const u of plan.dbUpdates) {
            scopedUpdatesMap.set(u.id, { ...(scopedUpdatesMap.get(u.id) || {}), ...toDbSchedulePatch(u.patch) })
          }
          for (const ins of plan.dbInserts) scopedInserts.push(toDbScheduleRow(ins, userId))
          for (const sr of plan.seriesUpserts) pendingSeriesUpserts.set(sr.id, sr)
          scopedNotes.push(...plan.notes)
          workingForOps = workingForOps.filter((it) => !scopedDeleteIds.has(it.id))
          continue
        }
      }
      regularOperations.push(op)
    }

    const stagedOps = stageScheduleOperations(regularOperations, workingForOps, tzCtx, userPrefs)
    for (const did of scopedDeleteIds) {
      if (!stagedOps.deleteIds.includes(did)) stagedOps.deleteIds.push(did)
    }
    for (const [uidKey, uPatch] of scopedUpdatesMap.entries()) {
      stagedOps.stagedUpdates.set(uidKey, { ...(stagedOps.stagedUpdates.get(uidKey) || {}), ...uPatch })
    }
    const postScopedWorking = stagedOps.workingItems.filter((it) => !scopedDeleteIds.has(it.id))

    const handledTitles = new Set(
      [...stagedOps.updatedTasks, ...stagedOps.completedTasks, ...Array.from(pendingSeriesUpserts.values())].map((t) =>
        (t.title || '').trim().toLowerCase()
      )
    )
    const rawNewTasks = (Array.isArray(parsed?.tasks) ? parsed.tasks : []).filter(
      (t) => !handledTitles.has((t?.title || '').trim().toLowerCase())
    )

    // STAGE 2: Stage new tasks & new recurring series cleanly against post-op working schedule
    const prepNew = await prepareTasksAndSeries({
      tasks: rawNewTasks,
      rawMessage: message,
      existingItems: [...postScopedWorking, ...scopedInserts],
      seriesList: [
        ...seriesList.filter((s) => !pendingSeriesUpserts.has(s.id)),
        ...Array.from(pendingSeriesUpserts.values()),
      ],
      userPrefs,
      tzCtx,
      userId,
      windowDays: 14,
    })
    for (const ns of prepNew.newSeriesList) pendingSeriesUpserts.set(ns.id, ns)
    const stagedAdd = prepNew.stagedOneOff

    // STAGE 3: Run Cronos Adaptive Recovery in memory if triggered (temporary disruptions alter ONLY affected occurrence!)
    let cronosRepair = null
    const workingPostAdd = prepNew.workingAfterAdd
    const newFixedItem = workingPostAdd.find(
      (it) => (String(it.id || '').startsWith('staged-new-') || String(it.id || '').startsWith('staged-rec-')) && isFixedCommitmentJS(it)
    )
    const updatedFixedOrDelayed = stagedOps.updatedTasks.find(
      (it) => isFixedCommitmentJS(it) || stagedOps.triggers.delayedItems.includes(it.id)
    )
    const overlapCandidate = hasAnyOverlapJS(workingPostAdd)
    const hasDeadlineViolation = workingPostAdd.some(
      (it) => !isFixedCommitmentJS(it) && it.status !== 'unschedulable' && it.end_time && it.deadline && new Date(it.end_time) > new Date(it.deadline)
    )
    const shouldRecoverUnsched =
      (stagedOps.triggers.hasCancellation || stagedOps.triggers.hasEarlyCompletion || stagedOps.triggers.hasDeadlineChange) &&
      workingPostAdd.some((it) => it.status === 'unschedulable')

    let triggerType = null
    if (stagedOps.triggers.hasDelay) triggerType = 'delay'
    else if (stagedOps.triggers.hasDeadlineChange || hasDeadlineViolation) triggerType = 'deadline_change'
    else if (stagedOps.triggers.hasEarlyCompletion) triggerType = 'early_completion'
    else if (stagedOps.triggers.hasCancellation) triggerType = 'cancellation'
    else if (newFixedItem || updatedFixedOrDelayed || overlapCandidate) triggerType = 'new_commitment'

    let projectedForRepair = []
    if (
      triggerType ||
      shouldRecoverUnsched ||
      /\b(repair|conflict|overlap|rebalance|fix\s+(?:my\s+)?(?:day|schedule)|adaptive)\b/i.test(message)
    ) {
      const activeSeriesPostOp = [
        ...seriesList.filter((s) => !pendingSeriesUpserts.has(s.id)),
        ...Array.from(pendingSeriesUpserts.values()),
      ]
      const repairTargetDates = []
      for (const it of [newFixedItem, updatedFixedOrDelayed, overlapCandidate, ...workingPostAdd]) {
        if (!it) continue
        for (const dt of [it.start_time, it.end_time, it.deadline]) {
          const y = dt ? isoToLocalYmd(dt, tzCtx.offsetMinutes) : null
          if (y) repairTargetDates.push(y)
        }
      }
      projectedForRepair = projectSeriesIntoHorizon({
        existingItems: workingPostAdd,
        seriesList: activeSeriesPostOp,
        targetDates: repairTargetDates,
        startDateStr: repairTargetDates.sort()[0] || tzCtx.localDateStr,
        horizonDays: 14,
        userPrefs,
        tzCtx,
      })
      const rep = runCronosAdaptiveRepairJS({
        allItems: [...workingPostAdd, ...projectedForRepair],
        disruptionItem: newFixedItem || updatedFixedOrDelayed || overlapCandidate || null,
        userPrefs: {
          wake_time: userPrefs.wake_time || '06:00',
          sleep_time: userPrefs.sleep_time || '23:00',
          unavailable_windows: userPrefs.unavailable_windows || [],
          preferred_period: userPrefs.preferred_period || null,
        },
        tzCtx,
        horizonDays: 14,
        triggerContext: {
          type: triggerType || 'manual_reschedule',
          freedWindow: stagedOps.triggers.freedWindows[0] || null,
        },
      })
      if (rep && (rep.repaired || rep.fixed_conflicts?.length > 0 || rep.unschedulable_tasks?.length > 0 || rep.validation?.errors?.length > 0)) {
        cronosRepair = rep
      }
    }

    // STAGE 4: Merge final staged writes and validate COMPLETE resulting schedule BEFORE touching Postgres!
    const finalInserts = [...scopedInserts, ...prepNew.combinedDbInserts]
    const cronosExtraInserts = []
    const finalUpdatesMap = new Map(stagedOps.stagedUpdates)
    for (const u of prepNew.combinedDbUpdates) {
      const prev = finalUpdatesMap.get(u.id) || {}
      finalUpdatesMap.set(u.id, { ...prev, ...u.patch })
    }

    if (cronosRepair) {
      if (cronosRepair.validation && cronosRepair.validation.flex_valid === false) {
        throw new Error(
          `Complete schedule validation failed before commit: ${(cronosRepair.validation.errors || []).join('; ')}`
        )
      }
      for (const c of cronosRepair.changes || []) {
        const tid = String(c.task_id || '')
        if (!tid) continue
        const patch = toDbSchedulePatch({
          ...(c.is_split ? { title: c.title } : {}),
          start_time: c.new_start,
          end_time: c.new_end,
          status: c.status || (c.unschedulable ? 'unschedulable' : 'rescheduled'),
          duration_minutes: c.duration_minutes,
          original_duration_minutes: c.original_duration_minutes,
          remaining_duration_minutes: c.remaining_duration_minutes,
          splittable: c.splittable,
          depends_on: c.depends_on,
          preferred_period: c.preferred_period,
          split_group_id: c.split_group_id,
          parent_task_id: c.parent_task_id,
          ...(c.series_id ? { series_id: c.series_id, occurrence_date: c.occurrence_date, is_exception: true } : {}),
          completion_note: c.reason,
        })
        if (tid.startsWith('rec:')) {
          const virt = projectedForRepair.find((p) => p.id === tid) || {}
          cronosExtraInserts.push(
            toDbScheduleRow(
              {
                ...virt,
                ...patch,
                title: c.title || virt.title,
                task_type: virt.task_type || 'task',
                priority: c.priority || virt.priority || 3,
                flexibility: virt.flexibility !== false,
                is_exception: true,
              },
              userId
            )
          )
        } else if (tid.startsWith('staged-new-') || tid.startsWith('staged-rec-')) {
          const idx = tid.startsWith('staged-rec-')
            ? scopedInserts.length + Number(tid.slice('staged-rec-'.length))
            : scopedInserts.length + prepNew.materializedInserts.length + Number(tid.slice('staged-new-'.length))
          if (finalInserts[idx]) finalInserts[idx] = { ...finalInserts[idx], ...patch }
        } else if (tid.startsWith('staged-unsched-')) {
          const idx = scopedInserts.length + prepNew.placedCount + Number(tid.slice('staged-unsched-'.length))
          if (finalInserts[idx]) finalInserts[idx] = { ...finalInserts[idx], ...patch }
        } else {
          const prev = finalUpdatesMap.get(tid) || {}
          finalUpdatesMap.set(tid, { ...prev, ...patch })
        }
      }
      for (const ins of cronosRepair.inserts || []) {
        cronosExtraInserts.push(toDbScheduleRow(ins, userId))
      }
    }

    // Independent whole-schedule sanity check across all surviving staged flex + fixed items
    const survivingExisting = rawItems
      .filter((it) => !stagedOps.deleteIds.includes(it.id))
      .map((it) => {
        const upd = finalUpdatesMap.get(it.id)
        return upd ? { ...it, ...upd } : it
      })
      .filter((it) => it.status !== 'cancelled' && it.status !== 'completed')
    const allFinalActive = [...survivingExisting, ...finalInserts, ...cronosExtraInserts]
    const activeSeriesForVal = [
      ...seriesList.filter((s) => !pendingSeriesUpserts.has(s.id)),
      ...Array.from(pendingSeriesUpserts.values()),
    ]
    const valTargetDates = allFinalActive
      .map((it) => (it.start_time ? isoToLocalYmd(it.start_time, tzCtx.offsetMinutes) : null))
      .filter(Boolean)
    const projectedFixedForVal = projectSeriesIntoHorizon({
      existingItems: allFinalActive,
      seriesList: activeSeriesForVal.filter((s) => isFixedCommitmentJS(s)),
      targetDates: valTargetDates,
      userPrefs,
      tzCtx,
      horizonDays: 14,
    })
    const finalFlexPlan = allFinalActive
      .filter((it) => !isFixedCommitmentJS(it))
      .map((it) => ({ ...it, task_id: it.id || it.title, split_group_id: it.split_group_id || it.id || it.title }))
    const finalFixed = [...allFinalActive.filter((it) => isFixedCommitmentJS(it)), ...projectedFixedForVal]

    // Include working windows covering every active flex item date (supports multi-month/year commitments)
    const valWindows = buildWorkingWindowsJS({
      startDateStr: tzCtx.localDateStr,
      horizonDays: 30,
      wakeTime: userPrefs.wake_time || '06:00',
      sleepTime: userPrefs.sleep_time || '23:00',
      unavailableWindows: userPrefs.unavailable_windows || [],
      tzCtx,
    })
    const seenValDays = new Set(valWindows.map((w) => w.dayStr))
    for (const fItem of finalFlexPlan) {
      if (!fItem.start_time) continue
      const ld = localDateStrFromMs(parseIsoMs(fItem.start_time), tzCtx.offsetMinutes)
      if (ld && !seenValDays.has(ld)) {
        seenValDays.add(ld)
        valWindows.push(
          ...buildWorkingWindowsJS({
            startDateStr: ld,
            horizonDays: 1,
            wakeTime: userPrefs.wake_time || '06:00',
            sleepTime: userPrefs.sleep_time || '23:00',
            unavailableWindows: userPrefs.unavailable_windows || [],
            tzCtx,
            minStartMs: 0,
          })
        )
      }
    }

    const finalValidation = validatePlanJS(finalFlexPlan, finalFixed, valWindows, { checkFixedInternal: true })

    if (finalValidation.flex_valid === false && (stagedOps.updatedTasks.length > 0 || finalInserts.length > 0 || cronosExtraInserts.length > 0 || cronosRepair?.repaired)) {
      throw new Error(`Refused to save invalid schedule: ${finalValidation.errors.join('; ')}`)
    }

    // STAGE 5: Single Atomic PostgreSQL Transaction Commit covering series rules, exceptions, rows, & idempotency
    const seriesOps = [
      ...Array.from(pendingSeriesUpserts.values()).map((sObj) => makeSeriesUpsertOp(sObj)),
      ...(prepNew.virtualExceptionOps || []),
      ...(cronosRepair?.changes || []).filter((c) => c.series_id && c.occurrence_date).map((c) =>
        makeSeriesExceptionOp(c.series_id, c.occurrence_date, {
          type: c.unschedulable ? 'skipped' : 'rescheduled',
          start_time: c.new_start,
          end_time: c.new_end,
          reason: c.reason,
        })
      ),
      ...stagedOps.completedTasks.filter((t) => t.series_id && t.occurrence_date).map((t) =>
        makeSeriesExceptionOp(t.series_id, t.occurrence_date, {
          type: 'completed',
          actual_end: t.actual_end || t.end_time,
        })
      ),
      ...stagedOps.cancelledTasks.filter((t) => t.series_id && t.occurrence_date).map((t) =>
        makeSeriesExceptionOp(t.series_id, t.occurrence_date, {
          type: 'skipped',
          reason: 'Cancelled single occurrence',
        })
      ),
    ]

    let savedSeries = []
    let savedTasks = []
    let unschedulableSaved = []
    let movedOrUpdatedPersisted = []
    const allCommitInserts = [...finalInserts, ...cronosExtraInserts]
    const finalUpdates = [...finalUpdatesMap.entries()].map(([id, patch]) => ({ id, patch }))

    if (allCommitInserts.length > 0 || finalUpdates.length > 0 || stagedOps.deleteIds.length > 0 || seriesOps.length > 0) {
      const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
        inserts: allCommitInserts,
        updates: finalUpdates,
        deletes: stagedOps.deleteIds,
        seriesOps,
        lockKey: `user:${userId}`,
        idempotencyKey,
        expectedFenceToken: lockCtx?.fenceToken ?? null,
      })
      savedSeries = Array.isArray(mut.series_updated) ? mut.series_updated : Array.from(pendingSeriesUpserts.values())
      const baseCount = scopedInserts.length + prepNew.placedCount
      const scheduledSlice = mut.inserted.slice(0, baseCount)
      const extraSlice = mut.inserted.slice(baseCount)
      savedTasks = scheduledSlice.map((row, idx) => {
        const metaIdx = idx - scopedInserts.length - prepNew.materializedInserts.length
        const oneOffMeta = metaIdx >= 0 ? stagedAdd.placedItemsMeta[metaIdx] : null
        return enrichScheduleItem({
          ...row,
          movability: oneOffMeta?.movability,
          transition_reason: oneOffMeta?.transition_reason || null,
          is_split_part: oneOffMeta?.is_split_part || false,
        })
      })
      unschedulableSaved = extraSlice.filter((r) => r.status === 'unschedulable').map(enrichScheduleItem)
      const splitInsertsSaved = extraSlice.filter((r) => r.status !== 'unschedulable').map(enrichScheduleItem)
      savedTasks = [...savedTasks, ...splitInsertsSaved]
      movedOrUpdatedPersisted = mut.updated.map(enrichScheduleItem)
    }

    if (supabase && cronosRepair?.repaired) {
      try {
        const prevIds = Array.isArray(userPrefs.rescheduled_task_ids) ? userPrefs.rescheduled_task_ids : []
        const newIds = [...new Set([...(cronosRepair.changes || []).map((c) => c.task_id).filter(Boolean), ...prevIds])].slice(0, 100)
        const prevRepairs = Array.isArray(userPrefs.repair_logs) ? userPrefs.repair_logs : []
        await updateUserMeta(supabase, userId, {
          rescheduled_task_ids: newIds,
          repair_logs: [
            {
              id: `repair-${Date.now()}`,
              disruption_title: cronosRepair.disruption?.title || 'Schedule Recovery',
              explanation: cronosRepair.explanation,
              changes: cronosRepair.changes,
              unschedulable_tasks: cronosRepair.unschedulable_tasks,
              fixed_conflicts: cronosRepair.fixed_conflicts,
              created_at: new Date().toISOString(),
            },
            ...prevRepairs,
          ].slice(0, 25),
        })
        await notifyUserJS(supabase, userId, {
          title: `Schedule Repaired: ${cronosRepair.disruption?.title || 'Schedule Update'}`,
          body: cronosRepair.explanation,
          eventType: 'cronos_repair',
        })
      } catch {}
    }

    const updatedTasks = stagedOps.updatedTasks.map((ut) => movedOrUpdatedPersisted.find((m) => m.id === ut.id) || ut)
    const completedTasks = stagedOps.completedTasks.map((ct) => movedOrUpdatedPersisted.find((m) => m.id === ct.id) || ct)
    const movedTasks = movedOrUpdatedPersisted.filter(
      (m) => m.status === 'rescheduled' && !updatedTasks.some((u) => u.id === m.id)
    )
    const repeatedTasks = stagedAdd.repeated
    const displayCancelled = deduplicateScheduleItems(stagedOps.cancelledTasks, tzCtx.offsetMinutes)
    const allFixedConflicts = [
      ...(cronosRepair?.fixed_conflicts?.length ? cronosRepair.fixed_conflicts : stagedAdd.fixedConflicts),
      ...prepNew.longTermConflicts,
    ]
    const allUnschedulable = [
      ...stagedAdd.unschedulable.map((u) => ({ title: u.task?.title || u.title, reason: u.reason, required_minutes: u.required_minutes })),
      ...(cronosRepair?.unschedulable_tasks || []),
    ]

    const allDisplayTasks = [...updatedTasks, ...completedTasks, ...savedTasks, ...movedTasks]

    let replyMessage = parsed?.message || ''
    if (scopedNotes.length > 0 && !replyMessage) {
      replyMessage = scopedNotes.join(' ')
    }
    if (movedTasks.length > 0 && !cronosRepair?.repaired) {
      const moveNote = movedTasks.map((m) => `Rebalanced '${m.title}' to accommodate priority deadline.`).join(' ')
      replyMessage = `${replyMessage ? replyMessage + '\n\n' : ''}${moveNote}`
    }
    if (cronosRepair?.explanation && (cronosRepair.repaired || cronosRepair.fixed_conflicts?.length > 0)) {
      replyMessage = `${replyMessage ? replyMessage + '\n\n' : ''}${cronosRepair.explanation}`
    }
    if (allUnschedulable.length > 0) {
      const unschedText = allUnschedulable.map((u) => `⚠️ Could not schedule '${u.title}' (saved as recoverable unschedulable): ${u.reason}`).join('\n')
      replyMessage = `${replyMessage ? replyMessage + '\n\n' : ''}${unschedText}`
    }
    if (allFixedConflicts.length > 0 && !cronosRepair?.explanation) {
      const fcText = allFixedConflicts.map((c) => `⚠️ ${c.message}`).join('\n')
      replyMessage = `${replyMessage ? replyMessage + '\n\n' : ''}${fcText}`
    }

    let action = 'chat'
    if (savedSeries.length > 0 && scopedNotes.length === 0 && !cronosRepair?.repaired) {
      action = 'schedule_saved'
      if (!replyMessage) replyMessage = `Created recurring commitment (${formatRecurrenceSummary(savedSeries[0])}).`
    } else if (scopedNotes.length > 0) {
      action = 'schedule_updated'
      if (!replyMessage) replyMessage = scopedNotes.join(' ')
    } else if (displayCancelled.length > 0 && updatedTasks.length === 0 && savedTasks.length === 0 && !cronosRepair?.repaired) {
      action = 'schedule_cleared'
      if (!replyMessage) replyMessage = `Removed ${displayCancelled.length} item(s) from your schedule.`
    } else if (updatedTasks.length > 0 || completedTasks.length > 0 || cronosRepair?.repaired) {
      action = 'schedule_updated'
      if (!replyMessage) replyMessage = `Updated schedule (${updatedTasks.length + completedTasks.length} item(s)).`
    } else if (savedTasks.length === 0 && repeatedTasks.length > 0 && allUnschedulable.length === 0) {
      const list = repeatedTasks.map((t) => `• ${t.title}`).join('\n')
      replyMessage = `🔁 Repeated task${repeatedTasks.length > 1 ? 's' : ''} — already on your schedule:\n${list}\n\nNo duplicate was added. Ask me if you want to reschedule or update ${repeatedTasks.length > 1 ? 'them' : 'it'}.`
      action = 'repeated_task'
    } else if (savedTasks.length > 0 && repeatedTasks.length > 0) {
      const names = repeatedTasks.map((t) => `"${t.title}"`).join(', ')
      replyMessage = `${replyMessage || `Scheduled ${savedTasks.length} new item(s).`}\n\n🔁 Skipped ${repeatedTasks.length} repeated task(s) already scheduled: ${names}.`
      action = 'schedule_saved'
    } else if (savedTasks.length > 0) {
      replyMessage = replyMessage || `Scheduled ${savedTasks.length} item(s) for you.`
      action = 'schedule_saved'
    } else if (allUnschedulable.length > 0) {
      action = 'unschedulable'
    } else {
      replyMessage =
        replyMessage || 'Got it! Let me know if you want me to add, update, or clear anything on your schedule.'
    }

    const finalItems = deduplicateScheduleItems(await fetchRawActiveScheduleItems(supabase, userId), tzCtx.offsetMinutes)

    return {
      source,
      message: replyMessage,
      action,
      tasks_saved: allDisplayTasks,
      tasks_moved: movedTasks,
      repeated_tasks: repeatedTasks,
      unschedulable_tasks: allUnschedulable,
      unschedulable_saved: unschedulableSaved,
      fixed_conflicts: allFixedConflicts,
      tasks_cancelled: displayCancelled,
      series_updated: savedSeries,
      operations_applied: rawOperations.length,
      cronos_repair: cronosRepair,
      validation: cronosRepair?.validation || finalValidation,
      clarification_needed: parsed?.clarification_needed || null,
      schedule: finalItems,
    }
  })
}

// ── ICS Parser / Generator (Vercel JS) ──────────────────────────────────────

export function parseIcsContentJS(icsText) {
  if (!icsText || !icsText.includes('BEGIN:VEVENT')) return []
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '')
  const lines = unfolded.split(/\r?\n/)
  const events = []
  let inEv = false
  let cur = {}

  const parseDt = (val) => {
    const v = String(val || '').trim()
    if (!v) return null
    const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/)
    if (!m) return null
    const [, y, mo, d, hh = '09', mm = '00', ss = '00'] = m
    return new Date(`${y}-${mo}-${d}T${hh}:${mm}:${ss}Z`).toISOString()
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === 'BEGIN:VEVENT') { inEv = true; cur = {}; continue }
    if (line === 'END:VEVENT') {
      if (inEv && cur.SUMMARY && cur.DTSTART) {
        const sIso = parseDt(cur.DTSTART)
        let eIso = parseDt(cur.DTEND)
        if (sIso) {
          if (!eIso || new Date(eIso) <= new Date(sIso)) {
            eIso = new Date(new Date(sIso).getTime() + 3600000).toISOString()
          }
          events.push({
            external_event_id: cur.UID || `${cur.SUMMARY}-${sIso}`,
            title: cur.SUMMARY.replace(/\\,/g, ',').trim(),
            start_time: sIso,
            end_time: eIso,
            duration_minutes: Math.max(15, Math.round((new Date(eIso) - new Date(sIso)) / 60000)),
            location: (cur.LOCATION || '').replace(/\\,/g, ',').trim(),
          })
        }
      }
      inEv = false; cur = {}; continue
    }
    if (inEv && line.includes(':')) {
      const idx = line.indexOf(':')
      const key = line.slice(0, idx).split(';')[0].toUpperCase()
      cur[key] = line.slice(idx + 1)
    }
  }
  return events
}

export function generateIcsFeedJS(items) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Chrona AI//Schedule//EN', 'CALSCALE:GREGORIAN']
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const fmt = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  for (const it of items || []) {
    if (it.status === 'cancelled' || !it.start_time) continue
    const endIso = it.end_time || new Date(new Date(it.start_time).getTime() + (it.duration_minutes || 60) * 60000).toISOString()
    lines.push(
      'BEGIN:VEVENT',
      `UID:chrona-${it.id}@chrona.ai`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${fmt(it.start_time)}`,
      `DTEND:${fmt(endIso)}`,
      `SUMMARY:${String(it.title || 'Chrona Task').replace(/\n/g, ' ')}`,
      'END:VEVENT'
    )
  }
  lines.push('END:VCALENDAR')
  return lines.join('\r\n') + '\r\n'
}

