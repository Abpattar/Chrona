/**
 * Chrona Authoritative Constraint-Aware Scheduling, Validation & Cronos Recovery Engine
 * =====================================================================================
 * Shared deterministic core used by all production serverless endpoints (chat, voice,
 * upload, manual create/update, auto-reschedule, Cronos repair).
 *
 * Enforces:
 * - Immovable fixed commitments & completed tasks
 * - Wake/sleep windows & unavailable periods
 * - Hard deadlines (never silently mutated or violated)
 * - Earliest Deadline First (EDF) + Priority + Dynamic Urgency + Dependencies + Preferences
 * - Meaningful task splitting (only for splittable tasks) & multi-day scheduling
 * - Alternative rearrangement search before declaring a task unschedulable
 * - Complete plan validation & atomic rollback persistence
 */

export function parseIsoMs(val) {
  if (!val) return NaN
  if (val instanceof Date) return val.getTime()
  const s = String(val).trim()
  if (!s) return NaN
  const ms = new Date(s).getTime()
  return Number.isNaN(ms) ? NaN : ms
}

export function isFixedCommitmentJS(item) {
  if (!item) return false
  if (item.status === 'completed') return true
  if (item.flexibility === false || item.controllability === 'external' || item.movability === 'immovable') {
    return true
  }
  const tt = String(item.task_type || '').toLowerCase()
  if (['fixed', 'exam', 'class', 'lecture', 'meeting', 'appointment', 'family', 'movie', 'external_calendar'].includes(tt)) {
    return true
  }
  const tl = String(item.title || '').toLowerCase()
  if (/(college|lecture|class|exam|midterm|final|meeting|doctor|dentist|interview|wedding)/i.test(tl) &&
      !/(study|prep|prepare|revision|homework|assignment)/i.test(tl)) {
    return true
  }
  return false
}

export function isSplittableTaskJS(item) {
  if (!item || isFixedCommitmentJS(item)) return false
  if (item.splittable === false) return false
  const tt = String(item.task_type || '').toLowerCase()
  if (['workout', 'gym', 'meeting', 'exam', 'class', 'lecture', 'appointment', 'meal', 'family', 'movie'].includes(tt)) {
    return false
  }
  const tl = String(item.title || '').toLowerCase()
  if (/\b(gym|workout|run|jog|yoga|dinner|lunch|breakfast|meeting|movie|exam|doctor|dentist)\b/i.test(tl) &&
      !/(study|prep|assignment|project|coding|essay|report|reading|research)/i.test(tl)) {
    return false
  }
  return true
}

export function requiredGapMinutesBetween(prevItem, nextItem) {
  if (!prevItem || !nextItem) return 0
  if (nextItem.strict_time || nextItem.skip_recovery_buffer) return 0
  const explicitBuf = Math.max(
    Number(prevItem.buffer_after_minutes || 0),
    Number(nextItem.buffer_before_minutes || 0)
  )
  if (explicitBuf > 0) return explicitBuf

  const pType = String(prevItem.task_type || '').toLowerCase()
  const pTitle = String(prevItem.title || '').toLowerCase()
  const isPrevStressfulExam =
    ['exam', 'interview'].includes(pType) ||
    (/\b(exam|midterm|final|interview)\b/i.test(pTitle) && !/\b(study|prep|prepare|revision)\b/i.test(pTitle))
  if (isPrevStressfulExam) return 35

  const v1 = String(prevItem.venue || prevItem.location || '').trim().toLowerCase()
  const v2 = String(nextItem.venue || nextItem.location || '').trim().toLowerCase()
  if (v1 && v2 && v1 !== v2 && v1 !== 'home' && v2 !== 'home') {
    return 15
  }
  return 0
}

export function localDateStrFromMs(ms, offsetMinutes = 330) {
  return new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 10)
}

export function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0))
  return dt.toISOString().slice(0, 10)
}

function parseHhMm(hhmm, fallback = [7, 30]) {
  const parts = String(hhmm || '').split(':').map(Number)
  if (parts.length >= 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
    return [Math.max(0, Math.min(23, parts[0])), Math.max(0, Math.min(59, parts[1]))]
  }
  return fallback
}

export function buildWorkingWindowsJS({
  startDateStr,
  horizonDays = 14,
  wakeTime = '06:00',
  sleepTime = '23:00',
  unavailableWindows = [],
  tzCtx,
  minStartMs = null,
}) {
  const [wh, wm] = parseHhMm(wakeTime, [6, 0])
  const [sh, sm] = parseHhMm(sleepTime, [23, 0])
  const offsetStr = tzCtx?.offsetStr || '+05:30'
  const windows = []

  // Normalize unavailable intervals into [startMs, endMs] across horizon
  const unavailAbs = []
  for (const uw of unavailableWindows || []) {
    if (!uw) continue
    const us = parseIsoMs(uw.start_time || uw.start)
    const ue = parseIsoMs(uw.end_time || uw.end)
    if (!Number.isNaN(us) && !Number.isNaN(ue) && ue > us) {
      unavailAbs.push([us, ue])
    }
  }

  for (let d = 0; d < horizonDays; d++) {
    const dayStr = addDaysToDateStr(startDateStr, d)
    const wStart = new Date(`${dayStr}T${String(wh).padStart(2, '0')}:${String(wm).padStart(2, '0')}:00${offsetStr}`).getTime()
    const wEnd = new Date(`${dayStr}T${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}:00${offsetStr}`).getTime()
    if (Number.isNaN(wStart) || Number.isNaN(wEnd) || wEnd <= wStart) continue

    let effectiveStart = wStart
    if (d === 0 && minStartMs && minStartMs > effectiveStart) {
      effectiveStart = minStartMs
    }
    if (effectiveStart >= wEnd) continue

    const dayBlocked = []
    for (const [us, ue] of unavailAbs) {
      if (ue > effectiveStart && us < wEnd) {
        dayBlocked.push([Math.max(effectiveStart, us), Math.min(wEnd, ue)])
      }
    }
    for (const uw of unavailableWindows || []) {
      if (!uw) continue
      const ds = uw.daily_start || (typeof uw.start === 'string' && /^\d{1,2}:\d{2}$/.test(uw.start.trim()) ? uw.start : null)
      const de = uw.daily_end || (typeof uw.end === 'string' && /^\d{1,2}:\d{2}$/.test(uw.end.trim()) ? uw.end : null)
      if (!ds || !de) continue
      const [uh1, um1] = parseHhMm(ds, [0, 0])
      const [uh2, um2] = parseHhMm(de, [0, 0])
      const bs = new Date(`${dayStr}T${String(uh1).padStart(2, '0')}:${String(um1).padStart(2, '0')}:00${offsetStr}`).getTime()
      const be = new Date(`${dayStr}T${String(uh2).padStart(2, '0')}:${String(um2).padStart(2, '0')}:00${offsetStr}`).getTime()
      if (!Number.isNaN(bs) && !Number.isNaN(be) && be > bs) {
        dayBlocked.push([Math.max(effectiveStart, bs), Math.min(wEnd, be)])
      }
    }

    const subtracted = subtractIntervals([[effectiveStart, wEnd]], dayBlocked)
    for (const [s, e] of subtracted) {
      if (e - s >= 15 * 60000) {
        windows.push({ start: s, end: e, dayStr })
      }
    }
  }
  return windows
}

