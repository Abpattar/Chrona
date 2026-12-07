import crypto from 'crypto'
import {
  isFixedCommitmentJS,
  parseIsoMs,
  findBestWindowForDuration,
  buildWorkingWindowsJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
} from './scheduler.js'

const DAY_MS = 86400000

const WEEKDAY_NAME_MAP = {
  sun: 0,
  sunday: 0,
  sundays: 0,
  mon: 1,
  monday: 1,
  mondays: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  tuesdays: 2,
  wed: 3,
  wednesday: 3,
  wednesdays: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  thursdays: 4,
  fri: 5,
  friday: 5,
  fridays: 5,
  sat: 6,
  saturday: 6,
  saturdays: 6,
}

const MONTH_NAME_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
}

// ── Pure Calendar Date Helpers (UTC-day integer math; zero DST drift) ─────────

export function parseYmd(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || '').trim())
  if (!m) return null
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }
}

export function formatYmd(year, month, day) {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function ymdToEpochDay(ymd) {
  const p = parseYmd(ymd)
  if (!p) return NaN
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS)
}

export function epochDayToYmd(epochDay) {
  const d = new Date(epochDay * DAY_MS)
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
}

export function addDaysYmd(ymd, deltaDays) {
  const ed = ymdToEpochDay(ymd)
  if (Number.isNaN(ed)) return ymd
  return epochDayToYmd(ed + deltaDays)
}

export function diffDaysYmd(fromYmd, toYmd) {
  return ymdToEpochDay(toYmd) - ymdToEpochDay(fromYmd)
}

export function dayOfWeekYmd(ymd) {
  const p = parseYmd(ymd)
  if (!p) return -1
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
}

export function daysInMonthUtc(year, month1To12) {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate()
}

export function addMonthsYmd(ymd, deltaMonths, anchorDom = null) {
  const p = parseYmd(ymd)
  if (!p) return ymd
  const totalMonths = p.year * 12 + (p.month - 1) + deltaMonths
  const targetYear = Math.floor(totalMonths / 12)
  const targetMonth = (totalMonths % 12) + 1
  const dom = Math.min(anchorDom || p.day, daysInMonthUtc(targetYear, targetMonth))
  return formatYmd(targetYear, targetMonth, dom)
}

export function localWallToIso(ymd, hhmm, tzCtx) {
  if (!ymd || !hhmm) return null
  const [hh, mm] = String(hhmm).split(':').map((x) => Number(x) || 0)
  const offsetStr = tzCtx?.offsetStr || '+05:30'
  const iso = `${ymd}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00${offsetStr}`
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function isoToLocalYmd(iso, offsetMinutes = 330) {
  const ms = parseIsoMs(iso)
  if (Number.isNaN(ms)) return null
  return new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 10)
}

export function isoToLocalHhMm(iso, offsetMinutes = 330) {
  const ms = parseIsoMs(iso)
  if (Number.isNaN(ms)) return null
  return new Date(ms + offsetMinutes * 60000).toISOString().slice(11, 16)
}

// ── Natural-Language Recurrence Parsing & Scope Detection ─────────────────────

function normalizeDayList(arr) {
  if (!Array.isArray(arr)) return []
  const out = new Set()
  for (const v of arr) {
    if (typeof v === 'number' && v >= 0 && v <= 6) {
      out.add(v)
    } else if (typeof v === 'string') {
      const k = v.trim().toLowerCase()
      if (WEEKDAY_NAME_MAP[k] !== undefined) out.add(WEEKDAY_NAME_MAP[k])
      else if (/^\d$/.test(k) && Number(k) <= 6) out.add(Number(k))
    }
  }
  return [...out].sort((a, b) => a - b)
}

