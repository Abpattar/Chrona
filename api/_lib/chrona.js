import { createClient } from '@supabase/supabase-js'
import { GoogleGenerativeAI } from '@google/generative-ai'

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
  const rawOffset = (body && body.timezone_offset) || req.headers['x-timezone-offset']
  if (rawOffset !== undefined && rawOffset !== null && rawOffset !== '') {
    const parsed = Number(rawOffset)
    if (!Number.isNaN(parsed) && Math.abs(parsed) <= 840) {
      offsetMinutes = parsed
    }
  }

  const now = new Date()
  if (offsetMinutes === null) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tzName,
        timeZoneName: 'shortOffset',
      }).formatToParts(now)
      const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT+5:30'
      const m = tzPart.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/)
      if (m) {
        const sign = m[1] === '-' ? -1 : 1
        offsetMinutes = sign * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10))
      }
    } catch {
      offsetMinutes = 330
    }
  }
  if (offsetMinutes === null) offsetMinutes = 330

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
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.')
  }
  const genAI = new GoogleGenerativeAI(apiKey)
  const errors = []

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

      const result = await Promise.race([
        model.generateContent(parts),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`${modelName} timeout`)), perModelTimeoutMs)
        ),
      ])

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
    const { data, error } = await supabase
      .from('schedule_items')
      .select('*')
      .eq('user_id', userId)
      .neq('status', 'cancelled')
      .order('start_time', { ascending: true })
    if (error || !Array.isArray(data)) return []
    return data.map(enrichScheduleItem)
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