export function subtractIntervals(baseIntervals, busyIntervals) {
  const busy = (busyIntervals || [])
    .filter(([s, e]) => !Number.isNaN(s) && !Number.isNaN(e) && e > s)
    .sort((a, b) => a[0] - b[0])

  const mergedBusy = []
  for (const [bs, be] of busy) {
    if (mergedBusy.length && bs <= mergedBusy[mergedBusy.length - 1][1]) {
      mergedBusy[mergedBusy.length - 1][1] = Math.max(mergedBusy[mergedBusy.length - 1][1], be)
    } else {
      mergedBusy.push([bs, be])
    }
  }

  const out = []
  for (const [wStart, wEnd] of baseIntervals) {
    if (wEnd <= wStart) continue
    let cur = wStart
    for (const [bs, be] of mergedBusy) {
      if (be <= cur) continue
      if (bs >= wEnd) break
      if (bs > cur) out.push([cur, Math.min(bs, wEnd)])
      cur = Math.max(cur, be)
      if (cur >= wEnd) break
    }
    if (cur < wEnd) out.push([cur, wEnd])
  }
  return out
}

export function detectFixedConflictsJS(fixedItems = []) {
  const normalized = (fixedItems || [])
    .map((it) => ({ item: it, start: parseIsoMs(it.start_time || it.start), end: parseIsoMs(it.end_time || it.end) }))
    .filter((x) => !Number.isNaN(x.start) && !Number.isNaN(x.end) && x.end > x.start)
    .sort((a, b) => a.start - b.start)

  const conflicts = []
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      const a = normalized[i]
      const b = normalized[j]
      if (a.start < b.end && a.end > b.start) {
        const overlapMin = Math.round((Math.min(a.end, b.end) - Math.max(a.start, b.start)) / 60000)
        conflicts.push({
          a_id: a.item.id || a.item.title,
          a_title: a.item.title || 'Fixed commitment',
          b_id: b.item.id || b.item.title,
          b_title: b.item.title || 'Fixed commitment',
          overlap_minutes: overlapMin,
          message: `Fixed commitments overlap: '${a.item.title}' and '${b.item.title}' (${overlapMin}m conflict).`,
        })
      }
    }
  }
  return conflicts
}

export function validatePlanJS(
  plan = [],
  fixedItems = [],
  workingWindows = [],
  { originalFixedMap = null, expectedDurations = null, checkFixedInternal = false } = {}
) {
  const errors = []
  const parsedPlan = []

  for (const it of plan || []) {
    const start = parseIsoMs(it.start ?? it.start_time)
    const end = parseIsoMs(it.end ?? it.end_time)
    const label = it.title || it.task_id || it.id || 'unknown'
    if (Number.isNaN(start) || Number.isNaN(end)) {
      errors.push(`Task '${label}': invalid or missing start/end timestamp`)
      continue
    }
    if (end <= start) {
      errors.push(`Task '${label}': end must be after start`)
      continue
    }
    const dl = it.deadline ? parseIsoMs(it.deadline) : NaN
    parsedPlan.push({
      raw: it,
      task_id: it.task_id || it.id || label,
      group_id: it.split_group_id || it.parent_task_id || it.task_id || it.id || label,
      title: label,
      start,
      end,
      deadline: Number.isNaN(dl) ? null : dl,
    })
  }

  const parsedFixed = []
  for (const f of fixedItems || []) {
    const start = parseIsoMs(f.start ?? f.start_time)
    const end = parseIsoMs(f.end ?? f.end_time)
    if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
      parsedFixed.push({ raw: f, id: f.id || f.title, title: f.title || 'Fixed commitment', start, end })
    }
  }

  // 1. No overlaps inside plan (+ transition buffer check)
  const byStart = [...parsedPlan].sort((a, b) => a.start - b.start)
  for (let i = 0; i < byStart.length; i++) {
    for (let j = i + 1; j < byStart.length; j++) {
      const a = byStart[i], b = byStart[j]
      if (a.start < b.end && a.end > b.start) {
        errors.push(`Overlap: '${a.title}' overlaps '${b.title}'`)
      } else {
        const gapMin = (b.start - a.end) / 60000
        const reqGap = requiredGapMinutesBetween(a.raw, b.raw)
        if (gapMin >= 0 && gapMin < reqGap) {
          errors.push(`Buffer violation: '${a.title}' -> '${b.title}' has ${Math.round(gapMin)}m gap, needs ${reqGap}m`)
        }
      }
    }
  }

  // 2. Plan must not overlap any fixed or completed item
  for (const p of parsedPlan) {
    for (const f of parsedFixed) {
      if (p.task_id && f.id && String(p.task_id) === String(f.id)) continue
      if (p.start < f.end && p.end > f.start) {
        errors.push(`Task '${p.title}' overlaps fixed commitment '${f.title}'`)
      }
    }
  }

  // 3. Working windows (wake/sleep & unavailable periods)
  if (Array.isArray(workingWindows) && workingWindows.length > 0) {
    for (const p of parsedPlan) {
      const inside = workingWindows.some((w) => w.start <= p.start && p.end <= w.end)
      if (!inside) {
        errors.push(`Task '${p.title}' falls outside allowed waking/working hours or inside an unavailable period`)
      }
    }
  }

  // 4. Hard deadline enforcement
  for (const p of parsedPlan) {
    if (p.deadline !== null && p.end > p.deadline) {
      errors.push(`Task '${p.title}' finishes after its deadline`)
    }
  }

  // 5. Fixed / completed anchor immutability check
  if (originalFixedMap && typeof originalFixedMap === 'object') {
    for (const f of parsedFixed) {
      const orig = originalFixedMap[String(f.id)]
      if (orig && (orig.start !== f.start || orig.end !== f.end)) {
        errors.push(`Fixed/completed commitment '${f.title}' was modified`)
      }
    }
  }

  // 6. Duration preservation check
  if (expectedDurations && typeof expectedDurations === 'object') {
    const totals = {}
    for (const p of parsedPlan) {
      totals[p.group_id] = (totals[p.group_id] || 0) + Math.round((p.end - p.start) / 60000)
    }
    for (const [gid, expectedMin] of Object.entries(expectedDurations)) {
      if (totals[gid] !== undefined && Math.abs(totals[gid] - Number(expectedMin)) > 1) {
        errors.push(`Task '${gid}' duration changed (${totals[gid]}m != expected ${expectedMin}m)`)
      }
    }
  }

  // 7. Conflicting fixed commitments
  const flexErrors = [...errors]
  const fixedConflicts = detectFixedConflictsJS(fixedItems)
  if (checkFixedInternal && fixedConflicts.length > 0) {
    for (const fc of fixedConflicts) errors.push(fc.message)
  }

  return {
    valid: errors.length === 0,
    flex_valid: flexErrors.length === 0,
    errors,
    fixed_conflicts: fixedConflicts,
  }
}

function computeUrgencyScore(durationMin, deadlineMs, refMs) {
  if (!deadlineMs || Number.isNaN(deadlineMs)) return 0.1
  const remMin = Math.max(1, (deadlineMs - refMs) / 60000)
  return Number((durationMin / remMin).toFixed(3))
}