function parseExplicitEndDate(text, startDateStr, tzCtx) {
  const low = String(text || '').toLowerCase()

  // Pattern 1: "for N months / weeks / days / years"
  const spanMatch = /\bfor\s+(?:the\s+next\s+)?(\d+|one|two|three|four|five|six|nine|twelve)\s+(day|days|week|weeks|month|months|year|years)\b/i.exec(low)
  const wordNum = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, nine: 9, twelve: 12 }
  if (spanMatch) {
    const qty = Number(spanMatch[1]) || wordNum[spanMatch[1]] || 1
    const unit = spanMatch[2].toLowerCase()
    if (unit.startsWith('day')) return { end_date: addDaysYmd(startDateStr, Math.max(0, qty - 1)), max_occurrences: null }
    if (unit.startsWith('week')) return { end_date: addDaysYmd(startDateStr, qty * 7 - 1), max_occurrences: null }
    if (unit.startsWith('month')) return { end_date: addDaysYmd(addMonthsYmd(startDateStr, qty), -1), max_occurrences: null }
    if (unit.startsWith('year')) return { end_date: addDaysYmd(addMonthsYmd(startDateStr, qty * 12), -1), max_occurrences: null }
  }

  // Pattern 2: "for N sessions / classes / times / occurrences"
  const cntMatch = /\b(?:for\s+)?(\d+)\s+(?:sessions?|classes?|times?|occurrences?|weeks?\s+of)\b/i.exec(low)
  if (cntMatch && !/weeks?\s+of/i.test(cntMatch[0])) {
    return { end_date: null, max_occurrences: Math.max(1, Number(cntMatch[1])) }
  }

  // Pattern 3: "until / till YYYY-MM-DD" or "until Month Day Year"
  const isoEnd = /\b(?:until|till|through|ending(?:\s+on)?)\s+(\d{4}-\d{2}-\d{2})\b/i.exec(low)
  if (isoEnd) return { end_date: isoEnd[1], max_occurrences: null }

  const monthDayYear = /\b(?:until|till|through|end(?:ing)?(?:\s+on)?)\s+([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i.exec(low)
  if (monthDayYear && MONTH_NAME_MAP[monthDayYear[1].toLowerCase()]) {
    const m = MONTH_NAME_MAP[monthDayYear[1].toLowerCase()]
    const d = Number(monthDayYear[2])
    const baseYear = parseYmd(startDateStr)?.year || new Date().getUTCFullYear()
    let y = monthDayYear[3] ? Number(monthDayYear[3]) : baseYear
    let candidate = formatYmd(y, m, Math.min(d, daysInMonthUtc(y, m)))
    if (!monthDayYear[3] && candidate < startDateStr) {
      y += 1
      candidate = formatYmd(y, m, Math.min(d, daysInMonthUtc(y, m)))
    }
    return { end_date: candidate, max_occurrences: null }
  }

  const dayMonthYear = /\b(?:until|till|through)\s+(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:\s+(\d{4}))?\b/i.exec(low)
  if (dayMonthYear && MONTH_NAME_MAP[dayMonthYear[2].toLowerCase()]) {
    const m = MONTH_NAME_MAP[dayMonthYear[2].toLowerCase()]
    const d = Number(dayMonthYear[1])
    const baseYear = parseYmd(startDateStr)?.year || new Date().getUTCFullYear()
    let y = dayMonthYear[3] ? Number(dayMonthYear[3]) : baseYear
    let candidate = formatYmd(y, m, Math.min(d, daysInMonthUtc(y, m)))
    if (!dayMonthYear[3] && candidate < startDateStr) {
      y += 1
      candidate = formatYmd(y, m, Math.min(d, daysInMonthUtc(y, m)))
    }
    return { end_date: candidate, max_occurrences: null }
  }

  // Month-year without day e.g. "until March 2027"
  const monthYearOnly = /\b(?:until|till|through)\s+([a-z]+)\s+(\d{4})\b/i.exec(low)
  if (monthYearOnly && MONTH_NAME_MAP[monthYearOnly[1].toLowerCase()]) {
    const m = MONTH_NAME_MAP[monthYearOnly[1].toLowerCase()]
    const y = Number(monthYearOnly[2])
    return { end_date: formatYmd(y, m, daysInMonthUtc(y, m)), max_occurrences: null }
  }

  return { end_date: null, max_occurrences: null }
}

/**
 * Normalizes a structured recurrence specification or extracts one from natural-language text.
 * Returns null if the task is a single one-off event.
 */
export function parseRecurrenceRuleFromNL(rawText = '', taskObj = {}, tzCtx = { localDateStr: '2026-12-07', offsetMinutes: 330, offsetStr: '+05:30' }) {
  const offsetMin = tzCtx?.offsetMinutes ?? 330
  const todayStr = tzCtx?.localDateStr || isoToLocalYmd(new Date().toISOString(), offsetMin)
  const explicitStartDate =
    taskObj?.recurrence_rule?.start_date ||
    (taskObj?.start_time ? isoToLocalYmd(taskObj.start_time, offsetMin) : null) ||
    todayStr

  const recObj = taskObj?.recurrence_rule && typeof taskObj.recurrence_rule === 'object' ? { ...taskObj.recurrence_rule } : {}
  const freqRaw = String(recObj.frequency || taskObj?.recurrence || '').trim().toLowerCase()
  // Respect explicit non-recurring designation so one-off tasks in mixed commands stay single-instance
  if (['none', 'once', 'false'].includes(freqRaw) && !recObj.frequency && !taskObj?.recurrence_text) {
    return null
  }
  const combinedText = `${rawText || ''} ${taskObj?.recurrence_text || ''} ${taskObj?.title || ''}`.trim()
  const low = combinedText.toLowerCase()

  let frequency = null
  let intervalValue = Number(recObj.interval_value || taskObj?.recurrence_interval || 1)
  let intervalUnit = recObj.interval_unit || null
  let byDays = normalizeDayList(recObj.by_days || taskObj?.recurrence_days || [])
  let byMonthDay = recObj.by_month_day ? Number(recObj.by_month_day) : null

  // 1. Honor explicit structured fields first when supplied cleanly
  if (freqRaw && freqRaw !== 'none' && freqRaw !== 'null' && freqRaw !== 'once') {
    if (['daily', 'everyday', 'every day'].includes(freqRaw)) {
      frequency = 'daily'
      intervalUnit = 'day'
    } else if (['alternate_days', 'alternate', 'every other day', 'bi-daily'].includes(freqRaw)) {
      frequency = 'alternate_days'
      intervalValue = 2
      intervalUnit = 'day'
    } else if (['weekdays', 'weekday', 'mon-fri', 'workdays'].includes(freqRaw)) {
      frequency = 'weekdays'
      intervalUnit = 'week'
      byDays = [1, 2, 3, 4, 5]
    } else if (['weekends', 'weekend'].includes(freqRaw)) {
      frequency = 'selected_days'
      intervalUnit = 'week'
      byDays = [0, 6]
    } else if (['selected_days', 'days_of_week'].includes(freqRaw)) {
      frequency = 'selected_days'
      intervalUnit = 'week'
    } else if (['weekly', 'every week'].includes(freqRaw)) {
      frequency = byDays.length > 0 ? 'selected_days' : 'weekly'
      intervalUnit = 'week'
    } else if (['monthly', 'every month'].includes(freqRaw)) {
      frequency = 'monthly'
      intervalUnit = 'month'
    } else if (freqRaw === 'custom') {
      frequency = 'custom'
    }
  }

  // 2. Natural-language pattern extraction (covers both text & voice input deterministically)
  if (!frequency || byDays.length === 0) {
    if (/\b(?:alternate\s+days?|every\s+other\s+day|every\s+2\s+days?|once\s+every\s+two\s+days?)\b/i.test(low)) {
      frequency = 'alternate_days'
      intervalValue = 2
      intervalUnit = 'day'
    } else if (/\b(?:every\s+weekday|on\s+weekdays|weekdays?\b|monday\s+(?:to|through|-)\s+friday|mon\s*-\s*fri)\b/i.test(low)) {
      frequency = 'weekdays'
      intervalValue = 1
      intervalUnit = 'week'
      byDays = [1, 2, 3, 4, 5]
    } else if (/\b(?:every\s+weekend|on\s+weekends)\b/i.test(low)) {
      frequency = 'selected_days'
      intervalValue = 1
      intervalUnit = 'week'
      byDays = [0, 6]
    } else {
      const custMatch = /\bevery\s+(\d+)\s+(days?|weeks?|months?)\b/i.exec(low)
      if (custMatch) {
        const iv = Math.max(1, Number(custMatch[1]))
        const unitRaw = custMatch[2].toLowerCase()
        if (unitRaw.startsWith('day')) {
          frequency = iv === 2 ? 'alternate_days' : iv === 1 ? 'daily' : 'custom'
          intervalValue = iv
          intervalUnit = 'day'
        } else if (unitRaw.startsWith('week')) {
          frequency = 'custom'
          intervalValue = iv
          intervalUnit = 'week'
        } else if (unitRaw.startsWith('month')) {
          frequency = iv === 1 ? 'monthly' : 'custom'
          intervalValue = iv
          intervalUnit = 'month'
        }
      }
    }
  }

  // Match explicit weekdays list in text ("every Mon Wed Fri", "Mondays and Thursdays", "on Tue, Thu, Sat")
  if (!frequency || frequency === 'weekly' || frequency === 'selected_days' || (frequency === 'custom' && intervalUnit === 'week')) {
    const foundDays = new Set(byDays)
    const dayRegex = /\b(sun(?:day)?s?|mon(?:day)?s?|tues?(?:day)?s?|wed(?:nesday)?s?|thur?s?(?:day)?s?|fri(?:day)?s?|sat(?:urday)?s?)\b/gi
    let m
    // Only extract day names as recurrence days when a recurrence cue word is present
    const hasRecurCue = /\b(?:every|each|weekly|recurring|routine|timetable|schedule\s+.*(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)|(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?)\s+and)\b/i.test(low)
    if (hasRecurCue || frequency === 'selected_days' || frequency === 'weekly') {
      while ((m = dayRegex.exec(low)) !== null) {
        const dVal = WEEKDAY_NAME_MAP[m[1].toLowerCase()]
        if (dVal !== undefined) foundDays.add(dVal)
      }
    }
    if (foundDays.size > 0 && frequency !== 'weekdays' && frequency !== 'daily' && frequency !== 'alternate_days') {
      byDays = [...foundDays].sort((a, b) => a - b)
      if (!frequency || frequency === 'weekly') {
        frequency = byDays.length === 5 && byDays.join(',') === '1,2,3,4,5' ? 'weekdays' : 'selected_days'
      }
      intervalUnit = 'week'
    }
  }

  if (!frequency) {
    if (/\b(?:every\s+day|daily|each\s+day|every\s+morning|every\s+evening|every\s+night)\b/i.test(low)) {
      frequency = 'daily'
      intervalValue = 1
      intervalUnit = 'day'
    } else if (/\b(?:every\s+week|weekly|once\s+a\s+week)\b/i.test(low)) {
      frequency = 'weekly'
      intervalValue = 1
      intervalUnit = 'week'
      if (byDays.length === 0) byDays = [dayOfWeekYmd(explicitStartDate)]
    } else if (/\b(?:every\s+month|monthly|once\s+a\s+month)\b/i.test(low)) {
      frequency = 'monthly'
      intervalValue = 1
      intervalUnit = 'month'
    }
  }

  if (!frequency) return null

  if (!intervalUnit) {
    if (frequency === 'monthly') intervalUnit = 'month'
    else if (['weekly', 'weekdays', 'selected_days'].includes(frequency)) intervalUnit = 'week'
    else intervalUnit = 'day'
  }

  if (frequency === 'monthly' || intervalUnit === 'month') {
    const domMatch = /\b(?:on\s+the\s+|every\s+)(\d{1,2})(?:st|nd|rd|th)?\b/i.exec(low)
    if (!byMonthDay && domMatch && Number(domMatch[1]) >= 1 && Number(domMatch[1]) <= 31) {
      byMonthDay = Number(domMatch[1])
    }
    if (!byMonthDay) byMonthDay = parseYmd(explicitStartDate)?.day || 1
  }

  if (['weekly', 'selected_days'].includes(frequency) && byDays.length === 0) {
    byDays = [dayOfWeekYmd(explicitStartDate)]
  }

  // Determine finite vs indefinite boundaries
  const parsedBounds = parseExplicitEndDate(low, explicitStartDate, tzCtx)
  const endDate = recObj.end_date || taskObj.recurrence_end_date || parsedBounds.end_date || null
  const maxOccurrences = recObj.max_occurrences || taskObj.max_occurrences || parsedBounds.max_occurrences || null

  // Compute local_start_time (HH:MM) and local daily deadline if given
  const localStartTime =
    recObj.local_start_time ||
    (taskObj.start_time ? isoToLocalHhMm(taskObj.start_time, offsetMin) : null) ||
    null

  let localDeadlineTime = recObj.local_deadline_time || null
  if (!localDeadlineTime && taskObj.deadline && !taskObj.recurrence_end_date) {
    // Preserve time-of-day cutoff for daily/recurring deadlines (e.g. "study 1h daily before 9pm")
    const dlHhMm = isoToLocalHhMm(taskObj.deadline, offsetMin)
    if (dlHhMm) localDeadlineTime = dlHhMm
  }

  const durMin = Math.max(15, Math.min(720, Number(taskObj.duration_minutes) || 60))
  const movability = taskObj.movability || (taskObj.flexibility === false ? 'immovable' : 'fluid')
  const flexibility =
    taskObj.flexibility !== undefined
      ? Boolean(taskObj.flexibility) && movability !== 'immovable'
      : movability !== 'immovable'

  // Advance start_date to the first matching date >= explicitStartDate if weekdays/selected_days doesn't fall on explicitStartDate
  let alignedStartDate = explicitStartDate
  if (frequency === 'weekdays' || frequency === 'selected_days') {
    for (let i = 0; i < 7; i++) {
      const cand = addDaysYmd(explicitStartDate, i)
      if (byDays.includes(dayOfWeekYmd(cand))) {
        alignedStartDate = cand
        break
      }
    }
  }

  return {
    title: String(taskObj.title || 'Recurring Commitment').trim(),
    task_type: taskObj.task_type || taskObj.category || 'task',
    priority: Math.max(1, Math.min(4, Number(taskObj.priority) || 3)),
    flexibility,
    movability,
    splittable: taskObj.splittable !== undefined ? Boolean(taskObj.splittable) : undefined,
    preferred_period: taskObj.preferred_period || null,
    depends_on: Array.isArray(taskObj.depends_on) ? taskObj.depends_on : taskObj.depends_on ? [taskObj.depends_on] : [],
    venue: taskObj.venue || null,
    duration_minutes: durMin,
    local_start_time: localStartTime,
    local_deadline_time: localDeadlineTime,
    frequency,
    interval_value: Math.max(1, intervalValue || 1),
    interval_unit: intervalUnit,
    by_days: byDays,
    by_month_day: byMonthDay,
    start_date: alignedStartDate,
    end_date: endDate,
    max_occurrences: maxOccurrences ? Number(maxOccurrences) : null,
    exceptions: {},
    vacation_ranges: [],
    completion_count: 0,
    missed_count: 0,
    status: 'active',
    timezone: tzCtx?.tzName || 'Asia/Kolkata',
  }
}

export function detectRecurrenceScope(text = '') {
  const low = String(text || '').toLowerCase()
  if (/\b(?:vacation|on\s+leave|holiday|out\s+of\s+town|trip\s+from|break\s+from|pause\s+(?:all\s+)?(?:my\s+)?(?:routines?|habits?|recurring|classes?))\b/i.test(low)) {
    return 'vacation'
  }
  if (/\b(?:missed\s+(?:today'?s?|yesterday'?s?|my|a)?\s*|couldn'?t\s+(?:make|attend|do)|skipped\s+yesterday)\b/i.test(low)) {
    return 'missed'
  }
  if (/\b(?:from\s+(?:today|tomorrow|next\s+\w+|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}-\d{2}-\d{2})\s+onwards?|starting\s+(?:next|from|monday|tomorrow)|for\s+(?:all\s+)?future|going\s+forward|this\s+and\s+future)\b/i.test(low)) {
    return 'this_and_future'
  }
  if (/\b(?:permanently|forever|always|entire\s+series|every\s+(?:session|day|time|class|workout)|change\s+(?:my\s+)?routine|stop\s+the\s+series|cancel\s+(?:the\s+)?(?:entire|whole|all)\s+|delete\s+(?:the\s+)?(?:entire|whole)\s+)\b/i.test(low)) {
    return 'entire_series'
  }
  if (/\b(?:just\s+today|only\s+today|today'?s?|tomorrow'?s?|this\s+(?:one|session|occurrence|time)|for\s+today\s+only|once)\b/i.test(low)) {
    return 'this_only'
  }
  return null
}

export function parseVacationRange(text = '', tzCtx = { localDateStr: '2026-12-07', offsetMinutes: 330 }) {
  const today = tzCtx?.localDateStr || '2026-12-07'
  const low = String(text || '').toLowerCase()

  const isoRange = /(\d{4}-\d{2}-\d{2})\s*(?:to|until|through|-|–)\s*(\d{4}-\d{2}-\d{2})/i.exec(low)
  if (isoRange) return { start_date: isoRange[1], end_date: isoRange[2], reason: 'Vacation / Time off' }

  // "Dec 20 to Dec 28" / "Dec 20 - 28"
  const mRange = /([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:to|until|through|-|–)\s*(?:([a-z]{3,9})\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/i.exec(low)
  if (mRange && MONTH_NAME_MAP[mRange[1].toLowerCase()]) {
    const m1 = MONTH_NAME_MAP[mRange[1].toLowerCase()]
    const d1 = Number(mRange[2])
    const m2 = mRange[3] && MONTH_NAME_MAP[mRange[3].toLowerCase()] ? MONTH_NAME_MAP[mRange[3].toLowerCase()] : m1
    const d2 = Number(mRange[4])
    const yBase = mRange[5] ? Number(mRange[5]) : (parseYmd(today)?.year || 2026)
    let start = formatYmd(yBase, m1, Math.min(d1, daysInMonthUtc(yBase, m1)))
    if (!mRange[5] && start < today) start = formatYmd(yBase + 1, m1, Math.min(d1, daysInMonthUtc(yBase + 1, m1)))
    const yEnd = m2 < m1 ? parseYmd(start).year + 1 : parseYmd(start).year
    const end = formatYmd(yEnd, m2, Math.min(d2, daysInMonthUtc(yEnd, m2)))
    return { start_date: start, end_date: end, reason: 'Vacation / Time off' }
  }

  if (/\bnext\s+week\b/i.test(low)) {
    const dow = dayOfWeekYmd(today)
    const daysToNextMon = dow === 0 ? 1 : (8 - dow)
    const s = addDaysYmd(today, daysToNextMon)
    return { start_date: s, end_date: addDaysYmd(s, 6), reason: 'Vacation next week' }
  }

  const daysMatch = /\bfor\s+(\d+)\s+days?(?:\s+starting\s+(tomorrow|today))?\b/i.exec(low)
  if (daysMatch) {
    const n = Math.max(1, Number(daysMatch[1]))
    const s = daysMatch[2] === 'tomorrow' ? addDaysYmd(today, 1) : today
    return { start_date: s, end_date: addDaysYmd(s, n - 1), reason: 'Vacation / Break' }
  }

  return null
}

// ── Pure Algorithmic Occurrence Generator ─────────────────────────────────────

export function isDateInVacation(ymd, vacationRanges = []) {
  if (!Array.isArray(vacationRanges) || vacationRanges.length === 0) return null
  for (const v of vacationRanges) {
    if (!v?.start_date) continue
    const end = v.end_date || v.start_date
    if (ymd >= v.start_date && ymd <= end) return v
  }
  return null
}

/**
 * O(1) calendar check whether a candidate `YYYY-MM-DD` matches the recurrence rule
 * (ignores exceptions/vacations; bounded by start_date and end_date).
 */
export function matchesRuleDate(series, ymd) {
  if (!series || series.status === 'cancelled') return false
  const start = series.start_date
  if (!start || ymd < start) return false
  if (series.end_date && ymd > series.end_date) return false

  const iv = Math.max(1, Number(series.interval_value) || 1)
  const freq = String(series.frequency || 'daily').toLowerCase()
  const unit = String(series.interval_unit || (freq === 'monthly' ? 'month' : ['weekly', 'weekdays', 'selected_days'].includes(freq) ? 'week' : 'day')).toLowerCase()

  if (freq === 'daily' || (freq === 'custom' && unit === 'day') || freq === 'alternate_days') {
    const step = freq === 'alternate_days' ? Math.max(2, iv) : iv
    const diff = diffDaysYmd(start, ymd)
    return diff >= 0 && diff % step === 0
  }

  if (freq === 'weekdays' || freq === 'selected_days' || freq === 'weekly' || (freq === 'custom' && unit === 'week')) {
    const byDays = normalizeDayList(series.by_days && series.by_days.length > 0 ? series.by_days : freq === 'weekdays' ? [1, 2, 3, 4, 5] : [dayOfWeekYmd(start)])
    const dow = dayOfWeekYmd(ymd)
    if (!byDays.includes(dow)) return false
    if (iv === 1) return true
    // Align week index to the Sunday of `start`'s week so selected days in the same week share the same interval parity
    const startSunEd = ymdToEpochDay(start) - dayOfWeekYmd(start)
    const curSunEd = ymdToEpochDay(ymd) - dow
    const weekDelta = Math.round((curSunEd - startSunEd) / 7)
    return weekDelta >= 0 && weekDelta % iv === 0
  }

  if (freq === 'monthly' || (freq === 'custom' && unit === 'month')) {
    const pStart = parseYmd(start)
    const pCur = parseYmd(ymd)
    if (!pStart || !pCur) return false
    const mDelta = (pCur.year - pStart.year) * 12 + (pCur.month - pStart.month)
    if (mDelta < 0 || mDelta % iv !== 0) return false
    const anchorDom = Number(series.by_month_day) || pStart.day
    const expectedDom = Math.min(anchorDom, daysInMonthUtc(pCur.year, pCur.month))
    return pCur.day === expectedDom
  }

  return false
}

/**
 * Counts how many rule occurrences occur in [start_date, targetYmd] (fast mathematical O(1) for regular cadences).
 */
function countOccurrencesThrough(series, targetYmd) {
  if (targetYmd < series.start_date) return 0
  const freq = String(series.frequency || 'daily').toLowerCase()
  const iv = Math.max(1, Number(series.interval_value) || 1)
  const unit = String(series.interval_unit || (freq === 'monthly' ? 'month' : ['weekly', 'weekdays', 'selected_days'].includes(freq) ? 'week' : 'day')).toLowerCase()

  if (freq === 'daily' || freq === 'alternate_days' || (freq === 'custom' && unit === 'day')) {
    const step = freq === 'alternate_days' ? Math.max(2, iv) : iv
    return Math.floor(diffDaysYmd(series.start_date, targetYmd) / step) + 1
  }

  // Fast day walk over bounded span (for weekly/selected_days/monthly max_occurrences)
  let count = 0
  const maxSpan = diffDaysYmd(series.start_date, targetYmd)
  if (freq === 'monthly' || unit === 'month') {
    const pStart = parseYmd(series.start_date)
    const pCur = parseYmd(targetYmd)
    const mDelta = (pCur.year - pStart.year) * 12 + (pCur.month - pStart.month)
    for (let m = 0; m <= mDelta; m += iv) {
      const occYmd = addMonthsYmd(series.start_date, m, Number(series.by_month_day) || pStart.day)
      if (occYmd >= series.start_date && occYmd <= targetYmd) count++
    }
    return count
  }

  for (let i = 0; i <= maxSpan; i++) {
    const d = addDaysYmd(series.start_date, i)
    if (matchesRuleDate(series, d)) count++
  }
  return count
}

export function formatRecurrenceSummary(series) {
  if (!series) return 'Recurring'
  const freq = String(series.frequency || 'daily')
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const iv = Number(series.interval_value) || 1
  let base = 'Daily'
  if (freq === 'alternate_days') base = 'Every 2 days'
  else if (freq === 'weekdays') base = 'Weekdays (Mon–Fri)'
  else if (freq === 'selected_days' || freq === 'weekly') {
    const days = (series.by_days || []).map((d) => names[d]).filter(Boolean)
    base = iv > 1 ? `Every ${iv} weeks (${days.join(', ')})` : `Weekly (${days.join(', ') || 'Weekly'})`
  } else if (freq === 'monthly') {
    base = `Monthly (day ${series.by_month_day || parseYmd(series.start_date)?.day || 1})`
  } else if (freq === 'custom') {
    base = `Every ${iv} ${series.interval_unit || 'day'}${iv > 1 ? 's' : ''}`
  }
  const bound = series.end_date
    ? `until ${series.end_date}`
    : series.max_occurrences
    ? `for ${series.max_occurrences} sessions`
    : 'ongoing'
  return `${base} · ${bound}`
}

/**
 * Algorithmically expands occurrences for a series over [rangeStartDateStr, rangeEndDateStr].
 * Zero AI calls. Handles multi-month & multi-year ranges cleanly.
 */
export function expandSeriesOccurrences(series, rangeStartDateStr, rangeEndDateStr, tzCtx = { offsetStr: '+05:30', offsetMinutes: 330 }) {
  if (!series || series.status === 'cancelled' || series.status === 'paused') return []
  const effStart = rangeStartDateStr > series.start_date ? rangeStartDateStr : series.start_date
  const effEnd = series.end_date && series.end_date < rangeEndDateStr ? series.end_date : rangeEndDateStr
  if (!effStart || !effEnd || effEnd < effStart) return []

  const spanDays = diffDaysYmd(effStart, effEnd)
  if (spanDays < 0) return []

  const maxOcc = series.max_occurrences ? Number(series.max_occurrences) : null
  let occCountBeforeRange = 0
  if (maxOcc && effStart > series.start_date) {
    occCountBeforeRange = countOccurrencesThrough(series, addDaysYmd(effStart, -1))
    if (occCountBeforeRange >= maxOcc) return []
  }

  const out = []
  let occIndex = occCountBeforeRange
  const exceptions = series.exceptions && typeof series.exceptions === 'object' ? series.exceptions : {}
  const durMin = Math.max(15, Number(series.duration_minutes) || 60)

  for (let i = 0; i <= spanDays; i++) {
    const ymd = addDaysYmd(effStart, i)
    if (!matchesRuleDate(series, ymd)) continue
    occIndex++
    if (maxOcc && occIndex > maxOcc) break

    const exc = exceptions[ymd]
    const vac = isDateInVacation(ymd, series.vacation_ranges)
    if (vac && !exc) {
      out.push({
        series_id: series.id,
        occurrence_date: ymd,
        skipped_by_vacation: true,
        vacation_reason: vac.reason || 'Vacation',
        status: 'skipped',
      })
      continue
    }

    if (exc && (exc.type === 'skipped' || exc.type === 'cancelled')) {
      out.push({
        series_id: series.id,
        occurrence_date: ymd,
        skipped_by_exception: true,
        status: 'cancelled',
        reason: exc.reason || 'Skipped occurrence',
      })
      continue
    }

    let startIso = series.local_start_time ? localWallToIso(ymd, series.local_start_time, tzCtx) : null
    let endIso = startIso ? new Date(new Date(startIso).getTime() + durMin * 60000).toISOString() : null
    let deadlineIso = series.local_deadline_time ? localWallToIso(ymd, series.local_deadline_time, tzCtx) : null
    let status = 'scheduled'
    let isException = false
    let completionNote = exc?.reason || null
    let actualEnd = null

    if (exc) {
      isException = true
      if (exc.type === 'completed') {
        status = 'completed'
        actualEnd = exc.actual_end || endIso
        if (exc.start_time) startIso = exc.start_time
        if (exc.end_time) endIso = exc.end_time
      } else if (exc.type === 'missed') {
        status = 'missed'
        if (exc.start_time) startIso = exc.start_time
        if (exc.end_time) endIso = exc.end_time
      } else if (exc.type === 'rescheduled' || exc.start_time) {
        status = 'rescheduled'
        startIso = exc.start_time || startIso
        endIso = exc.end_time || endIso
      }
    }

    out.push({
      id: `rec:${series.id}:${ymd}`,
      virtual: true,
      is_recurring: true,
      series_id: series.id,
      occurrence_date: ymd,
      occurrence_index: occIndex,
      is_exception: isException,
      recurrence_summary: formatRecurrenceSummary(series),
      title: exc?.title || series.title,
      task_type: series.task_type || 'task',
      priority: Number(series.priority) || 3,
      flexibility: Boolean(series.flexibility),
      movability: series.movability || (series.flexibility === false ? 'immovable' : 'fluid'),
      splittable: series.splittable,
      preferred_period: series.preferred_period || null,
      depends_on: Array.isArray(series.depends_on) ? series.depends_on : [],
      venue: series.venue || null,
      duration_minutes: durMin,
      original_duration_minutes: durMin,
      remaining_duration_minutes: status === 'completed' ? 0 : durMin,
      start_time: startIso,
      end_time: endIso,
      deadline: deadlineIso,
      actual_end: actualEnd,
      status,
      completion_note: completionNote,
    })
  }

  return out
}

// ── Materialization & Long-Term Conflict Engine ───────────────────────────────

/**
 * Generates DB insert payloads for unmaterialized occurrences within the active rolling horizon
 * (default 14 days). Places flexible occurrences using `findBestWindowForDuration` against each day's
 * occupied intervals so waking hours, fixed commitments, buffers, and dependencies are respected.
 */
export function buildSeriesMaterializedInserts(
  series,
  existingItems = [],
  userPrefs = {},
  tzCtx = { localDateStr: '2026-12-07', offsetStr: '+05:30', offsetMinutes: 330 },
  { windowDays = 14, userId = null, startDateStr = null } = {}
) {
  const fromDate = startDateStr || tzCtx.localDateStr
  const toDate = addDaysYmd(fromDate, Math.max(1, windowDays) - 1)
  const expanded = expandSeriesOccurrences(series, fromDate, toDate, tzCtx)
  if (expanded.length === 0) return { inserts: [], skipped: [] }

  const activeItems = (existingItems || []).filter((it) => it && it.status !== 'cancelled')
  const occExistsSet = new Set()
  for (const it of activeItems) {
    if (it.series_id && it.occurrence_date) {
      occExistsSet.add(`${it.series_id}:${it.occurrence_date}`)
    } else if (it.title && it.start_time) {
      const ld = isoToLocalYmd(it.start_time, tzCtx.offsetMinutes || 330)
      if (ld) occExistsSet.add(`title:${it.title.trim().toLowerCase()}:${ld}`)
    }
  }

  const workingWindows = buildWorkingWindowsJS({
    startDateStr: fromDate,
    horizonDays: Math.max(1, windowDays),
    wakeTime: userPrefs.wake_time || '06:00',
    sleepTime: userPrefs.sleep_time || '23:00',
    unavailableWindows: userPrefs.unavailable_windows || [],
    tzCtx,
    minStartMs: 0,
  })

  const occupied = [...activeItems]
  const inserts = []
  const skipped = []

  for (const occ of expanded) {
    if (occ.skipped_by_vacation || occ.skipped_by_exception || occ.status === 'cancelled') {
      skipped.push(occ)
      continue
    }
    const key1 = `${series.id}:${occ.occurrence_date}`
    const key2 = `title:${(series.title || '').trim().toLowerCase()}:${occ.occurrence_date}`
    if (occExistsSet.has(key1) || occExistsSet.has(key2)) continue

    let startIso = occ.start_time
    let endIso = occ.end_time
    let status = occ.status || 'scheduled'
    let note = occ.completion_note || null

    // If flexible time-of-day (no local_start_time), find open slot on that exact day!
    if (!startIso) {
      const dayWindows = workingWindows.filter((w) => w.dayStr === occ.occurrence_date)
      const nowMs = tzCtx?.now ? tzCtx.now.getTime() : Date.now()
      const dayFloorMs = occ.occurrence_date === tzCtx.localDateStr ? nowMs + 5 * 60000 : 0
      const dlMs = occ.deadline ? parseIsoMs(occ.deadline) : null
      const slot = findBestWindowForDuration({
        durMin: occ.duration_minutes,
        workingWindows: dayWindows,
        occupied,
        earliestMs: dayFloorMs,
        deadlineMs: dlMs,
        preferStartMs: null,
        prefPeriod: occ.preferred_period || userPrefs.preferred_period || null,
        tzCtx,
        taskObj: occ,
      })
      if (slot) {
        startIso = new Date(slot.start).toISOString()
        endIso = new Date(slot.end).toISOString()
      } else {
        status = 'unschedulable'
        startIso = null
        endIso = null
        note = `No ${occ.duration_minutes}m slot available on ${occ.occurrence_date}`
      }
    }

    const row = {
      ...(userId ? { user_id: userId } : {}),
      title: occ.title,
      task_type: occ.task_type,
      start_time: startIso,
      end_time: endIso,
      deadline: occ.deadline || null,
      priority: occ.priority,
      flexibility: occ.flexibility,
      status,
      duration_minutes: occ.duration_minutes,
      original_duration_minutes: occ.duration_minutes,
      remaining_duration_minutes: status === 'completed' ? 0 : occ.duration_minutes,
      splittable: occ.splittable,
      depends_on: occ.depends_on || [],
      preferred_period: occ.preferred_period || null,
      series_id: series.id,
      occurrence_date: occ.occurrence_date,
      is_exception: Boolean(occ.is_exception),
      completion_note: note,
    }
    inserts.push(row)
    occExistsSet.add(key1)
    if (startIso && endIso) occupied.push(row)
  }

  return { inserts, skipped }
}

/**
 * Merges real materialized DB rows with algorithmically expanded long-term virtual occurrences
 * across any [rangeStartDateStr, rangeEndDateStr] (weeks, months, or years out) without duplicates.
 */
export function mergeProjectedOccurrences({
  materializedItems = [],
  seriesList = [],
  rangeStartDateStr,
  rangeEndDateStr,
  tzCtx = { offsetStr: '+05:30', offsetMinutes: 330 },
}) {
  const result = (materializedItems || []).map((it) => {
    const s = (seriesList || []).find((sr) => sr.id === it.series_id)
    return s
      ? {
          ...it,
          is_recurring: true,
          recurrence_summary: formatRecurrenceSummary(s),
        }
      : it
  })

  if (!rangeStartDateStr || !rangeEndDateStr || !Array.isArray(seriesList) || seriesList.length === 0) {
    return result
  }

  const materializedKeys = new Set()
  for (const it of materializedItems || []) {
    if (it.series_id && it.occurrence_date) {
      materializedKeys.add(`${it.series_id}:${it.occurrence_date}`)
    } else if (it.series_id && it.start_time) {
      const ld = isoToLocalYmd(it.start_time, tzCtx.offsetMinutes || 330)
      if (ld) materializedKeys.add(`${it.series_id}:${ld}`)
    }
  }

  // Track materialized horizon boundary: occurrences on dates already materialized/cancelled via DB don't double-render
  for (const series of seriesList) {
    if (!series || series.status === 'cancelled' || series.status === 'paused') continue
    const expanded = expandSeriesOccurrences(series, rangeStartDateStr, rangeEndDateStr, tzCtx)
    for (const occ of expanded) {
      if (occ.skipped_by_vacation || occ.skipped_by_exception || occ.status === 'cancelled') continue
      if (materializedKeys.has(`${series.id}:${occ.occurrence_date}`)) continue
      // Only project virtual occurrences that have concrete wall times or show unplaced series days on calendar
      if (!occ.start_time && series.local_start_time) {
        occ.start_time = localWallToIso(occ.occurrence_date, series.local_start_time, tzCtx)
        occ.end_time = new Date(new Date(occ.start_time).getTime() + occ.duration_minutes * 60000).toISOString()
      }
      result.push(occ)
    }
  }

  return result.sort((a, b) => new Date(a.start_time || 0) - new Date(b.start_time || 0))
}

/**
 * Checks whether any candidate commitment or candidate recurring series collides with active
 * long-term recurring series weeks, months, or years ahead — without materializing thousands of rows.
 */
export function detectLongTermRecurrenceConflicts({
  candidateItems = [],
  candidateSeries = [],
  existingSeriesList = [],
  tzCtx = { localDateStr: '2026-12-07', offsetStr: '+05:30', offsetMinutes: 330 },
  checkHorizonDays = 365,
}) {
  const conflicts = []
  const offsetMin = tzCtx?.offsetMinutes ?? 330

  // 1) One-off future commitments vs active recurring series rules
  for (const item of candidateItems || []) {
    if (!item?.start_time || !item?.end_time) continue
    const sMs = parseIsoMs(item.start_time)
    const eMs = parseIsoMs(item.end_time)
    if (Number.isNaN(sMs) || Number.isNaN(eMs)) continue
    const ymd = isoToLocalYmd(item.start_time, offsetMin)
    if (!ymd) continue

    for (const series of existingSeriesList || []) {
      if (!series || series.status !== 'active' || !series.local_start_time) continue
      if (item.series_id && item.series_id === series.id) continue
      const occs = expandSeriesOccurrences(series, ymd, ymd, tzCtx)
      for (const occ of occs) {
        if (occ.skipped_by_vacation || occ.skipped_by_exception || !occ.start_time || !occ.end_time) continue
        const os = parseIsoMs(occ.start_time), oe = parseIsoMs(occ.end_time)
        if (sMs < oe && eMs > os) {
          conflicts.push({
            type: isFixedCommitmentJS(item) && isFixedCommitmentJS(series) ? 'fixed_vs_recurring_fixed' : 'item_vs_recurring',
            candidate_title: item.title,
            series_id: series.id,
            series_title: series.title,
            occurrence_date: ymd,
            message: `'${item.title}' on ${ymd} overlaps recurring '${series.title}' (${occ.recurrence_summary}).`,
          })
        }
      }
    }
  }

  // 2) New recurring series vs existing recurring series across checkHorizonDays (up to 365d / end_date)
  const today = tzCtx?.localDateStr || isoToLocalYmd(new Date().toISOString(), offsetMin)
  for (const newS of candidateSeries || []) {
    if (!newS?.local_start_time) continue
    const horizonEnd = newS.end_date && newS.end_date < addDaysYmd(today, checkHorizonDays)
      ? newS.end_date
      : addDaysYmd(today, checkHorizonDays)
    const newOccs = expandSeriesOccurrences(newS, newS.start_date || today, horizonEnd, tzCtx)
    for (const oldS of existingSeriesList || []) {
      if (!oldS || oldS.id === newS.id || oldS.status !== 'active' || !oldS.local_start_time) continue
      for (const no of newOccs) {
        if (no.skipped_by_vacation || no.skipped_by_exception || !no.start_time) continue
        const oldOccs = expandSeriesOccurrences(oldS, no.occurrence_date, no.occurrence_date, tzCtx)
        const hit = oldOccs.find((oo) => !oo.skipped_by_vacation && !oo.skipped_by_exception && oo.start_time && parseIsoMs(no.start_time) < parseIsoMs(oo.end_time) && parseIsoMs(no.end_time) > parseIsoMs(oo.start_time))
        if (hit) {
          conflicts.push({
            type: isFixedCommitmentJS(newS) && isFixedCommitmentJS(oldS) ? 'recurring_fixed_conflict' : 'recurring_overlap',
            candidate_title: newS.title,
            series_id: oldS.id,
            series_title: oldS.title,
            occurrence_date: no.occurrence_date,
            message: `Recurring '${newS.title}' conflicts with existing recurring '${oldS.title}' starting on ${no.occurrence_date}.`,
          })
          break
        }
      }
    }
  }

  return conflicts
}

export function newSeriesId() {
  return crypto.randomUUID()
}

export function makeSeriesUpsertOp(series) {
  return { op: 'upsert', series }
}

export function makeSeriesExceptionOp(seriesId, occurrenceDate, patch) {
  return { op: 'exception', series_id: seriesId, occurrence_date: occurrenceDate, patch }
}

export function makeSeriesDeleteOp(seriesId) {
  return { op: 'delete', series_id: seriesId }
}

/**
 * Projects active recurring series occurrences onto any planning/recovery horizon AND explicit
 * far-future dates (>14 days out) so future projected commitments participate in actual EDF slot
 * allocation and Cronos recovery, not merely calendar rendering or conflict warnings.
 */
export function projectSeriesIntoHorizon({
  existingItems = [],
  seriesList = [],
  targetDates = [],
  startDateStr = null,
  horizonDays = 14,
  userPrefs = {},
  tzCtx = { localDateStr: '2026-12-07', offsetStr: '+05:30', offsetMinutes: 330 },
}) {
  if (!Array.isArray(seriesList) || seriesList.length === 0) return []
  const offsetMin = tzCtx?.offsetMinutes ?? 330
  const baseStart = startDateStr || tzCtx?.localDateStr || isoToLocalYmd(new Date().toISOString(), offsetMin)
  const baseEnd = addDaysYmd(baseStart, Math.max(1, horizonDays) - 1)

  const datesToCheck = new Set()
  for (let i = 0; i < Math.max(1, horizonDays); i++) {
    datesToCheck.add(addDaysYmd(baseStart, i))
  }
  for (const d of targetDates || []) {
    const clean = String(d || '').slice(0, 10)
    if (clean && clean >= baseStart) datesToCheck.add(clean)
  }
  // If any targetDate sits slightly beyond baseEnd (e.g. a deadline 45 days out), also include the week window
  // leading up to targetDate (capped cleanly) so multi-day EDF search around that date sees recurring anchors
  const sortedDates = [...datesToCheck].sort()
  const expandedDateSet = new Set(sortedDates)
  for (const td of sortedDates) {
    if (td > baseEnd) {
      for (let k = -3; k <= 3; k++) {
        const adj = addDaysYmd(td, k)
        if (adj >= baseStart) expandedDateSet.add(adj)
      }
    }
  }

  const materializedKeys = new Set()
  for (const it of existingItems || []) {
    if (!it || it.status === 'cancelled') continue
    if (it.series_id && it.occurrence_date) {
      materializedKeys.add(`${it.series_id}:${it.occurrence_date}`)
    } else if (it.series_id && it.start_time) {
      const ld = isoToLocalYmd(it.start_time, offsetMin)
      if (ld) materializedKeys.add(`${it.series_id}:${ld}`)
    }
  }

  const sortedAllDates = [...expandedDateSet].sort()
  const projected = []
  const occupied = [...(existingItems || []).filter((it) => it && it.status !== 'cancelled')]

  // Process by date so same-day projected occurrences respect each other cleanly
  for (const ymd of sortedAllDates) {
    let dayWindows = null
    for (const s of seriesList) {
      if (!s || s.status !== 'active') continue
      if (materializedKeys.has(`${s.id}:${ymd}`)) continue
      const occs = expandSeriesOccurrences(s, ymd, ymd, tzCtx)
      for (const occ of occs) {
        if (occ.skipped_by_vacation || occ.skipped_by_exception || occ.status === 'cancelled' || occ.status === 'completed' || occ.status === 'missed') {
          continue
        }
        if (!occ.start_time && s.local_start_time) {
          occ.start_time = localWallToIso(ymd, s.local_start_time, tzCtx)
          occ.end_time = new Date(new Date(occ.start_time).getTime() + occ.duration_minutes * 60000).toISOString()
        }
        if (!occ.start_time) {
          if (!dayWindows) {
            dayWindows = buildWorkingWindowsJS({
              startDateStr: ymd,
              horizonDays: 1,
              wakeTime: userPrefs.wake_time || '06:00',
              sleepTime: userPrefs.sleep_time || '23:00',
              unavailableWindows: userPrefs.unavailable_windows || [],
              tzCtx,
              minStartMs: 0,
            })
          }
          const dlMs = occ.deadline ? parseIsoMs(occ.deadline) : null
          const slot = findBestWindowForDuration({
            durMin: occ.duration_minutes,
            workingWindows: dayWindows,
            occupied,
            earliestMs: 0,
            deadlineMs: dlMs,
            preferStartMs: null,
            prefPeriod: occ.preferred_period || userPrefs.preferred_period || null,
            tzCtx,
            taskObj: occ,
          })
          if (slot) {
            occ.start_time = new Date(slot.start).toISOString()
            occ.end_time = new Date(slot.end).toISOString()
          }
        }
        if (occ.start_time && occ.end_time) {
          projected.push(occ)
          occupied.push(occ)
          materializedKeys.add(`${s.id}:${ymd}`)
        }
      }
    }
  }

  return projected
}

/**
 * Automatically materializes upcoming actionable sessions within `[today .. +(windowDays-1)]`
 * as calendar time advances, strictly algorithmically (zero AI calls) and idempotently.
 */
export async function ensureRollingWindowMaterializedJS(
  supabase,
  userId,
  { rawItems = null, seriesList = null, userPrefs = {}, tzCtx, windowDays = 14, alreadyLocked = false } = {}
) {
  if (!supabase || !userId || typeof supabase.rpc !== 'function') {
    return { inserted: [], rawItems: rawItems || [], synced: false }
  }
  const activeSeries = (seriesList || []).filter((s) => s && s.status === 'active')
  if (activeSeries.length === 0) {
    return { inserted: [], rawItems: rawItems || [], synced: false }
  }

  const checkMissing = (itemsNow, sListNow) => {
    const missing = []
    let running = [...(itemsNow || [])]
    for (const s of sListNow) {
      if (!s || s.status !== 'active') continue
      const mat = buildSeriesMaterializedInserts(s, running, userPrefs, tzCtx, { windowDays, userId })
      if (mat.inserts.length > 0) {
        missing.push(...mat.inserts)
        running = [...running, ...mat.inserts]
      }
    }
    return missing
  }

  // Fast pure in-memory pre-check avoids acquiring any DB lock on normal steady-state refreshes!
  if (rawItems) {
    const preMissing = checkMissing(rawItems, activeSeries)
    if (preMissing.length === 0) {
      return { inserted: [], rawItems, synced: false }
    }
  }

  const runMaterialize = async () => {
    // Re-read authoritative items + series inside lock to prevent any duplicate materialization across workers
    const [{ data: freshRows }, freshSeries, uAuth] = await Promise.all([
      supabase.from('schedule_items').select('*').eq('user_id', userId).neq('status', 'cancelled'),
      fetchRecurrenceSeriesJS(supabase, userId),
      supabase.auth.admin.getUserById(userId).catch(() => ({ data: null })),
    ])
    const schedMetaMap = uAuth?.data?.user?.user_metadata?.task_sched_meta || {}
    const itemsNow = Array.isArray(freshRows)
      ? freshRows.map((r) => ({ ...(schedMetaMap[r.id] || {}), ...r }))
      : (rawItems || [])
    const missing = checkMissing(itemsNow, freshSeries)
    if (missing.length === 0) {
      return { inserted: [], rawItems: itemsNow, synced: false }
    }
    const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
      inserts: missing,
      lockKey: `user:${userId}`,
    })
    return {
      inserted: mut.inserted || [],
      rawItems: [...itemsNow, ...(mut.inserted || [])],
      synced: (mut.inserted || []).length > 0,
    }
  }

  if (alreadyLocked) return runMaterialize()
  return withUserLockJS(supabase, userId, null, () => runMaterialize())
}

// ── Recurrence Series Store (006 Table + Seamless Pre-006 UserMetadata Fallback) ──

function isMissingSeriesTableError(err) {
  if (!err) return false
  const code = String(err.code || '')
  const msg = String(err.message || '')
  return code === 'PGRST205' || code === '42P01' || /recurrence_series.*not exist|schema cache/i.test(msg)
}

const SERIES_TABLE_COLUMNS = [
  'id',
  'user_id',
  'title',
  'task_type',
  'priority',
  'flexibility',
  'movability',
  'splittable',
  'preferred_period',
  'depends_on',
  'venue',
  'duration_minutes',
  'local_start_time',
  'frequency',
  'interval_value',
  'interval_unit',
  'by_days',
  'by_month_day',
  'start_date',
  'end_date',
  'max_occurrences',
  'exceptions',
  'vacation_ranges',
  'completion_count',
  'missed_count',
  'status',
  'timezone',
  'parent_series_id',
]

function toDbSeriesRow(s, userId) {
  const row = { user_id: userId, updated_at: new Date().toISOString() }
  for (const col of SERIES_TABLE_COLUMNS) {
    if (col === 'user_id') continue
    if (s[col] !== undefined) row[col] = s[col]
  }
  return row
}

export async function fetchRecurrenceSeriesJS(supabase, userId, { includeCancelled = false } = {}) {
  if (!supabase || !userId) return []
  try {
    const { data, error } = await supabase
      .from('recurrence_series')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: true })
    if (!error && Array.isArray(data)) {
      return includeCancelled ? data : data.filter((s) => s.status !== 'cancelled')
    }
    if (error && !isMissingSeriesTableError(error)) {
      console.warn('fetchRecurrenceSeriesJS error:', error.message)
    }
  } catch {}

  try {
    const { data } = await supabase.auth.admin.getUserById(userId)
    const meta = data?.user?.user_metadata || {}
    const list = Array.isArray(meta.recurrence_series) ? meta.recurrence_series : []
    return includeCancelled ? list : list.filter((s) => s && s.status !== 'cancelled')
  } catch {
    return []
  }
}