export function buildChatAgentPrompt(tzCtx, existingItems = [], userMessage = '', history = []) {
  const scheduleLines =
    existingItems.length > 0
      ? existingItems.map((it) => formatItemForPrompt(it, tzCtx)).join('\n')
      : '(Schedule is currently empty)'

  const historyLines =
    Array.isArray(history) && history.length > 0
      ? history
          .slice(-6)
          .map((h) => `${h.role === 'user' ? 'User' : 'Chrona'}: ${String(h.content || '').slice(0, 300)}`)
          .join('\n')
      : ''

  return `You are Chrona, an intelligent AI time-management copilot with FULL control over the user's schedule.

Current user local date & time: ${tzCtx.nowDisplay} (Timezone: ${tzCtx.tzName}, offset ${tzCtx.offsetStr})

CURRENT SCHEDULE ITEMS IN DATABASE:
${scheduleLines}

${historyLines ? `RECENT CONVERSATION:\n${historyLines}\n` : ''}USER MESSAGE:
${userMessage}

You can perform ANY schedule management request:
1. ADD new task(s)/event(s) -> put them in "tasks".
2. CANCEL + RESCHEDULE / MOVE / MODIFY an existing item (e.g. "My exam got cancelled on 28 Nov, now it is on 1 Dec", "Move my meeting to 6pm", "Rename X to Y") -> put a "reschedule" or "update" operation in "operations" targeting that item's "target_id" (and KEEP its original title like "Maths Exam" and original time-of-day/duration unless the user changed them). DO NOT also put it in "tasks"!
3. CANCEL / DELETE / REMOVE specific item(s) (e.g. "Cancel my exam on Nov 28", "Remove all meetings tomorrow") -> put "cancel" operations in "operations" (use "target_id" for a single item, or "match_title" / "match_date" for matching items).
4. CLEAR A DATE / WEEK / MONTH / ENTIRE SCHEDULE (e.g. "Clear all schedule this month", "Delete everything in December", "Clear today's schedule", "Clear all tasks") -> put "clear_range" (with "range_start" and "range_end" ISO datetimes with offset ${tzCtx.offsetStr}) or "clear_all" in "operations".
5. MARK COMPLETE -> put "complete" operation in "operations".
6. ANSWER QUESTIONS (e.g. "What do I have this week?", "Am I free Friday?") -> leave "operations": [] and "tasks": [] and answer accurately from CURRENT SCHEDULE ITEMS above.

Return ONLY valid JSON with this exact structure:
{
  "message": "Clear, concise reply confirming exact actions taken or answering the user's question.",
  "operations": [
    {
      "op": "reschedule|update|cancel|delete|complete|clear_range|clear_all",
      "target_id": "exact UUID from CURRENT SCHEDULE ITEMS if targeting a specific item, else null",
      "match_title": "optional title/keyword to match when target_id is null (e.g. 'exam' or 'meeting')",
      "match_date": "optional YYYY-MM-DD local date to match old item(s) (e.g. '2026-11-28')",
      "all_matching": false,
      "range_start": "ISO datetime with offset ${tzCtx.offsetStr} (for clear_range only, else null)",
      "range_end": "ISO datetime with offset ${tzCtx.offsetStr} (for clear_range only, else null)",
      "updates": {
        "title": "optional new/preserved title",
        "start_time": "optional new ISO datetime with offset ${tzCtx.offsetStr}",
        "end_time": "optional new ISO datetime with offset ${tzCtx.offsetStr}",
        "duration_minutes": 60,
        "priority": 2,
        "movability": "immovable|negotiable|fluid",
        "completion_note": "optional note (e.g. 'Rescheduled from Nov 28')"
      }
    }
  ],
  "tasks": [
    {
      "title": "ONLY brand-new tasks to add (never duplicate items already moved/updated in operations!)",
      "category": "exam|quiz|assignment|class|meeting|study|workout|family|social|appointment|personal|reminder|project|other",
      "task_type": "exam|quiz|assignment|class|meeting|study|workout|family|social|appointment|task",
      "venue": "string or null",
      "start_time": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null if flexible",
      "end_time": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null",
      "deadline": "ISO 8601 datetime with offset ${tzCtx.offsetStr} or null",
      "duration_minutes": 60,
      "priority": 2,
      "movability": "immovable|negotiable|fluid",
      "transition_reason": "short buffer note or null"
    }
  ],
  "clarification_needed": null
}

Critical Rules:
- MULTI-TASK EXTRACTION: If the user mentions MULTIPLE tasks, errands, assignments, or commitments in one message (e.g. "Tomorrow I have an assignment, need to buy groceries, prepare for my lab exam and go to the gym"), extract EVERY SINGLE ONE as a separate object inside "tasks"! Never merge multiple tasks into one. Set start_time to null if no exact clock time was stated so Chrona places them into separate open slots.
- If user says "X on <old date> was cancelled/moved and is now on <new date>", ALWAYS emit ONE "reschedule" operation on X's target_id moving it to <new date> (preserving X's original title, duration, and time-of-day if user didn't specify a new time), OR if it's a different new event, emit "cancel" on the old item AND put the new item in "tasks". NEVER leave the cancelled old event behind!
- Always use timezone offset ${tzCtx.offsetStr} on all ISO datetimes.
- For "this month" when today is ${tzCtx.localDateStr}, range_start is "${tzCtx.localDateStr.slice(0, 7)}-01T00:00:00${tzCtx.offsetStr}" and range_end is the last day of that month at "23:59:59${tzCtx.offsetStr}".`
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

export async function executeScheduleOperations(supabase, userId, operations, existingItems, tzCtx) {
  const updatedTasks = []
  const cancelledTasks = []
  const completedTasks = []
  let workingItems = [...(existingItems || [])]

  if (!Array.isArray(operations) || operations.length === 0) {
    return { updatedTasks, cancelledTasks, completedTasks, workingItems }
  }

  for (const op of operations) {
    const kind = String(op?.op || '').toLowerCase()
    if (!kind) continue

    if (kind === 'clear_all') {
      const targets = workingItems.filter((it) => it.status !== 'cancelled')
      if (supabase) {
        const { error } = await supabase.from('schedule_items').delete().eq('user_id', userId)
        if (error) {
          const { error: updErr } = await supabase
            .from('schedule_items')
            .update({ status: 'cancelled' })
            .eq('user_id', userId)
          if (updErr) throw new Error(`Failed to clear schedule: ${updErr.message}`)
        }
      }
      cancelledTasks.push(...targets)
      workingItems = []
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

      if (targets.length > 0 && supabase) {
        const ids = targets.map((t) => t.id).filter(Boolean)
        await deleteRowsFromSupabase(supabase, userId, ids)
      }

      const removedIds = new Set(targets.map((t) => t.id))
      cancelledTasks.push(...targets)
      workingItems = workingItems.filter((it) => !removedIds.has(it.id))
      continue
    }

    const targets = findOperationTargets(op, workingItems, tzCtx.offsetMinutes)
    if (targets.length === 0) continue

    if (kind === 'cancel' || kind === 'delete') {
      const ids = targets.map((t) => t.id).filter(Boolean)
      await deleteRowsFromSupabase(supabase, userId, ids)
      const removedIds = new Set(ids)
      cancelledTasks.push(...targets)
      workingItems = workingItems.filter((it) => !removedIds.has(it.id))
      continue
    }

    if (kind === 'complete') {
      const ids = targets.map((t) => t.id).filter(Boolean)
      const nowIso = new Date().toISOString()
      if (supabase && ids.length > 0) {
        const { error } = await supabase
          .from('schedule_items')
          .update({ status: 'completed', actual_end: nowIso })
          .eq('user_id', userId)
          .in('id', ids)
        if (error) throw new Error(`Failed to complete schedule items: ${error.message}`)
      }
      for (const t of targets) {
        const doneItem = enrichScheduleItem({ ...t, status: 'completed', actual_end: nowIso })
        completedTasks.push(doneItem)
        workingItems = workingItems.map((it) => (it.id === t.id ? doneItem : it))
      }
      continue
    }

    if (kind === 'reschedule' || kind === 'update' || kind === 'move') {
      const u = op.updates || {}
      // Update primary target; remove any duplicate siblings so no ghost remains on old slot
      const primary = targets[0]
      const duplicateSiblings = targets.slice(1)
      if (duplicateSiblings.length > 0) {
        const dupIds = duplicateSiblings.map((d) => d.id).filter(Boolean)
        await deleteRowsFromSupabase(supabase, userId, dupIds)
        const dupSet = new Set(dupIds)
        workingItems = workingItems.filter((it) => !dupSet.has(it.id))
      }

      const target = primary
      const durMin = Math.max(
        15,
        Math.min(720, Number(u.duration_minutes || target.duration_minutes) || 60)
      )
      let newStartIso = normalizeIso(u.start_time, tzCtx.offsetStr)
      let newEndIso = normalizeIso(u.end_time, tzCtx.offsetStr)

      if (!newStartIso && kind === 'reschedule') {
        const others = workingItems.filter((it) => it.id !== target.id)
        const oldMs = target.start_time ? new Date(target.start_time).getTime() : null
        const slot = findNextOpenSlot(durMin, others, tzCtx, oldMs)
        newStartIso = slot.startIso
        newEndIso = slot.endIso
      }

      if (newStartIso && (!newEndIso || new Date(newEndIso).getTime() <= new Date(newStartIso).getTime())) {
        newEndIso = new Date(new Date(newStartIso).getTime() + durMin * 60000).toISOString()
      }

      const patch = { status: u.status || 'scheduled' }
      if (u.title && u.title.trim()) patch.title = u.title.trim()
      if (newStartIso) patch.start_time = newStartIso
      if (newEndIso) patch.end_time = newEndIso
      if (u.priority !== undefined) patch.priority = Math.max(1, Math.min(4, Number(u.priority) || 3))
      if (u.movability) patch.flexibility = u.movability !== 'immovable'
      if (u.completion_note !== undefined) patch.completion_note = u.completion_note

      let updatedRow = { ...target, ...patch }
      if (supabase && target.id) {
        const { data, error } = await supabase
          .from('schedule_items')
          .update(patch)
          .eq('id', target.id)
          .eq('user_id', userId)
          .select()
          .single()
        if (error) {
          throw new Error(`Failed to update schedule item: ${error.message}`)
        }
        if (data) updatedRow = data
      }

      const enriched = enrichScheduleItem({
        ...updatedRow,
        movability: u.movability || target.movability,
        auto_rescheduled: kind === 'reschedule',
      })
      updatedTasks.push(enriched)
      workingItems = workingItems.map((it) => (it.id === target.id ? enriched : it))
    }
  }

  return { updatedTasks, cancelledTasks, completedTasks, workingItems }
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

export function findNextOpenSlot(durationMin, existingItems, tzCtx, earliestStartMs = null) {
  const durMs = Math.max(15, durationMin || 60) * 60 * 1000
  const busy = existingItems
    .filter((it) => it.start_time && it.end_time && it.status !== 'cancelled' && it.status !== 'completed')
    .map((it) => ({
      start: new Date(it.start_time).getTime(),
      end: new Date(it.end_time).getTime(),
    }))
    .filter((b) => !Number.isNaN(b.start) && !Number.isNaN(b.end))

  const baseMs = Math.max(
    tzCtx.now.getTime() + 15 * 60000,
    earliestStartMs ? earliestStartMs + 30 * 60000 : 0
  )
  // Start checking from the next 30-minute boundary
  let cursor = new Date(Math.ceil(baseMs / (30 * 60000)) * (30 * 60000))

  for (let i = 0; i < 672; i++) {
    const localHour = new Date(cursor.getTime() + tzCtx.offsetMinutes * 60000).getUTCHours()
    if (localHour >= 8 && localHour < 22) {
      const slotStart = cursor.getTime()
      const slotEnd = slotStart + durMs
      const overlaps = busy.some((b) => slotStart < b.end && slotEnd > b.start)
      if (!overlaps) {
        return {
          startIso: new Date(slotStart).toISOString(),
          endIso: new Date(slotEnd).toISOString(),
        }
      }
    }
    cursor = new Date(cursor.getTime() + 30 * 60000)
  }

  return {
    startIso: cursor.toISOString(),
    endIso: new Date(cursor.getTime() + durMs).toISOString(),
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
      : row.duration_minutes || 60

  const enriched = {
    ...row,
    duration_minutes: durationMinutes,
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

function isDuplicateCandidate(existing, candidateTitle, candidateStartIso, hasExplicitStart = true, offsetMinutes = 330) {
  if (!existing || existing.status === 'cancelled') return false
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
    if (!hasExplicitStart || sameTime || sameDay || diffMin <= 24 * 60) {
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
      isDuplicateCandidate(k, item.title, item.start_time, !!item.start_time, offsetMinutes)
    )
    if (!dup) kept.push(item)
  }
  return kept.sort((a, b) => new Date(a.start_time || 0) - new Date(b.start_time || 0))
}

export async function saveExtractedTasks(supabase, userId, tasks, tzCtx) {
  if (!Array.isArray(tasks) || tasks.length === 0) return { saved: [], repeated: [] }

  let existing = []
  if (supabase) {
    try {
      const { data } = await supabase
        .from('schedule_items')
        .select('*')
        .eq('user_id', userId)
        .neq('status', 'cancelled')
      if (Array.isArray(data)) existing = data
    } catch (err) {
      console.warn('Could not read existing schedule_items:', err.message)
    }
  }

  const saved = []
  const repeated = []
  const workingList = [...existing]

  for (const raw of tasks) {
    const title = (raw?.title || '').trim()
    if (!title) continue

    const durationMin = Math.max(15, Math.min(720, Number(raw.duration_minutes) || 60))
    let startIso = normalizeIso(raw.start_time, tzCtx.offsetStr)
    let endIso = normalizeIso(raw.end_time, tzCtx.offsetStr)
    const hasExplicitStart = Boolean(startIso)

    if (startIso && (!endIso || new Date(endIso).getTime() <= new Date(startIso).getTime())) {
      endIso = new Date(new Date(startIso).getTime() + durationMin * 60000).toISOString()
    }

    if (!startIso) {
      const slot = findNextOpenSlot(durationMin, workingList, tzCtx)
      startIso = slot.startIso
      endIso = slot.endIso
    }

    // Check against active (non-completed) items for repeated tasks
    const matchedExisting = workingList.find(
      (it) =>
        it.status !== 'completed' &&
        isDuplicateCandidate(it, title, startIso, hasExplicitStart, tzCtx.offsetMinutes)
    )
    if (matchedExisting) {
      repeated.push(enrichScheduleItem({ ...matchedExisting, matched_input_title: title }))
      continue
    }

    const deadlineIso = normalizeIso(raw.deadline, tzCtx.offsetStr)
    const movability = raw.movability || 'fluid'
    const flexibility = movability !== 'immovable'
    const priority = Math.max(1, Math.min(4, Number(raw.priority) || 3))
    const taskType = raw.task_type || raw.category || 'task'

    const noteParts = []
    if (raw.venue) noteParts.push(`Venue: ${raw.venue}`)
    if (raw.transition_reason) noteParts.push(raw.transition_reason)

    const rowToInsert = {
      user_id: userId,
      title,
      task_type: taskType,
      start_time: startIso,
      end_time: endIso,
      deadline: deadlineIso,
      priority,
      flexibility,
      status: 'scheduled',
      completion_note: noteParts.length > 0 ? noteParts.join(' · ') : null,
    }

    if (supabase) {
      const { data, error } = await supabase
        .from('schedule_items')
        .insert(rowToInsert)
        .select()
        .single()

      if (error) {
        console.warn('Supabase insert schedule_items error:', error.message)
        const fallback = enrichScheduleItem({
          id: `temp-${Date.now()}-${saved.length}`,
          ...rowToInsert,
          movability,
          transition_reason: raw.transition_reason || null,
        })
        saved.push(fallback)
        workingList.push(fallback)
      } else if (data) {
        const enriched = enrichScheduleItem({
          ...data,
          movability,
          transition_reason: raw.transition_reason || null,
        })
        saved.push(enriched)
        workingList.push(enriched)
      }
    } else {
      const fallback = enrichScheduleItem({
        id: `local-${Date.now()}-${saved.length}`,
        ...rowToInsert,
        movability,
        transition_reason: raw.transition_reason || null,
      })
      saved.push(fallback)
      workingList.push(fallback)
    }
  }

  return { saved, repeated }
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
  const rescheduledItems = activeList.filter((it) => Boolean(it.auto_rescheduled))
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

// ── Cronos Adaptive Day Repair (Vercel JS) ──────────────────────────────────

function isFixedCommitmentJS(item) {
  if (!item) return false
  if (item.flexibility === false || item.controllability === 'external' || item.movability === 'immovable') return true
  const tt = String(item.task_type || '').toLowerCase()
  if (['fixed', 'exam', 'class', 'lecture', 'meeting', 'appointment', 'family', 'movie'].includes(tt)) return true
  const tl = String(item.title || '').toLowerCase()
  if (/(college|lecture|class|exam|midterm|final|meeting|doctor|dentist|interview|wedding)/i.test(tl) && !/(study|prep|prepare|revision|homework)/i.test(tl)) {
    return true
  }
  return false
}

export async function runCronosRepairJS(supabase, userId, allItems, disruptionItem, tzCtx, { wakeTime = '07:30', sleepTime = '23:00', autoApply = true, notify = true } = {}) {
  const active = allItems.filter((it) => it && it.status !== 'cancelled' && it.start_time && it.end_time)
  if (disruptionItem && !active.some((it) => it.id && it.id === disruptionItem.id)) {
    active.push(disruptionItem)
  }

  let target = disruptionItem
  if (!target) {
    const sorted = [...active].sort((a, b) => new Date(a.start_time) - new Date(b.start_time))
    for (let i = 0; i < sorted.length && !target; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const s1 = new Date(sorted[i].start_time).getTime(), e1 = new Date(sorted[i].end_time).getTime()
        const s2 = new Date(sorted[j].start_time).getTime(), e2 = new Date(sorted[j].end_time).getTime()
        if (s1 < e2 && e1 > s2) {
          target = isFixedCommitmentJS(sorted[j]) ? sorted[j] : sorted[i]
          break
        }
      }
    }
  }

  if (!target) {
    return { repaired: false, conflicts_detected: 0, affected_tasks: [], preserved_commitments: [], changes: [], explanation: 'No schedule conflicts or disruptions detected.' }
  }

  const targetDayStr = itemLocalDate(target, tzCtx.offsetMinutes)
  const dayItems = active.filter((it) => itemLocalDate(it, tzCtx.offsetMinutes) === targetDayStr)

  const preserved = []
  const flexible = []
  for (const it of dayItems) {
    if ((target.id && it.id === target.id) || isFixedCommitmentJS(it)) preserved.push(it)
    else flexible.push(it)
  }

  const affected = []
  const cleanFlex = []
  for (const ft of flexible) {
    const fs = new Date(ft.start_time).getTime(), fe = new Date(ft.end_time).getTime()
    const clashes = preserved.filter((p) => fs < new Date(p.end_time).getTime() && fe > new Date(p.start_time).getTime())
    if (clashes.length > 0) affected.push({ task: ft, clashes })
    else cleanFlex.push(ft)
  }

  if (affected.length === 0) {
    return {
      repaired: false,
      conflicts_detected: 0,
      affected_tasks: [],
      preserved_commitments: preserved.map((p) => ({ id: p.id, title: p.title, start_time: p.start_time, end_time: p.end_time })),
      changes: [],
      explanation: `Detected '${target.title}' with no overlapping personal tasks.`,
    }
  }

  const [wh, wm] = wakeTime.split(':').map(Number)
  const [sh, sm] = sleepTime.split(':').map(Number)
  const dayStartMs = new Date(`${targetDayStr}T${String(wh).padStart(2, '0')}:${String(wm).padStart(2, '0')}:00${tzCtx.offsetStr}`).getTime()
  const dayEndMs = new Date(`${targetDayStr}T${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}:00${tzCtx.offsetStr}`).getTime()

  const computeFreeDaySlots = (occupied) => {
    const busy = occupied
      .map((it) => [Math.max(dayStartMs, new Date(it.start_time).getTime()), Math.min(dayEndMs, new Date(it.end_time).getTime())])
      .filter(([s, e]) => e > s)
      .sort((a, b) => a[0] - b[0])
    const merged = []
    for (const [bs, be] of busy) {
      if (merged.length && bs <= merged[merged.length - 1][1]) merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], be)
      else merged.push([bs, be])
    }
    const free = []
    let cur = dayStartMs
    for (const [bs, be] of merged) {
      if (bs > cur && (bs - cur) / 60000 >= 15) free.push({ start: cur, end: bs, minutes: Math.round((bs - cur) / 60000) })
      cur = Math.max(cur, be)
    }
    if (dayEndMs > cur && (dayEndMs - cur) / 60000 >= 15) free.push({ start: cur, end: dayEndMs, minutes: Math.round((dayEndMs - cur) / 60000) })
    return free
  }

  const fmtTime = (ms) => new Intl.DateTimeFormat('en-US', { timeZone: tzCtx.tzName, hour: 'numeric', minute: '2-digit' }).format(new Date(ms))
  const freeSlotsInitial = computeFreeDaySlots([...preserved, ...cleanFlex])
  const occupiedRunning = [...preserved, ...cleanFlex]
  const changes = []

  for (const { task, clashes } of affected) {
    const origS = new Date(task.start_time).getTime()
    const origE = new Date(task.end_time).getTime()
    const durMin = Number(task.duration_minutes) || Math.max(15, Math.round((origE - origS) / 60000))
    const durMs = durMin * 60000

    const freeNow = computeFreeDaySlots(occupiedRunning).filter((s) => s.minutes >= durMin)
    freeNow.sort((a, b) => {
      const da = Math.abs(a.start - origS), db = Math.abs(b.start - origS)
      if (da !== db) return da - db
      return (a.start >= origS ? 0 : 1) - (b.start >= origS ? 0 : 1)
    })

    let newStartMs, newEndMs
    if (freeNow.length > 0) {
      newStartMs = freeNow[0].start
      newEndMs = newStartMs + durMs
    } else {
      const fallback = findNextOpenSlot(durMin, occupiedRunning, tzCtx, origS)
      newStartMs = new Date(fallback.startIso).getTime()
      newEndMs = new Date(fallback.endIso).getTime()
    }

    const oldDisp = `${fmtTime(origS)}–${fmtTime(origE)}`
    const newDisp = `${fmtTime(newStartMs)}–${fmtTime(newEndMs)}`
    const reason = `Moved '${task.title}' from ${oldDisp} to ${newDisp} due to conflict with fixed commitment '${clashes.map((c) => c.title).join(', ')}'.`

    const upd = {
      start_time: new Date(newStartMs).toISOString(),
      end_time: new Date(newEndMs).toISOString(),
      status: 'rescheduled',
      completion_note: reason,
    }
    if (autoApply && supabase && task.id) {
      await supabase.from('schedule_items').update(upd).eq('id', task.id).eq('user_id', userId)
    }
    occupiedRunning.push({ ...task, ...upd })
    changes.push({
      task_id: task.id,
      title: task.title,
      conflicted_with: clashes.map((c) => c.title),
      old_start: task.start_time,
      old_end: task.end_time,
      new_start: upd.start_time,
      new_end: upd.end_time,
      old_display: oldDisp,
      new_display: newDisp,
      priority: task.priority || 3,
      reason,
    })
  }

  const preservedSummary = preserved.map((p) => ({
    id: p.id,
    title: p.title,
    start_time: p.start_time,
    end_time: p.end_time,
    display: `${fmtTime(new Date(p.start_time).getTime())}–${fmtTime(new Date(p.end_time).getTime())}`,
  }))
  const freeSummary = freeSlotsInitial.map((s) => ({
    start: new Date(s.start).toISOString(),
    end: new Date(s.end).toISOString(),
    minutes: s.minutes,
    display: `${fmtTime(s.start)}–${fmtTime(s.end)} (${s.minutes}m)`,
  }))

  const changesText = changes.map((c) => `Moved '${c.title}' from ${c.old_display} to ${c.new_display}.`).join(' ')
  const explanation = `Cronos Adaptive Day Repair: Detected '${target.title}'. Preserved fixed commitments: ${preservedSummary.map((p) => `${p.title} (${p.display})`).join(', ')}. ${changesText}`

  let notifRes = null
  if (autoApply && notify) {
    notifRes = await notifyUserJS(supabase, userId, {
      title: `Schedule Repaired: ${target.title}`,
      body: explanation,
      eventType: 'cronos_repair',
    })
  }

  if (autoApply && supabase) {
    try {
      await supabase.from('repair_proposals').insert({
        user_id: userId,
        proposals: changes,
        accepted: true,
        accepted_idx: 0,
        agent_reasoning: explanation,
      })
    } catch {}
  }

  return {
    repaired: true,
    conflicts_detected: changes.length,
    disruption: { id: target.id, title: target.title, start_time: target.start_time, end_time: target.end_time },
    preserved_commitments: preservedSummary,
    available_slots_found: freeSummary,
    affected_tasks: changes.map((c) => c.title),
    changes,
    validation: { valid: true, errors: [] },
    explanation,
    notification: notifRes,
  }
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