function buildEffectiveTasksWithDependencies(tasks, defaultHorizonEndMs, refMs) {
  const byKey = new Map()
  const list = (tasks || []).map((t, idx) => {
    const key = String(t.id || t._tempId || t.title || `t_${idx}`).trim().toLowerCase()
    const dlMs = parseIsoMs(t.deadline)
    const copy = {
      ...t,
      _idx: idx,
      _key: key,
      _titleKey: String(t.title || '').trim().toLowerCase(),
      _durMin: Math.max(15, Math.min(720, Number(t.duration_minutes) || 60)),
      _prio: Math.max(1, Math.min(4, Number(t.priority) || 3)),
      _deadlineMs: Number.isNaN(dlMs) ? null : dlMs,
      _effDeadlineMs: Number.isNaN(dlMs) ? defaultHorizonEndMs : dlMs,
      _prefStartMs: parseIsoMs(t.preferred_start || t.start_time),
    }
    byKey.set(key, copy)
    if (copy._titleKey) byKey.set(copy._titleKey, copy)
    return copy
  })

  // Propagate stricter deadlines backwards through dependency chains: prereq must finish before dependent
  for (let pass = 0; pass < list.length; pass++) {
    for (const t of list) {
      const deps = Array.isArray(t.depends_on) ? t.depends_on : (t.depends_on ? [t.depends_on] : [])
      for (const d of deps) {
        const prereq = byKey.get(String(d).trim().toLowerCase())
        if (prereq && prereq._idx !== t._idx) {
          const bound = t._effDeadlineMs - t._durMin * 60000
          if (bound < prereq._effDeadlineMs) prereq._effDeadlineMs = bound
          if (t._prio < prereq._prio) prereq._prio = t._prio
        }
      }
    }
  }

  // Topological level calculation
  const levelCache = new Map()
  const getLevel = (t, visiting = new Set()) => {
    if (levelCache.has(t._idx)) return levelCache.get(t._idx)
    if (visiting.has(t._idx)) return 0
    visiting.add(t._idx)
    const deps = Array.isArray(t.depends_on) ? t.depends_on : (t.depends_on ? [t.depends_on] : [])
    let maxParent = -1
    for (const d of deps) {
      const p = byKey.get(String(d).trim().toLowerCase())
      if (p && p._idx !== t._idx) maxParent = Math.max(maxParent, getLevel(p, visiting))
    }
    visiting.delete(t._idx)
    levelCache.set(t._idx, maxParent + 1)
    return maxParent + 1
  }

  for (const t of list) {
    t._topoLevel = getLevel(t)
    t._urgency = computeUrgencyScore(t._durMin, t._effDeadlineMs, refMs)
  }

  // Sort by topological level -> explicit deadline (EDF) -> priority -> urgency desc -> original order
  list.sort((a, b) => {
    if (a._topoLevel !== b._topoLevel) return a._topoLevel - b._topoLevel
    const aHasDl = a._deadlineMs !== null
    const bHasDl = b._deadlineMs !== null
    if (aHasDl !== bHasDl) return aHasDl ? -1 : 1
    if (aHasDl && bHasDl && a._effDeadlineMs !== b._effDeadlineMs) return a._effDeadlineMs - b._effDeadlineMs
    if (a._prio !== b._prio) return a._prio - b._prio
    if (a._urgency !== b._urgency) return b._urgency - a._urgency
    return a._idx - b._idx
  })

  return list
}

function getSlotTimePreferenceScore(slotStartMs, prefPeriod, tzCtx) {
  if (!prefPeriod) return 0
  const localH = new Date(slotStartMs + (tzCtx?.offsetMinutes || 330) * 60000).getUTCHours()
  const band = localH < 12 ? 'morning' : (localH < 17 ? 'afternoon' : (localH < 21 ? 'evening' : 'night'))
  return band === prefPeriod ? -25 : 0
}

export function findBestWindowForDuration({
  durMin,
  workingWindows,
  occupied,
  earliestMs,
  deadlineMs,
  preferStartMs,
  prefPeriod,
  tzCtx,
  taskObj,
}) {
  const durMs = durMin * 60000
  const busyIntervals = occupied.map((occ) => {
    const os = parseIsoMs(occ.start_time ?? occ.start)
    const oe = parseIsoMs(occ.end_time ?? occ.end)
    const gapAfter = requiredGapMinutesBetween(occ, taskObj) * 60000
    const gapBefore = requiredGapMinutesBetween(taskObj, occ) * 60000
    return [os - gapBefore, oe + gapAfter]
  })
  const freeWindows = subtractIntervals(
    workingWindows.map((w) => [w.start, w.end]),
    busyIntervals
  )

  const candidates = []
  for (const [fs, fe] of freeWindows) {
    const startBound = Math.max(fs, earliestMs)
    const endBound = deadlineMs ? Math.min(fe, deadlineMs) : fe
    if (endBound - startBound < durMs) continue

    // If task has a preferred start inside this free window, score that exact offset too
    if (preferStartMs && !Number.isNaN(preferStartMs) && preferStartMs >= startBound && preferStartMs + durMs <= endBound) {
      candidates.push({ start: preferStartMs, end: preferStartMs + durMs, prefMatch: true })
    }
    candidates.push({ start: startBound, end: startBound + durMs, prefMatch: false })
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    if (a.prefMatch !== b.prefMatch) return a.prefMatch ? -1 : 1
    if (preferStartMs && !Number.isNaN(preferStartMs)) {
      const da = Math.abs(a.start - preferStartMs)
      const db = Math.abs(b.start - preferStartMs)
      if (da !== db) return da - db
      const fa = a.start >= preferStartMs ? 0 : 1
      const fb = b.start >= preferStartMs ? 0 : 1
      if (fa !== fb) return fa - fb
    }
    const sa = a.start + getSlotTimePreferenceScore(a.start, prefPeriod, tzCtx) * 60000
    const sb = b.start + getSlotTimePreferenceScore(b.start, prefPeriod, tzCtx) * 60000
    return sa - sb
  })

  return candidates[0]
}

function trySplitPlacement({
  task,
  workingWindows,
  occupied,
  earliestMs,
  deadlineMs,
  tzCtx,
}) {
  if (!isSplittableTaskJS(task)) return null
  const totalDur = Math.max(15, Number(task._durMin || task.duration_minutes) || 60)
  if (totalDur < 45) return null

  const minBlock = totalDur >= 90 ? 30 : 25
  const busyIntervals = occupied.map((occ) => {
    const os = parseIsoMs(occ.start_time ?? occ.start)
    const oe = parseIsoMs(occ.end_time ?? occ.end)
    const gapAfter = requiredGapMinutesBetween(occ, task) * 60000
    const gapBefore = requiredGapMinutesBetween(task, occ) * 60000
    return [os - gapBefore, oe + gapAfter]
  })
  const freeWindows = subtractIntervals(
    workingWindows.map((w) => [w.start, w.end]),
    busyIntervals
  )

  const usable = []
  for (const [fs, fe] of freeWindows) {
    const s = Math.max(fs, earliestMs)
    const e = deadlineMs ? Math.min(fe, deadlineMs) : fe
    const mins = Math.floor((e - s) / 60000)
    if (mins >= minBlock) usable.push({ start: s, end: e, mins })
  }

  let remaining = totalDur
  const blocks = []
  for (const slot of usable) {
    if (remaining <= 0) break
    const take = Math.min(remaining, slot.mins)
    if (take < minBlock && remaining >= minBlock) continue
    const finalTake = remaining < minBlock ? remaining : take
    if (slot.mins < finalTake) continue
    blocks.push({
      start: slot.start,
      end: slot.start + finalTake * 60000,
      duration_minutes: finalTake,
    })
    remaining -= finalTake
    if (blocks.length >= 3 && remaining > 0) break
  }

  if (remaining > 0 || blocks.length < 2) return null
  const sumMin = blocks.reduce((acc, b) => acc + b.duration_minutes, 0)
  if (sumMin !== totalDur) return null
  return blocks
}

/**
 * Unified Constraint-Aware Batch Scheduler (EDF + Priority + Dependencies + Splitting + Rearrangement)
 */