async function saveMetaSeriesFallback(supabase, userId, updaterFn) {
  const { data } = await supabase.auth.admin.getUserById(userId)
  const meta = data?.user?.user_metadata || {}
  const prev = Array.isArray(meta.recurrence_series) ? meta.recurrence_series : []
  const next = updaterFn(prev).slice(0, 60)
  await supabase.auth.admin.updateUserById(userId, { user_metadata: { ...meta, recurrence_series: next } })
  return next
}

export async function upsertRecurrenceSeriesJS(supabase, userId, seriesObj) {
  if (!supabase || !userId || !seriesObj) return seriesObj
  const s = { ...seriesObj, id: seriesObj.id || newSeriesId(), user_id: userId }
  const dbRow = toDbSeriesRow(s, userId)
  try {
    const { data, error } = await supabase
      .from('recurrence_series')
      .upsert(dbRow, { onConflict: 'id' })
      .select()
      .single()
    if (!error && data) return { ...s, ...data }
    if (error && !isMissingSeriesTableError(error)) {
      throw new Error(`recurrence_series upsert failed: ${error.message}`)
    }
  } catch (err) {
    if (!isMissingSeriesTableError(err)) throw err
  }

  await saveMetaSeriesFallback(supabase, userId, (prev) => {
    const idx = prev.findIndex((x) => x.id === s.id)
    if (idx >= 0) {
      const copy = [...prev]
      copy[idx] = { ...copy[idx], ...s, updated_at: new Date().toISOString() }
      return copy
    }
    return [...prev, { ...s, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }]
  })
  return s
}