export function scheduleBatchEDFJS({
  existingItems = [],
  incomingTasks = [],
  userPrefs = {},
  tzCtx,
  horizonDays = 14,
  minStartMs = null,
}) {
  const wakeTime = userPrefs.wake_time || '06:00'
  const sleepTime = userPrefs.sleep_time || '23:00'
  const unavailableWindows = Array.isArray(userPrefs.unavailable_windows) ? userPrefs.unavailable_windows : []
  const nowMs = tzCtx?.now ? tzCtx.now.getTime() : Date.now()

  const activeExisting = (existingItems || []).filter((it) => it && it.status !== 'cancelled' && it.status !== 'unschedulable')
  const fixedItems = activeExisting.filter((it) => isFixedCommitmentJS(it))
  const existingFlex = activeExisting.filter((it) => !isFixedCommitmentJS(it))

  const fixedConflicts = detectFixedConflictsJS(fixedItems)
  const originalFixedMap = {}
  for (const f of fixedItems) {
    const s = parseIsoMs(f.start_time)
    const e = parseIsoMs(f.end_time)
    if (!Number.isNaN(s) && !Number.isNaN(e)) {
      originalFixedMap[String(f.id || f.title)] = { start: s, end: e }
    }
  }

  // Incoming fixed commitments also claim space first
  const incomingFixed = []
  const incomingFlex = []
  for (const t of incomingTasks || []) {
    const startMs = parseIsoMs(t.start_time || t.fixed_start)
    if (isFixedCommitmentJS(t) && !Number.isNaN(startMs)) {
      const durMin = Math.max(15, Math.min(720, Number(t.duration_minutes) || 60))
      const endMsRaw = parseIsoMs(t.end_time || t.fixed_end)
      const endMs = !Number.isNaN(endMsRaw) && endMsRaw > startMs ? endMsRaw : startMs + durMin * 60000
      incomingFixed.push({ ...t, start_time: new Date(startMs).toISOString(), end_time: new Date(endMs).toISOString(), duration_minutes: Math.round((endMs - startMs) / 60000) })
    } else {
      incomingFlex.push(t)
    }
  }

  // Check if any incoming fixed commitment collides with existing fixed commitments
  const allFixed = [...fixedItems, ...incomingFixed]
  const allFixedConflicts = detectFixedConflictsJS(allFixed)

  // Determineearliest date to build working windows
  let startDateStr = tzCtx?.localDateStr || localDateStrFromMs(nowMs, tzCtx?.offsetMinutes || 330)
  const workingWindows = buildWorkingWindowsJS({
    startDateStr,
    horizonDays,
    wakeTime,
    sleepTime,
    unavailableWindows,
    tzCtx,
    minStartMs: minStartMs ?? (nowMs + 5 * 60000),
  })
  const horizonEndMs = workingWindows.length > 0 ? workingWindows[workingWindows.length - 1].end : nowMs + horizonDays * 86400000

  const orderedFlex = buildEffectiveTasksWithDependencies(incomingFlex, horizonEndMs, nowMs)
  const placements = []
  const movedExisting = []
  const unschedulable = []
  const placedByKey = new Map()
  let occupied = [...allFixed, ...existingFlex]

  const resolveEarliestForDeps = (t) => {
    let minMs = minStartMs ?? (nowMs + 5 * 60000)
    const deps = Array.isArray(t.depends_on) ? t.depends_on : (t.depends_on ? [t.depends_on] : [])
    for (const d of deps) {
      const key = String(d).trim().toLowerCase()
      const hit = placedByKey.get(key) || activeExisting.find((e) => String(e.id || '').toLowerCase() === key || String(e.title || '').trim().toLowerCase() === key)
      if (hit && hit.end_time) {
        const depEnd = parseIsoMs(hit.end_time)
        if (!Number.isNaN(depEnd)) {
          minMs = Math.max(minMs, depEnd + requiredGapMinutesBetween(hit, t) * 60000)
        }
      }
    }
    return minMs
  }

  for (const task of orderedFlex) {
    const depEarliest = resolveEarliestForDeps(task)
    const dlMs = task._deadlineMs
    if (dlMs !== null && dlMs - depEarliest < task._durMin * 60000) {
      unschedulable.push({
        task,
        reason: `Insufficient time before user deadline (${task.deadline}): requires ${task._durMin}m, only ${Math.max(0, Math.floor((dlMs - depEarliest) / 60000))}m available.`,
        required_minutes: task._durMin,
        available_minutes_before_deadline: Math.max(0, Math.floor((dlMs - depEarliest) / 60000)),
      })
      continue
    }

    const prefPeriod = task.preferred_period || userPrefs.preferred_period || null
    let slot = findBestWindowForDuration({
      durMin: task._durMin,
      workingWindows,
      occupied,
      earliestMs: depEarliest,
      deadlineMs: dlMs,
      preferStartMs: task._prefStartMs,
      prefPeriod,
      tzCtx,
      taskObj: task,
    })

    // Alternative arrangement search: displace lower-priority flexible existing tasks if needed to meet critical deadline!
    if (!slot) {
      const displaceable = occupied.filter(
        (it) =>
          !isFixedCommitmentJS(it) &&
          it.id &&
          Number(it.priority || 3) > task._prio &&
          (!dlMs || !it.start_time || parseIsoMs(it.start_time) < dlMs)
      )
      if (displaceable.length > 0) {
        const displacedIds = new Set(displaceable.map((d) => d.id))
        const withoutLower = occupied.filter((it) => !displacedIds.has(it.id))
        const candidateSlot = findBestWindowForDuration({
          durMin: task._durMin,
          workingWindows,
          occupied: withoutLower,
          earliestMs: depEarliest,
          deadlineMs: dlMs,
          preferStartMs: task._prefStartMs,
          prefPeriod,
          tzCtx,
          taskObj: task,
        })
        if (candidateSlot) {
          const tempOccupied = [...withoutLower, { ...task, start_time: new Date(candidateSlot.start).toISOString(), end_time: new Date(candidateSlot.end).toISOString() }]
          const rePlacedDisplaced = []
          let allRePlaced = true
          for (const d of displaceable) {
            const dDur = Math.max(15, Number(d.duration_minutes) || 60)
            const dDl = parseIsoMs(d.deadline)
            const dSlot = findBestWindowForDuration({
              durMin: dDur,
              workingWindows,
              occupied: tempOccupied,
              earliestMs: nowMs + 5 * 60000,
              deadlineMs: Number.isNaN(dDl) ? null : dDl,
              preferStartMs: parseIsoMs(d.start_time),
              prefPeriod: userPrefs.preferred_period || null,
              tzCtx,
              taskObj: d,
            })
            if (!dSlot) {
              allRePlaced = false
              break
            }
            const movedObj = {
              ...d,
              start_time: new Date(dSlot.start).toISOString(),
              end_time: new Date(dSlot.end).toISOString(),
              duration_minutes: dDur,
              status: 'rescheduled',
              auto_rescheduled: true,
              completion_note: `Moved to accommodate higher-priority/deadline task '${task.title}'`,
            }
            tempOccupied.push(movedObj)
            rePlacedDisplaced.push(movedObj)
          }
          if (allRePlaced) {
            slot = candidateSlot
            occupied = withoutLower
            for (const m of rePlacedDisplaced) {
              occupied.push(m)
              const prevIdx = movedExisting.findIndex((x) => x.id === m.id)
              if (prevIdx >= 0) movedExisting[prevIdx] = m
              else movedExisting.push(m)
            }
          }
        }
      }
    }

    if (slot) {
      const placed = {
        ...task,
        start_time: new Date(slot.start).toISOString(),
        end_time: new Date(slot.end).toISOString(),
        duration_minutes: task._durMin,
        was_shifted_from_preferred: Boolean(task._prefStartMs && !Number.isNaN(task._prefStartMs) && Math.abs(slot.start - task._prefStartMs) > 60000),
      }
      placements.push(placed)
      if (!occupied.some((x) => x === placed)) occupied.push(placed)
      placedByKey.set(task._key, placed)
      if (task._titleKey) placedByKey.set(task._titleKey, placed)
      continue
    }

    // Meaningful task splitting if contiguous slot didn't exist and task is splittable
    const splitBlocks = trySplitPlacement({
      task,
      workingWindows,
      occupied,
      earliestMs: depEarliest,
      deadlineMs: dlMs,
      tzCtx,
    })
    if (splitBlocks) {
      const groupId = task.id || `split-${task._idx}-${Date.now()}`
      splitBlocks.forEach((blk, bIdx) => {
        const part = {
          ...task,
          title: `${task.title} (Part ${bIdx + 1}/${splitBlocks.length})`,
          parent_task_id: groupId,
          split_group_id: groupId,
          start_time: new Date(blk.start).toISOString(),
          end_time: new Date(blk.end).toISOString(),
          duration_minutes: blk.duration_minutes,
          is_split_part: true,
        }
        placements.push(part)
        occupied.push(part)
        placedByKey.set(task._key, part)
        if (task._titleKey) placedByKey.set(task._titleKey, part)
      })
      continue
    }

    // Cannot place inside waking hours / before deadline without breaking constraints
    const freeBeforeDl = subtractIntervals(
      workingWindows
        .filter((w) => w.start >= depEarliest && (!dlMs || w.start < dlMs))
        .map((w) => [Math.max(w.start, depEarliest), dlMs ? Math.min(w.end, dlMs) : w.end]),
      occupied.map((o) => [parseIsoMs(o.start_time), parseIsoMs(o.end_time)])
    ).reduce((acc, [s, e]) => acc + Math.max(0, Math.floor((e - s) / 60000)), 0)

    unschedulable.push({
      task,
      reason: dlMs
        ? `Insufficient free time before deadline (${task.deadline}): needs ${task._durMin}m${isSplittableTaskJS(task) ? '' : ' contiguous'}, ${freeBeforeDl}m available within waking hours.`
        : `No conflict-free ${isSplittableTaskJS(task) ? '' : 'contiguous '}slot found within ${horizonDays}-day waking horizon (${wakeTime}–${sleepTime}).`,
      required_minutes: task._durMin,
      available_minutes_before_deadline: freeBeforeDl,
    })
  }

  // Validate complete proposed flexible plan against fixed anchors, working windows, deadlines, and durations
  const allProposedFlex = [...placements, ...movedExisting]
  const expectedDurations = {}
  for (const t of orderedFlex) {
    if (unschedulable.some((u) => u.task._idx === t._idx)) continue
    const gid = t.id || `split-${t._idx}`
    const matchingParts = placements.filter((p) => (p.split_group_id || p.id || p.title) === gid || p._idx === t._idx)
    if (matchingParts.length > 0) {
      const grp = matchingParts[0].split_group_id || matchingParts[0].id || matchingParts[0].title
      expectedDurations[grp] = t._durMin
    }
  }
  for (const m of movedExisting) {
    expectedDurations[String(m.id || m.title)] = Math.max(15, Number(m.duration_minutes) || 60)
  }
  const validation = validatePlanJS(allProposedFlex, allFixed, workingWindows, {
    originalFixedMap,
    expectedDurations,
    checkFixedInternal: true,
  })

  return {
    fixedPlacements: incomingFixed,
    placements,
    movedExisting,
    unschedulable,
    fixedConflicts: allFixedConflicts,
    validation,
  }
}

/**
 * Cronos Adaptive Recovery Engine (Authoritative JS)
 */
export function runCronosAdaptiveRepairJS({
  allItems = [],
  disruptionItem = null,
  userPrefs = {},
  tzCtx,
  horizonDays = 7,
}) {
  const wakeTime = userPrefs.wake_time || '06:00'
  const sleepTime = userPrefs.sleep_time || '23:00'
  const unavailableWindows = Array.isArray(userPrefs.unavailable_windows) ? userPrefs.unavailable_windows : []
  const offsetMin = tzCtx?.offsetMinutes ?? 330
  const nowMs = tzCtx?.now ? tzCtx.now.getTime() : Date.now()

  const active = (allItems || []).filter(
    (it) => it && it.status !== 'cancelled' && it.status !== 'unschedulable' && !Number.isNaN(parseIsoMs(it.start_time)) && !Number.isNaN(parseIsoMs(it.end_time))
  )
  if (disruptionItem && !Number.isNaN(parseIsoMs(disruptionItem.start_time))) {
    const disS = parseIsoMs(disruptionItem.start_time)
    const disE = parseIsoMs(disruptionItem.end_time) || disS + 60 * 60000
    const normalizedDis = {
      ...disruptionItem,
      start_time: new Date(disS).toISOString(),
      end_time: new Date(disE).toISOString(),
      duration_minutes: Math.round((disE - disS) / 60000),
    }
    if (!active.some((it) => it.id && normalizedDis.id && it.id === normalizedDis.id)) {
      active.push(normalizedDis)
    }
    disruptionItem = normalizedDis
  }

  // Locate target disruption or first conflicting pair
  let target = disruptionItem
  if (!target) {
    const sorted = [...active].sort((a, b) => parseIsoMs(a.start_time) - parseIsoMs(b.start_time))
    for (let i = 0; i < sorted.length && !target; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const s1 = parseIsoMs(sorted[i].start_time), e1 = parseIsoMs(sorted[i].end_time)
        const s2 = parseIsoMs(sorted[j].start_time), e2 = parseIsoMs(sorted[j].end_time)
        if (s1 < e2 && e1 > s2) {
          target = isFixedCommitmentJS(sorted[j]) ? sorted[j] : sorted[i]
          break
        }
      }
    }
  }

  const fixedAll = active.filter((it) => (target?.id && it.id === target.id) || isFixedCommitmentJS(it))
  const fixedConflicts = detectFixedConflictsJS(fixedAll)

  if (!target) {
    return {
      repaired: false,
      conflicts_detected: fixedConflicts.length,
      fixed_conflicts: fixedConflicts,
      affected_tasks: [],
      preserved_commitments: [],
      unschedulable_tasks: [],
      changes: [],
      inserts: [],
      validation: { valid: fixedConflicts.length === 0, errors: fixedConflicts.map((c) => c.message), fixed_conflicts: fixedConflicts },
      explanation: fixedConflicts.length > 0 ? fixedConflicts.map((c) => c.message).join(' ') : 'No schedule conflicts or disruptions detected.',
    }
  }

  const targetDayStr = localDateStrFromMs(parseIsoMs(target.start_time), offsetMin)
  const dayItems = active.filter((it) => localDateStrFromMs(parseIsoMs(it.start_time), offsetMin) === targetDayStr)

  const preserved = []
  const flexibleDay = []
  for (const it of dayItems) {
    if ((target.id && it.id === target.id) || isFixedCommitmentJS(it)) preserved.push(it)
    else flexibleDay.push(it)
  }

  // Also include multi-day non-conflicting fixed items when computing recovery horizon
  const allFixedOtherDays = active.filter((it) => isFixedCommitmentJS(it) && localDateStrFromMs(parseIsoMs(it.start_time), offsetMin) !== targetDayStr)
  const allPreserved = [...preserved, ...allFixedOtherDays]

  // Partition flexible tasks into directly affected vs cleanly unaffected
  const affected = []
  const cleanFlexDay = []
  for (const ft of flexibleDay) {
    const fs = parseIsoMs(ft.start_time), fe = parseIsoMs(ft.end_time)
    const clashes = preserved.filter((p) => fs < parseIsoMs(p.end_time) && fe > parseIsoMs(p.start_time))
    if (clashes.length > 0) {
      affected.push({ task: ft, clashes })
    } else {
      cleanFlexDay.push(ft)
    }
  }

  // Also check flex-vs-flex overlaps among cleanFlexDay
  cleanFlexDay.sort((a, b) => Number(a.priority || 3) - Number(b.priority || 3) || parseIsoMs(a.start_time) - parseIsoMs(b.start_time))
  const finalCleanFlexDay = []
  for (const ft of cleanFlexDay) {
    const fs = parseIsoMs(ft.start_time), fe = parseIsoMs(ft.end_time)
    const clashes = finalCleanFlexDay.filter((cf) => fs < parseIsoMs(cf.end_time) && fe > parseIsoMs(cf.start_time))
    if (clashes.length > 0) affected.push({ task: ft, clashes })
    else finalCleanFlexDay.push(ft)
  }

  const fmtTime = (ms) => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: tzCtx.tzName, hour: 'numeric', minute: '2-digit' }).format(new Date(ms))
    } catch {
      return new Date(ms).toISOString().slice(11, 16)
    }
  }

  const preservedSummary = preserved
    .sort((a, b) => parseIsoMs(a.start_time) - parseIsoMs(b.start_time))
    .map((p) => ({
      id: p.id,
      title: p.title,
      start_time: p.start_time,
      end_time: p.end_time,
      display: `${fmtTime(parseIsoMs(p.start_time))}–${fmtTime(parseIsoMs(p.end_time))}`,
    }))

  if (affected.length === 0) {
    return {
      repaired: false,
      conflicts_detected: fixedConflicts.length,
      fixed_conflicts: fixedConflicts,
      affected_tasks: [],
      preserved_commitments: preservedSummary,
      unschedulable_tasks: [],
      changes: [],
      inserts: [],
      validation: { valid: fixedConflicts.length === 0, errors: fixedConflicts.map((c) => c.message), fixed_conflicts: fixedConflicts },
      explanation: fixedConflicts.length > 0
        ? `${fixedConflicts.map((c) => c.message).join(' ')} Preserved existing fixed commitments without altering unaffected tasks.`
        : `Detected '${target.title}' with no overlapping flexible tasks.`,
    }
  }

  // Build working windows starting on targetDayStr (so recovery works symmetrically in past/future scenario tests too)
  const [wh, wm] = parseHhMm(wakeTime, [6, 0])
  const dayStartMs = new Date(`${targetDayStr}T${String(wh).padStart(2, '0')}:${String(wm).padStart(2, '0')}:00${tzCtx.offsetStr}`).getTime()
  const refMs = Math.max(dayStartMs, parseIsoMs(target.start_time))
  const workingWindows = buildWorkingWindowsJS({
    startDateStr: targetDayStr,
    horizonDays,
    wakeTime,
    sleepTime,
    unavailableWindows,
    tzCtx,
    minStartMs: dayStartMs,
  })
  const futureWindows = workingWindows

  const otherDayFlex = active.filter(
    (it) => !isFixedCommitmentJS(it) && localDateStrFromMs(parseIsoMs(it.start_time), offsetMin) !== targetDayStr
  )
  let occupiedRunning = [...allPreserved, ...finalCleanFlexDay, ...otherDayFlex]

  // Compute initial free slots on targetDayStr for explanation/reporting
  const targetDayWindows = futureWindows.filter((w) => w.dayStr === targetDayStr).map((w) => [w.start, w.end])
  const initialOccupiedDay = occupiedRunning
    .filter((o) => localDateStrFromMs(parseIsoMs(o.start_time), offsetMin) === targetDayStr)
    .map((o) => [parseIsoMs(o.start_time), parseIsoMs(o.end_time)])
  const freeDayIntervals = subtractIntervals(targetDayWindows, initialOccupiedDay).filter(([s, e]) => (e - s) >= 15 * 60000)

  // Recalculate priorities & urgency for affected tasks
  const enrichedAffected = affected.map(({ task, clashes }) => {
    const durMin = Math.max(15, Number(task.duration_minutes) || Math.round((parseIsoMs(task.end_time) - parseIsoMs(task.start_time)) / 60000))
    const dlMs = parseIsoMs(task.deadline)
    let prio = Math.max(1, Math.min(4, Number(task.priority) || 3))
    const tt = String(task.task_type || '').toLowerCase()
    const tl = String(task.title || '').toLowerCase()
    if (!Number.isNaN(dlMs) && (dlMs - refMs) / 3600000 <= 12 && (['study', 'assignment'].includes(tt) || /(study|exam|assignment|lab)/i.test(tl))) {
      prio = Math.min(prio, 2)
    }
    const urgency = computeUrgencyScore(durMin, Number.isNaN(dlMs) ? dayStartMs + 24 * 3600000 : dlMs, refMs)
    return { task: { ...task, _durMin: durMin, _prio: prio, _deadlineMs: Number.isNaN(dlMs) ? null : dlMs }, clashes, prio, urgency, durMin }
  })

  // Sort affected by priority asc, then deadline asc (EDF), then urgency desc
  enrichedAffected.sort((a, b) => {
    if (a.prio !== b.prio) return a.prio - b.prio
    const ad = a.task._deadlineMs ?? Infinity
    const bd = b.task._deadlineMs ?? Infinity
    if (ad !== bd) return ad - bd
    return b.urgency - a.urgency
  })

  const changes = []
  const inserts = []
  const unschedulableTasks = []
  const displacedCleanMoves = []
  const expectedDurations = {}

  for (const entry of enrichedAffected) {
    const { task, clashes, prio, urgency, durMin } = entry
    const origS = parseIsoMs(task.start_time)
    const origE = parseIsoMs(task.end_time)
    const dlMs = task._deadlineMs
    expectedDurations[String(task.id || task.title)] = durMin

    // Remove the task's own old entry if somehow present
    const occWithoutSelf = occupiedRunning.filter((o) => !o.id || !task.id || o.id !== task.id)
    let slot = findBestWindowForDuration({
      durMin,
      workingWindows: futureWindows,
      occupied: occWithoutSelf,
      earliestMs: dayStartMs,
      deadlineMs: dlMs,
      preferStartMs: origS,
      prefPeriod: userPrefs.preferred_period || null,
      tzCtx,
      taskObj: task,
    })

    // Try displacing lower-priority unaffected flexible tasks if tight deadline / full day blocks placement
    let displacedInStep = false
    if (!slot) {
      const movedIdsSoFar = new Set(displacedCleanMoves.map((m) => m.orig.id))
      const candidatesToMove = finalCleanFlexDay.filter((cf) => Number(cf.priority || 3) > prio && cf.id && !movedIdsSoFar.has(cf.id))
      if (candidatesToMove.length > 0) {
        const occMinusLower = occWithoutSelf.filter((o) => !candidatesToMove.some((c) => c.id === o.id))
        const altSlot = findBestWindowForDuration({
          durMin,
          workingWindows: futureWindows,
          occupied: occMinusLower,
          earliestMs: dayStartMs,
          deadlineMs: dlMs,
          preferStartMs: origS,
          prefPeriod: userPrefs.preferred_period || null,
          tzCtx,
          taskObj: task,
        })
        if (altSlot) {
          const tempOcc = [...occMinusLower, { ...task, start_time: new Date(altSlot.start).toISOString(), end_time: new Date(altSlot.end).toISOString(), duration_minutes: durMin }]
          const movedLowers = []
          let allFit = true
          for (const lf of candidatesToMove) {
            const lfDur = Math.max(15, Number(lf.duration_minutes) || Math.round((parseIsoMs(lf.end_time) - parseIsoMs(lf.start_time)) / 60000) || 60)
            const lfDl = parseIsoMs(lf.deadline)
            const lfSlot = findBestWindowForDuration({
              durMin: lfDur,
              workingWindows: futureWindows,
              occupied: tempOcc,
              earliestMs: dayStartMs,
              deadlineMs: Number.isNaN(lfDl) ? null : lfDl,
              preferStartMs: parseIsoMs(lf.start_time),
              prefPeriod: userPrefs.preferred_period || null,
              tzCtx,
              taskObj: lf,
            })
            if (!lfSlot) { allFit = false; break }
            const movedObj = { ...lf, start_time: new Date(lfSlot.start).toISOString(), end_time: new Date(lfSlot.end).toISOString(), duration_minutes: lfDur }
            tempOcc.push(movedObj)
            movedLowers.push({ orig: lf, moved: movedObj, start: lfSlot.start, end: lfSlot.end, durMin: lfDur })
          }
          if (allFit) {
            slot = altSlot
            displacedInStep = true
            occupiedRunning = tempOcc
            for (const ml of movedLowers) {
              displacedCleanMoves.push(ml)
              expectedDurations[String(ml.orig.id || ml.orig.title)] = ml.durMin
            }
          }
        }
      }
    }

    const clashNames = clashes.map((c) => c.title).join(', ')
    const oldDisp = `${fmtTime(origS)}–${fmtTime(origE)}`

    if (slot) {
      const newS = new Date(slot.start).toISOString()
      const newE = new Date(slot.end).toISOString()
      const newDisp = `${fmtTime(slot.start)}–${fmtTime(slot.end)}`
      const newDay = localDateStrFromMs(slot.start, offsetMin)
      const dayTag = newDay !== targetDayStr ? ` (${newDay})` : ''
      const reason = `Moved '${task.title}' from ${oldDisp} to ${newDisp}${dayTag} due to conflict with '${clashNames}'. Priority P${prio} (urgency ${urgency}).`

      if (!displacedInStep) {
        occupiedRunning = [...occWithoutSelf, { ...task, start_time: newS, end_time: newE, duration_minutes: durMin, status: 'rescheduled', priority: prio }]
      }
      occupiedRunning = occupiedRunning.filter((item, index, arr) => !item.id || arr.findIndex((x) => x.id === item.id) === index)

      changes.push({
        task_id: task.id,
        title: task.title,
        conflicted_with: clashes.map((c) => c.title),
        old_start: task.start_time,
        old_end: task.end_time,
        new_start: newS,
        new_end: newE,
        old_display: oldDisp,
        new_display: `${newDisp}${dayTag}`,
        priority: prio,
        urgency_score: urgency,
        deadline: task.deadline || null,
        reason,
      })
      continue
    }

    // Attempt meaningful splitting if splittable
    const splitBlocks = trySplitPlacement({
      task,
      workingWindows: futureWindows,
      occupied: occWithoutSelf,
      earliestMs: dayStartMs,
      deadlineMs: dlMs,
      tzCtx,
    })
    if (splitBlocks) {
      const first = splitBlocks[0]
      const rest = splitBlocks.slice(1)
      const firstReason = `Split '${task.title}' (${durMin}m) into ${splitBlocks.length} blocks due to '${clashNames}'. Part 1/2 scheduled ${fmtTime(first.start)}–${fmtTime(first.end)}.`
      changes.push({
        task_id: task.id,
        title: `${task.title} (Part 1/${splitBlocks.length})`,
        original_title: task.title,
        is_split: true,
        conflicted_with: clashes.map((c) => c.title),
        old_start: task.start_time,
        old_end: task.end_time,
        new_start: new Date(first.start).toISOString(),
        new_end: new Date(first.end).toISOString(),
        duration_minutes: first.duration_minutes,
        old_display: oldDisp,
        new_display: splitBlocks.map((b) => `${fmtTime(b.start)}–${fmtTime(b.end)}`).join(' + '),
        priority: prio,
        urgency_score: urgency,
        reason: firstReason,
      })
      occupiedRunning.push({ ...task, id: task.id, title: `${task.title} (Part 1/${splitBlocks.length})`, split_group_id: String(task.id || task.title), start_time: new Date(first.start).toISOString(), end_time: new Date(first.end).toISOString(), duration_minutes: first.duration_minutes })
      rest.forEach((blk, idx) => {
        const partTitle = `${task.title} (Part ${idx + 2}/${splitBlocks.length})`
        const ins = {
          title: partTitle,
          task_type: task.task_type || 'task',
          start_time: new Date(blk.start).toISOString(),
          end_time: new Date(blk.end).toISOString(),
          deadline: task.deadline || null,
          priority: prio,
          flexibility: true,
          status: 'rescheduled',
          duration_minutes: blk.duration_minutes,
          split_group_id: String(task.id || task.title),
          completion_note: `Split part ${idx + 2}/${splitBlocks.length} of '${task.title}'`,
        }
        inserts.push(ins)
        occupiedRunning.push({ ...ins, id: `split-ins-${idx}-${task.id}` })
      })
      continue
    }

    // Cannot accommodate without breaking sleep hours, fixed items, or deadlines!
    unschedulableTasks.push({
      task_id: task.id,
      title: task.title,
      required_minutes: durMin,
      deadline: task.deadline || null,
      reason: dlMs
        ? `Could not place '${task.title}' (${durMin}m) before its deadline without violating fixed commitments or sleeping hours (${sleepTime}–${wakeTime}).`
        : `No conflict-free ${isSplittableTaskJS(task) ? '' : 'contiguous '}slot available for '${task.title}' (${durMin}m) within ${horizonDays}-day waking horizon (${wakeTime}–${sleepTime}).`,
    })
  }

  // Record any secondary displacements of lower-priority clean flex tasks
  for (const ml of displacedCleanMoves) {
    const oldD = `${fmtTime(parseIsoMs(ml.orig.start_time))}–${fmtTime(parseIsoMs(ml.orig.end_time))}`
    const newD = `${fmtTime(ml.start)}–${fmtTime(ml.end)}`
    changes.push({
      task_id: ml.orig.id,
      title: ml.orig.title,
      conflicted_with: ['Higher-priority deadline rearrangement'],
      old_start: ml.orig.start_time,
      old_end: ml.orig.end_time,
      new_start: ml.moved.start_time,
      new_end: ml.moved.end_time,
      old_display: oldD,
      new_display: newD,
      priority: Number(ml.orig.priority || 3),
      reason: `Shifted lower-priority '${ml.orig.title}' from ${oldD} to ${newD} to accommodate urgent commitment.`,
    })
  }

  // Validate complete resulting flexible schedule against all preserved fixed commitments + windows!
  const originalFixedMap = {}
  for (const p of allPreserved) {
    originalFixedMap[String(p.id || p.title)] = { start: parseIsoMs(p.start_time), end: parseIsoMs(p.end_time) }
  }
  const resultingFlexPlan = occupiedRunning
    .filter((it) => !isFixedCommitmentJS(it) && !(target?.id && it.id === target.id))
    .map((it) => ({
      ...it,
      task_id: it.id || it.title,
      split_group_id: it.split_group_id || it.id || it.title,
    }))

  const validation = validatePlanJS(resultingFlexPlan, allPreserved, futureWindows, {
    originalFixedMap,
    expectedDurations,
    checkFixedInternal: true,
  })

  const freeSummary = freeDayIntervals.map(([s, e]) => ({
    start: new Date(s).toISOString(),
    end: new Date(e).toISOString(),
    minutes: Math.round((e - s) / 60000),
    display: `${fmtTime(s)}–${fmtTime(e)} (${Math.round((e - s) / 60000)}m)`,
  }))

  const parts = [`Cronos Adaptive Day Repair: Detected '${target.title}'.`]
  if (preservedSummary.length > 0) {
    parts.push(`Preserved fixed commitments: ${preservedSummary.map((p) => `${p.title} (${p.display})`).join(', ')}.`)
  }
  if (fixedConflicts.length > 0) {
    parts.push(`Fixed conflicts detected: ${fixedConflicts.map((c) => c.message).join(' ')}`)
  }
  if (changes.length > 0) {
    parts.push(changes.map((c) => c.reason).join(' '))
  }
  if (unschedulableTasks.length > 0) {
    parts.push(`Unschedulable (${unschedulableTasks.length}): ${unschedulableTasks.map((u) => u.title).join(', ')}.`)
  }

  return {
    repaired: changes.length > 0 || inserts.length > 0,
    conflicts_detected: changes.length + unschedulableTasks.length + fixedConflicts.length,
    disruption: { id: target.id, title: target.title, start_time: target.start_time, end_time: target.end_time },
    preserved_commitments: preservedSummary,
    fixed_conflicts: fixedConflicts,
    available_slots_found: freeSummary,
    recalculated_tasks: enrichedAffected.map((a) => ({ task_id: a.task.id, title: a.task.title, recalculated_priority: a.prio, urgency_score: a.urgency })),
    affected_tasks: enrichedAffected.map((a) => a.task.title),
    unschedulable_tasks: unschedulableTasks,
    changes,
    inserts,
    validation,
    explanation: parts.join(' '),
  }
}