export async function deleteAllRecurrenceSeriesJS(supabase, userId) {
  if (!supabase || !userId) return
  try {
    const { error } = await supabase.from('recurrence_series').delete().eq('user_id', userId)
    if (error && isMissingSeriesTableError(error)) {
      await saveMetaSeriesFallback(supabase, userId, () => [])
    }
  } catch {
    await saveMetaSeriesFallback(supabase, userId, () => []).catch(() => {})
  }
}

export async function recordSeriesOccurrenceExceptionJS(supabase, userId, seriesId, occurrenceDate, exceptionPatch) {
  if (!supabase || !userId || !seriesId || !occurrenceDate) return null
  const list = await fetchRecurrenceSeriesJS(supabase, userId, { includeCancelled: true })
  const target = list.find((s) => s.id === seriesId)
  if (!target) return null
  const prevEx = target.exceptions && typeof target.exceptions === 'object' ? { ...target.exceptions } : {}
  const prevEntry = prevEx[occurrenceDate] || {}
  prevEx[occurrenceDate] = {
    ...prevEntry,
    ...exceptionPatch,
    updated_at: new Date().toISOString(),
  }
  const incCompleted = exceptionPatch?.type === 'completed' && prevEntry.type !== 'completed' ? 1 : 0
  const incMissed = exceptionPatch?.type === 'missed' && prevEntry.type !== 'missed' ? 1 : 0
  return upsertRecurrenceSeriesJS(supabase, userId, {
    ...target,
    exceptions: prevEx,
    completion_count: Number(target.completion_count || 0) + incCompleted,
    missed_count: Number(target.missed_count || 0) + incMissed,
  })
}