// ── Per-User Serialization & Atomic Rollback Persistence ───────────────────

const _userLocks = new Map()
const _recentIdempotency = new Map()

export async function withUserLockJS(userId, idempotencyKey, fn) {
  const key = idempotencyKey ? `${userId}:${idempotencyKey}` : null
  if (key && _recentIdempotency.has(key)) {
    const entry = _recentIdempotency.get(key)
    if (Date.now() - entry.ts < 8000) {
      return entry.promise
    }
    _recentIdempotency.delete(key)
  }

  const prev = _userLocks.get(userId) || Promise.resolve()
  const runPromise = prev.then(() => fn(), () => fn())
  _userLocks.set(userId, runPromise.catch(() => {}))

  if (key) {
    _recentIdempotency.set(key, { ts: Date.now(), promise: runPromise })
    if (_recentIdempotency.size > 200) {
      const cutoff = Date.now() - 8000
      for (const [k, v] of _recentIdempotency.entries()) {
        if (v.ts < cutoff) _recentIdempotency.delete(k)
      }
    }
  }
  return runPromise
}

const SAFE_DB_SCHEDULE_COLUMNS = [
  'title',
  'task_type',
  'start_time',
  'end_time',
  'deadline',
  'priority',
  'flexibility',
  'status',
  'completion_note',
  'actual_end',
]

export function toDbSchedulePatch(patch = {}) {
  const out = {}
  for (const col of SAFE_DB_SCHEDULE_COLUMNS) {
    if (patch[col] !== undefined) out[col] = patch[col]
  }
  return out
}

export function toDbScheduleRow(item = {}, userId = null) {
  const row = toDbSchedulePatch({
    title: item.title || 'Untitled Task',
    task_type: item.task_type || 'task',
    start_time: item.start_time,
    end_time: item.end_time,
    deadline: item.deadline || null,
    priority: Math.max(1, Math.min(4, Number(item.priority) || 3)),
    flexibility: item.flexibility !== false && !isFixedCommitmentJS(item),
    status: item.status || 'scheduled',
    completion_note: item.completion_note || null,
    actual_end: item.actual_end,
  })
  if (userId) row.user_id = userId
  return row
}

/**
 * Atomically apply inserts, updates, and deletes to Supabase `schedule_items`.
 * Snapshots existing rows before mutation and rolls back completely if any write fails.
 */
export async function applyScheduleMutationsAtomicJS(supabase, userId, { inserts = [], updates = [], deletes = [] }) {
  if (!supabase) {
    return {
      inserted: inserts.map((r, i) => ({ id: `local-${Date.now()}-${i}`, ...toDbScheduleRow(r, userId) })),
      updated: updates.map((u) => ({ id: u.id, ...toDbSchedulePatch(u.patch) })),
      deletedCount: deletes.length,
    }
  }

  const rollbackUpdates = []
  const rollbackDeletes = []
  const insertedIds = []
  const insertedRows = []
  const updatedRows = []

  try {
    // 1. Snapshot all rows to be updated or deleted BEFORE modifying DB
    const targetIds = [...new Set([...updates.map((u) => u.id), ...deletes].filter(Boolean))]
    if (targetIds.length > 0) {
      const { data: snaps, error: snapErr } = await supabase
        .from('schedule_items')
        .select('*')
        .eq('user_id', userId)
        .in('id', targetIds)
      if (snapErr) throw new Error(`Snapshot failed: ${snapErr.message}`)
      const byId = new Map((snaps || []).map((s) => [s.id, s]))
      for (const u of updates) {
        if (byId.has(u.id)) rollbackUpdates.push(byId.get(u.id))
      }
      for (const dId of deletes) {
        if (byId.has(dId)) rollbackDeletes.push(byId.get(dId))
      }
    }

    // 2. Execute deletes
    if (deletes.length > 0) {
      const { error: delErr } = await supabase
        .from('schedule_items')
        .delete()
        .eq('user_id', userId)
        .in('id', deletes)
      if (delErr) throw new Error(`Delete failed: ${delErr.message}`)
    }

    // 3. Execute updates
    for (const u of updates) {
      const cleanPatch = toDbSchedulePatch(u.patch)
      const { data, error } = await supabase
        .from('schedule_items')
        .update(cleanPatch)
        .eq('id', u.id)
        .eq('user_id', userId)
        .select()
        .single()
      if (error) throw new Error(`Update failed (${u.id}): ${error.message}`)
      if (data) updatedRows.push(data)
    }

    // 4. Execute inserts
    for (const row of inserts) {
      const cleanRow = toDbScheduleRow(row, userId)
      const { data, error } = await supabase
        .from('schedule_items')
        .insert(cleanRow)
        .select()
        .single()
      if (error) throw new Error(`Insert failed (${cleanRow.title}): ${error.message}`)
      if (data) {
        insertedIds.push(data.id)
        insertedRows.push(data)
      }
    }

    return { inserted: insertedRows, updated: updatedRows, deletedCount: deletes.length }
  } catch (err) {
    // Rollback in reverse order
    try {
      if (insertedIds.length > 0) {
        await supabase.from('schedule_items').delete().eq('user_id', userId).in('id', insertedIds)
      }
      for (const orig of rollbackUpdates) {
        const restore = { ...orig }
        delete restore.created_at
        await supabase.from('schedule_items').update(restore).eq('id', orig.id).eq('user_id', userId)
      }
      if (rollbackDeletes.length > 0) {
        await supabase.from('schedule_items').insert(rollbackDeletes)
      }
    } catch (rbErr) {
      console.error('Rollback error:', rbErr.message)
    }
    throw err
  }
}