/**
 * Resolves a series target cleanly by id, title match, or associated occurrence item.
 */
export function matchRecurrenceSeries(op = {}, seriesList = [], activeItems = []) {
  const sid = op.target_series_id || op.series_id
  if (sid) {
    const exact = seriesList.find((s) => s.id === sid)
    if (exact) return exact
  }
  if (op.target_id) {
    const item = activeItems.find((it) => it.id === op.target_id)
    if (item?.series_id) {
      const hit = seriesList.find((s) => s.id === item.series_id)
      if (hit) return hit
    }
  }
  const q = String(op.match_title || op.title || '').trim().toLowerCase()
  if (q) {
    const exactTitle = seriesList.find((s) => s.title.toLowerCase() === q)
    if (exactTitle) return exactTitle
    const partial = seriesList.find((s) => s.title.toLowerCase().includes(q) || q.includes(s.title.toLowerCase()))
    if (partial) return partial
  }
  return null
}

/**
 * Executes scoped recurrence mutations (`this_only`, `this_and_future`, `entire_series`, `vacation`, `missed`)
 * returning staged table mutations + series upserts so the entire workflow commits cleanly & deterministically.
 */
export function buildScopedSeriesPlan({
  op,
  series,
  allSeriesList = [],
  existingItems = [],
  tzCtx,
  userPrefs = {},
  userId = null,
}) {
  const kind = String(op.op || op.action || '').toLowerCase()
  const scope = op.scope || (kind === 'vacation' ? 'vacation' : kind === 'missed' ? 'missed' : null)
  const updates = op.updates || {}
  const offsetMin = tzCtx?.offsetMinutes ?? 330
  const todayStr = tzCtx?.localDateStr || isoToLocalYmd(new Date().toISOString(), offsetMin)
  const effDate = op.effective_date || op.match_date || todayStr

  const dbDeletes = []
  const dbUpdates = []
  const dbInserts = []
  const seriesUpserts = []
  const notes = []

  // 1) Vacation / Pause range across target series OR all active series
  if (kind === 'vacation' || scope === 'vacation') {
    const vacRange = op.vacation_start
      ? { start_date: op.vacation_start, end_date: op.vacation_end || op.vacation_start, reason: op.vacation_reason || 'Vacation / Time off' }
      : parseVacationRange(op.raw_message || updates.completion_note || '', tzCtx)
    if (!vacRange) return { handled: false, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }

    const targetSeries = series ? [series] : allSeriesList.filter((s) => s.status === 'active')
    for (const sr of targetSeries) {
      const nextVac = [...(Array.isArray(sr.vacation_ranges) ? sr.vacation_ranges : []), vacRange]
      const updatedSr = { ...sr, vacation_ranges: nextVac }
      seriesUpserts.push(updatedSr)

      // Cancel/skip materialized uncompleted occurrences inside the vacation window without deleting history or future weeks
      const affectedRows = existingItems.filter(
        (it) =>
          it.series_id === sr.id &&
          it.status !== 'completed' &&
          it.status !== 'cancelled' &&
          it.occurrence_date &&
          it.occurrence_date >= vacRange.start_date &&
          it.occurrence_date <= vacRange.end_date
      )
      for (const ar of affectedRows) dbDeletes.push(ar.id)
    }
    notes.push(`Paused recurring commitments for vacation (${vacRange.start_date} to ${vacRange.end_date}); future occurrences remain intact.`)
    return { handled: true, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }
  }

  if (!series) return { handled: false, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }

  // 2) Single occurrence modification / skip / missed / complete (`this_only` or `missed`)
  if (scope === 'this_only' || scope === 'missed' || kind === 'missed' || kind === 'skip') {
    const targetDate =
      effDate ||
      (updates.start_time ? isoToLocalYmd(updates.start_time, offsetMin) : todayStr)
    const occRow = existingItems.find(
      (it) =>
        it.series_id === series.id &&
        it.occurrence_date === targetDate &&
        it.status !== 'cancelled'
    )
    const isCancelOrSkip = ['cancel', 'delete', 'skip'].includes(kind)
    const isMissed = kind === 'missed' || scope === 'missed'
    const nextEx = { ...(series.exceptions || {}) }

    if (isCancelOrSkip) {
      nextEx[targetDate] = { type: 'skipped', reason: updates.completion_note || 'Skipped occurrence', updated_at: new Date().toISOString() }
      if (occRow) dbDeletes.push(occRow.id)
      notes.push(`Skipped '${series.title}' on ${targetDate} only; future recurring occurrences untouched.`)
    } else if (isMissed) {
      nextEx[targetDate] = { type: 'missed', reason: updates.completion_note || 'Missed session', updated_at: new Date().toISOString() }
      if (occRow) {
        dbUpdates.push({ id: occRow.id, patch: { status: 'missed', is_exception: true, completion_note: updates.completion_note || 'Missed session' } })
      }
      notes.push(`Marked '${series.title}' on ${targetDate} as missed without disrupting future occurrences.`)
    } else {
      // Single occurrence reschedule / time change (`this_only`)
      const newStart = updates.start_time || occRow?.start_time || localWallToIso(targetDate, series.local_start_time, tzCtx)
      const dur = Number(updates.duration_minutes) || occRow?.duration_minutes || series.duration_minutes || 60
      const newEnd = updates.end_time || (newStart ? new Date(parseIsoMs(newStart) + dur * 60000).toISOString() : null)
      nextEx[targetDate] = {
        type: 'rescheduled',
        start_time: newStart,
        end_time: newEnd,
        duration_minutes: dur,
        title: updates.title || series.title,
        reason: updates.completion_note || `Rescheduled single occurrence (${targetDate})`,
        updated_at: new Date().toISOString(),
      }
      if (occRow) {
        dbUpdates.push({
          id: occRow.id,
          patch: {
            ...(updates.title ? { title: updates.title } : {}),
            start_time: newStart,
            end_time: newEnd,
            duration_minutes: dur,
            remaining_duration_minutes: dur,
            status: 'rescheduled',
            is_exception: true,
            completion_note: nextEx[targetDate].reason,
          },
        })
      } else {
        dbInserts.push({
          ...(userId ? { user_id: userId } : {}),
          title: updates.title || series.title,
          task_type: series.task_type,
          priority: series.priority,
          flexibility: series.flexibility,
          duration_minutes: dur,
          original_duration_minutes: dur,
          remaining_duration_minutes: dur,
          start_time: newStart,
          end_time: newEnd,
          status: 'rescheduled',
          series_id: series.id,
          occurrence_date: targetDate,
          is_exception: true,
          completion_note: nextEx[targetDate].reason,
        })
      }
      notes.push(`Updated '${series.title}' for ${targetDate} only; recurring rule remains intact.`)
    }

    seriesUpserts.push({
      ...series,
      exceptions: nextEx,
      ...(isMissed && series.exceptions?.[targetDate]?.type !== 'missed' ? { missed_count: Number(series.missed_count || 0) + 1 } : {}),
    })
    return { handled: true, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }
  }

  // 3) Split from `effective_date` onward (`this_and_future`): preserve history prior to effective_date, start successor series!
  if (scope === 'this_and_future') {
    const splitDate = effDate >= series.start_date ? effDate : series.start_date
    const dayBefore = addDaysYmd(splitDate, -1)

    // Remove uncompleted occurrences >= splitDate belonging to old series
    for (const it of existingItems) {
      if (it.series_id === series.id && it.status !== 'completed' && it.status !== 'cancelled' && (!it.occurrence_date || it.occurrence_date >= splitDate)) {
        dbDeletes.push(it.id)
      }
    }

    // Close/truncate old series cleanly before splitDate (or cancel if splitDate === series.start_date)
    const truncatedOld =
      splitDate <= series.start_date
        ? { ...series, status: 'cancelled' }
        : { ...series, end_date: dayBefore }
    seriesUpserts.push(truncatedOld)

    if (!['cancel', 'delete'].includes(kind)) {
      const nextLocalTime = updates.start_time ? isoToLocalHhMm(updates.start_time, offsetMin) : (op.new_local_time || series.local_start_time)
      const nextDur = Number(updates.duration_minutes) || series.duration_minutes || 60
      const parsedRulePatch = op.new_recurrence ? parseRecurrenceRuleFromNL(op.raw_message || op.new_recurrence, { ...series, ...updates, recurrence: op.new_recurrence, start_time: updates.start_time }, tzCtx) : null
      const successor = {
        ...series,
        ...(parsedRulePatch ? {
          frequency: parsedRulePatch.frequency,
          interval_value: parsedRulePatch.interval_value,
          interval_unit: parsedRulePatch.interval_unit,
          by_days: parsedRulePatch.by_days,
          by_month_day: parsedRulePatch.by_month_day,
        } : {}),
        id: newSeriesId(),
        parent_series_id: series.id,
        title: updates.title || series.title,
        duration_minutes: nextDur,
        local_start_time: nextLocalTime,
        priority: updates.priority || series.priority,
        start_date: splitDate,
        end_date: series.end_date,
        exceptions: {},
        completion_count: 0,
        missed_count: 0,
        status: 'active',
      }
      seriesUpserts.push(successor)
      const remainingAfterDeletes = existingItems.filter((it) => !dbDeletes.includes(it.id))
      const mat = buildSeriesMaterializedInserts(successor, remainingAfterDeletes, userPrefs, tzCtx, { windowDays: 14, userId, startDateStr: splitDate })
      dbInserts.push(...mat.inserts)
      notes.push(`Split routine '${series.title}' from ${splitDate} onward cleanly (past history preserved).`)
    } else {
      notes.push(`Stopped future occurrences of '${series.title}' starting ${splitDate} (past history preserved).`)
    }
    return { handled: true, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }
  }

  // 4) Modify or cancel ENTIRE series (`entire_series`)
  if (scope === 'entire_series') {
    // Delete future uncompleted rows (`occurrence_date >= todayStr`), preserving historical completed rows
    for (const it of existingItems) {
      if (it.series_id === series.id && it.status !== 'completed' && it.status !== 'cancelled' && (!it.occurrence_date || it.occurrence_date >= todayStr)) {
        dbDeletes.push(it.id)
      }
    }
    if (['cancel', 'delete'].includes(kind)) {
      seriesUpserts.push({ ...series, status: 'cancelled' })
      notes.push(`Cancelled recurring series '${series.title}' cleanly while retaining completed history.`)
    } else {
      const nextLocalTime = updates.start_time ? isoToLocalHhMm(updates.start_time, offsetMin) : (op.new_local_time || series.local_start_time)
      const nextDur = Number(updates.duration_minutes) || series.duration_minutes || 60
      const parsedRulePatch = op.new_recurrence
        ? parseRecurrenceRuleFromNL(op.raw_message || op.new_recurrence, { ...series, ...updates, recurrence: op.new_recurrence, start_time: updates.start_time }, tzCtx)
        : null
      const updatedSeries = {
        ...series,
        ...(parsedRulePatch ? {
          frequency: parsedRulePatch.frequency,
          interval_value: parsedRulePatch.interval_value,
          interval_unit: parsedRulePatch.interval_unit,
          by_days: parsedRulePatch.by_days,
          by_month_day: parsedRulePatch.by_month_day,
        } : {}),
        title: updates.title || series.title,
        duration_minutes: nextDur,
        local_start_time: nextLocalTime,
        priority: updates.priority || series.priority,
        status: 'active',
      }
      seriesUpserts.push(updatedSeries)
      const remainingAfterDeletes = existingItems.filter((it) => !dbDeletes.includes(it.id))
      const mat = buildSeriesMaterializedInserts(updatedSeries, remainingAfterDeletes, userPrefs, tzCtx, { windowDays: 14, userId, startDateStr: todayStr })
      dbInserts.push(...mat.inserts)
      notes.push(`Permanently updated recurring series '${updatedSeries.title}' (${formatRecurrenceSummary(updatedSeries)}).`)
    }
    return { handled: true, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }
  }

  return { handled: false, dbDeletes, dbUpdates, dbInserts, seriesUpserts, notes }
}
