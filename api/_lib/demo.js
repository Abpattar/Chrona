import crypto from 'crypto'
import { createClient } from '@supabase/supabase-js'
import {
  addDaysYmd,
  dayOfWeekYmd,
  localWallToIso,
  buildSeriesMaterializedInserts,
  projectSeriesIntoHorizon,
  fetchRecurrenceSeriesJS,
  makeSeriesUpsertOp,
  makeSeriesDeleteOp,
  newSeriesId,
} from './recurrence.js'
import {
  isFixedCommitmentJS,
  buildWorkingWindowsJS,
  validatePlanJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
} from './scheduler.js'
import {
  fetchRawActiveScheduleItems,
  getUserMeta,
} from './chrona.js'

export const DEMO_EMAIL = 'demo@chrona.app'
export const DEMO_DISPLAY_NAME = 'Alex Rivera (Chrona Demo)'
export const DEMO_HORIZON_DAYS = 90

export function isDemoWorkspaceUser(userOrMeta = null, email = '') {
  const resolvedEmail = String(email || userOrMeta?.email || '').trim().toLowerCase()
  if (resolvedEmail === DEMO_EMAIL) return true
  if (userOrMeta?.is_demo_workspace === true) return true
  if (userOrMeta?.user_metadata?.is_demo_workspace === true) return true
  return false
}

function getDemoAccountPassword() {
  const explicit = String(process.env.CHRONA_DEMO_PASSWORD || '').trim()
  if (explicit) return explicit
  const secret = String(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || 'chrona-demo-local-seed')
  return crypto.createHmac('sha256', secret).update('chrona-demo-workspace-v1').digest('hex').slice(0, 24) + 'Ch!9'
}

function pickDateOnOrAfter(baseYmd, minOffset, allowedDows, maxOffset = DEMO_HORIZON_DAYS - 1, blockedDates = new Set()) {
  const allowedSet = Array.isArray(allowedDows) && allowedDows.length > 0 ? new Set(allowedDows) : null
  for (let off = Math.max(0, minOffset); off <= maxOffset; off++) {
    const candidate = addDaysYmd(baseYmd, off)
    if (blockedDates.has(candidate)) continue
    if (!allowedSet || allowedSet.has(dayOfWeekYmd(candidate))) {
      return candidate
    }
  }
  throw new Error(`No matching demo date found from ${baseYmd} (minOffset=${minOffset})`)
}

function makeWallWindow(ymd, startHhMm, durationMin, tzCtx) {
  const startIso = localWallToIso(ymd, startHhMm, tzCtx)
  const endIso = new Date(new Date(startIso).getTime() + durationMin * 60000).toISOString()
  return { start_time: startIso, end_time: endIso }
}

/**
 * Deterministically builds a valid, conflict-free 90-day demo schedule starting from
 * `tzCtx.localDateStr` using Chrona recurrence series + realistic occasional tasks/events.
 * Zero AI calls.
 */
export function buildDemoWorkspacePlan(tzCtx = { localDateStr: '2026-12-07', offsetMinutes: 330, offsetStr: '+05:30', timeZone: 'Asia/Kolkata' }, userId = null) {
  const todayStr = tzCtx?.localDateStr || '2026-12-07'
  const horizonEndStr = addDaysYmd(todayStr, DEMO_HORIZON_DAYS - 1)
  const timeZone = tzCtx?.timeZone || 'Asia/Kolkata'

  const seriesDefs = {
    wake: {
      id: newSeriesId(),
      title: 'Wake Up & Morning Hydration',
      task_type: 'routine',
      priority: 2,
      flexibility: false,
      movability: 'immovable',
      splittable: false,
      venue: null,
      duration_minutes: 20,
      local_start_time: '06:30',
      frequency: 'daily',
      interval_value: 1,
      interval_unit: 'day',
      by_days: [],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    breakfast: {
      id: newSeriesId(),
      title: 'Breakfast',
      task_type: 'meal',
      priority: 2,
      flexibility: false,
      movability: 'immovable',
      splittable: false,
      venue: null,
      duration_minutes: 30,
      local_start_time: '07:30',
      frequency: 'daily',
      interval_value: 1,
      interval_unit: 'day',
      by_days: [],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    college: {
      id: newSeriesId(),
      title: 'College Lectures & Lab',
      task_type: 'class',
      priority: 1,
      flexibility: false,
      movability: 'immovable',
      splittable: false,
      venue: 'University Campus',
      duration_minutes: 450,
      local_start_time: '08:30',
      frequency: 'weekdays',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [1, 2, 3, 4, 5],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    cybersecurity: {
      id: newSeriesId(),
      title: 'Cybersecurity Course',
      task_type: 'study',
      priority: 2,
      flexibility: true,
      movability: 'fluid',
      splittable: true,
      preferred_period: 'evening',
      venue: null,
      duration_minutes: 60,
      local_start_time: '17:00',
      frequency: 'daily',
      interval_value: 1,
      interval_unit: 'day',
      by_days: [],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    gym: {
      id: newSeriesId(),
      title: 'Gym Strength & Conditioning',
      task_type: 'gym',
      priority: 2,
      flexibility: true,
      movability: 'negotiable',
      splittable: false,
      preferred_period: 'evening',
      venue: null,
      duration_minutes: 60,
      local_start_time: '18:00',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [1, 3, 5],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    dinner: {
      id: newSeriesId(),
      title: 'Dinner',
      task_type: 'meal',
      priority: 2,
      flexibility: false,
      movability: 'immovable',
      splittable: false,
      venue: null,
      duration_minutes: 30,
      local_start_time: '20:00',
      frequency: 'daily',
      interval_value: 1,
      interval_unit: 'day',
      by_days: [],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    gaming: {
      id: newSeriesId(),
      title: 'Gaming, Entertainment & Relaxation',
      task_type: 'personal',
      priority: 4,
      flexibility: true,
      movability: 'fluid',
      splittable: true,
      preferred_period: 'night',
      venue: null,
      duration_minutes: 60,
      local_start_time: '20:45',
      frequency: 'daily',
      interval_value: 1,
      interval_unit: 'day',
      by_days: [],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    sleepPrep: {
      id: newSeriesId(),
      title: 'Sleep Wind-Down (Sleep 11:00 PM–6:30 AM)',
      task_type: 'routine',
      priority: 2,
      flexibility: false,
      movability: 'immovable',
      splittable: false,
      venue: null,
      duration_minutes: 15,
      local_start_time: '22:45',
      frequency: 'daily',
      interval_value: 1,
      interval_unit: 'day',
      by_days: [],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    satProgramming: {
      id: newSeriesId(),
      title: 'Saturday Programming Classes',
      task_type: 'class',
      priority: 1,
      flexibility: false,
      movability: 'immovable',
      splittable: false,
      venue: 'Tech Hub Academy',
      duration_minutes: 150,
      local_start_time: '09:30',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [6],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    satOutdoor: {
      id: newSeriesId(),
      title: 'Outdoor Run & Sports',
      task_type: 'personal',
      priority: 3,
      flexibility: true,
      movability: 'fluid',
      splittable: false,
      preferred_period: 'afternoon',
      venue: null,
      duration_minutes: 75,
      local_start_time: '14:30',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [6],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    satProject: {
      id: newSeriesId(),
      title: 'Weekend Personal Project Sprint',
      task_type: 'work',
      priority: 3,
      flexibility: true,
      movability: 'fluid',
      splittable: true,
      preferred_period: 'evening',
      venue: null,
      duration_minutes: 75,
      local_start_time: '18:30',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [6],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    sunLearning: {
      id: newSeriesId(),
      title: 'Sunday Learning Session & Weekly Revision',
      task_type: 'study',
      priority: 2,
      flexibility: true,
      movability: 'negotiable',
      splittable: true,
      preferred_period: 'morning',
      venue: null,
      duration_minutes: 120,
      local_start_time: '09:30',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [0],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    sunProject: {
      id: newSeriesId(),
      title: 'Sunday Personal Coding Project & Relaxation',
      task_type: 'work',
      priority: 3,
      flexibility: true,
      movability: 'fluid',
      splittable: true,
      preferred_period: 'afternoon',
      venue: null,
      duration_minutes: 90,
      local_start_time: '14:00',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [0],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
    sunOutdoor: {
      id: newSeriesId(),
      title: 'Sunday Outdoor Trail Walk & Unwind',
      task_type: 'personal',
      priority: 3,
      flexibility: true,
      movability: 'fluid',
      splittable: false,
      preferred_period: 'evening',
      venue: null,
      duration_minutes: 75,
      local_start_time: '18:15',
      frequency: 'selected_days',
      interval_value: 1,
      interval_unit: 'week',
      by_days: [0],
      by_month_day: null,
      start_date: todayStr,
      end_date: horizonEndStr,
      exceptions: {},
      vacation_ranges: [],
      status: 'active',
      timezone: timeZone,
    },
  }

  const usedFullCollegeDays = new Set()
  const usedEveningDays = new Set()
  const usedMiddayWeekendDays = new Set()
  const phase1Items = []
  const phase2Defs = []

  const addItem = (key, def, dependsOnKeys = []) => {
    const w = makeWallWindow(def.date, def.startHhMm, def.duration_minutes, tzCtx)
    const row = {
      ...(userId ? { user_id: userId } : {}),
      _demo_key: key,
      title: def.title,
      task_type: def.task_type,
      start_time: w.start_time,
      end_time: w.end_time,
      deadline: def.deadline || null,
      priority: def.priority,
      flexibility: def.flexibility,
      movability: def.movability || (def.flexibility ? 'fluid' : 'immovable'),
      splittable: def.splittable,
      preferred_period: def.preferred_period || null,
      depends_on: [],
      venue: def.venue || null,
      duration_minutes: def.duration_minutes,
      original_duration_minutes: def.duration_minutes,
      remaining_duration_minutes: def.duration_minutes,
      status: 'scheduled',
      completion_note: def.completion_note || null,
    }
    if (dependsOnKeys.length > 0) {
      phase2Defs.push({ row, dependsOnKeys })
    } else {
      phase1Items.push(row)
    }
  }

  // Track occupied College dates so weekday full-day exams/holidays/workshops never collide
  const skipCollege = (ymd, reason) => {
    usedFullCollegeDays.add(ymd)
    seriesDefs.college.exceptions[ymd] = { type: 'skipped', reason }
  }
  const skipEveningMealAndGaming = (ymd, reason) => {
    seriesDefs.dinner.exceptions[ymd] = { type: 'skipped', reason }
    seriesDefs.gaming.exceptions[ymd] = { type: 'skipped', reason }
  }

  // ── 1. Week 1..4 Assignments (with dependencies & deadlines) ──────────────────
  const osPrepDay = pickDateOnOrAfter(todayStr, 2, [2, 4], 10, usedEveningDays)
  usedEveningDays.add(osPrepDay)
  addItem('os_prep', {
    date: osPrepDay,
    startHhMm: '18:15',
    duration_minutes: 60,
    title: 'OS Kernel Threading Assignment Draft',
    task_type: 'study',
    priority: 2,
    flexibility: true,
    splittable: true,
    preferred_period: 'evening',
    deadline: localWallToIso(addDaysYmd(osPrepDay, 2), '16:55', tzCtx),
    completion_note: 'Prerequisite draft before final OS assignment submission',
  })

  const osSubmitDay = pickDateOnOrAfter(osPrepDay, 2, [1, 2, 3, 4, 5], 7, usedEveningDays)
  usedEveningDays.add(osSubmitDay)
  addItem(
    'os_submit',
    {
      date: osSubmitDay,
      startHhMm: '16:10',
      duration_minutes: 45,
      title: 'OS Kernel Lab Assignment Submission',
      task_type: 'study',
      priority: 1,
      flexibility: true,
      movability: 'negotiable',
      splittable: false,
      preferred_period: 'afternoon',
      deadline: localWallToIso(osSubmitDay, '23:55', tzCtx),
      completion_note: 'Hard portal submission deadline',
    },
    ['os_prep']
  )

  const cryptoPrepDay = pickDateOnOrAfter(todayStr, 14, [2, 4], 23, usedEveningDays)
  usedEveningDays.add(cryptoPrepDay)
  addItem('crypto_prep', {
    date: cryptoPrepDay,
    startHhMm: '18:15',
    duration_minutes: 75,
    title: 'Cryptography Problem Set Practice',
    task_type: 'study',
    priority: 2,
    flexibility: true,
    splittable: true,
    preferred_period: 'evening',
    deadline: localWallToIso(addDaysYmd(cryptoPrepDay, 3), '17:00', tzCtx),
  })

  const cryptoSubmitDay = pickDateOnOrAfter(cryptoPrepDay, 3, [1, 2, 3, 4, 5], 12, usedEveningDays)
  usedEveningDays.add(cryptoSubmitDay)
  addItem(
    'crypto_submit',
    {
      date: cryptoSubmitDay,
      startHhMm: '16:15',
      duration_minutes: 40,
      title: 'Applied Cryptography Problem Set Submission',
      task_type: 'study',
      priority: 1,
      flexibility: true,
      movability: 'negotiable',
      splittable: false,
      preferred_period: 'afternoon',
      deadline: localWallToIso(cryptoSubmitDay, '22:00', tzCtx),
    },
    ['crypto_prep']
  )

  const dbSubmitDay = pickDateOnOrAfter(todayStr, 46, [1, 2, 3, 4, 5], 58, usedEveningDays)
  usedEveningDays.add(dbSubmitDay)
  addItem('db_submit', {
    date: dbSubmitDay,
    startHhMm: '16:10',
    duration_minutes: 50,
    title: 'Database Query Tuning Report Submission',
    task_type: 'study',
    priority: 1,
    flexibility: true,
    movability: 'negotiable',
    splittable: false,
    preferred_period: 'afternoon',
    deadline: localWallToIso(dbSubmitDay, '21:30', tzCtx),
  })

  const auditSubmitDay = pickDateOnOrAfter(todayStr, 72, [1, 2, 3, 4, 5], 84, usedEveningDays)
  usedEveningDays.add(auditSubmitDay)
  addItem('audit_submit', {
    date: auditSubmitDay,
    startHhMm: '16:10',
    duration_minutes: 45,
    title: 'Network Security Audit Final Report Submission',
    task_type: 'study',
    priority: 1,
    flexibility: true,
    movability: 'negotiable',
    splittable: false,
    preferred_period: 'afternoon',
    deadline: localWallToIso(auditSubmitDay, '22:00', tzCtx),
  })

  // ── 2. Internal Examinations & Prep Sessions ────────────────────────────────
  const exam1Day = pickDateOnOrAfter(todayStr, 25, [1, 2, 3, 4, 5], 34, usedFullCollegeDays)
  skipCollege(exam1Day, 'Internal Examination I')

  const exam1PrepDay = pickDateOnOrAfter(todayStr, 15, [2, 4], 24, usedEveningDays)
  usedEveningDays.add(exam1PrepDay)
  addItem('exam1_prep', {
    date: exam1PrepDay,
    startHhMm: '18:15',
    duration_minutes: 90,
    title: 'Internal Exam I Revision: OS & Computer Networks',
    task_type: 'study',
    priority: 1,
    flexibility: true,
    splittable: true,
    preferred_period: 'evening',
    deadline: localWallToIso(exam1Day, '09:30', tzCtx),
  })
  addItem(
    'exam1',
    {
      date: exam1Day,
      startHhMm: '10:00',
      duration_minutes: 120,
      title: 'Internal Exam I: Operating Systems & Networks',
      task_type: 'exam',
      priority: 1,
      flexibility: false,
      splittable: false,
      venue: 'University Exam Hall',
      completion_note: 'Closed-book internal examination',
    },
    ['exam1_prep']
  )

  const exam2Day = pickDateOnOrAfter(todayStr, 60, [1, 2, 3, 4, 5], 70, usedFullCollegeDays)
  skipCollege(exam2Day, 'Internal Examination II')

  const exam2PrepDay = pickDateOnOrAfter(todayStr, 48, [2, 4], 58, usedEveningDays)
  usedEveningDays.add(exam2PrepDay)
  addItem('exam2_prep', {
    date: exam2PrepDay,
    startHhMm: '18:15',
    duration_minutes: 90,
    title: 'Internal Exam II Prep: Algorithms & Cryptography',
    task_type: 'study',
    priority: 1,
    flexibility: true,
    splittable: true,
    preferred_period: 'evening',
    deadline: localWallToIso(exam2Day, '09:30', tzCtx),
  })
  addItem(
    'exam2',
    {
      date: exam2Day,
      startHhMm: '10:00',
      duration_minutes: 120,
      title: 'Internal Exam II: Algorithms & Security',
      task_type: 'exam',
      priority: 1,
      flexibility: false,
      splittable: false,
      venue: 'University Exam Hall',
    },
    ['exam2_prep']
  )

  // ── 3. Project Reviews & Presentations ──────────────────────────────────────
  const rev1Day = pickDateOnOrAfter(todayStr, 26, [2, 4], 38, usedEveningDays)
  usedEveningDays.add(rev1Day)
  addItem('proj_review_1', {
    date: rev1Day,
    startHhMm: '16:15',
    duration_minutes: 45,
    title: 'Capstone Mid-Term Architecture Review',
    task_type: 'meeting',
    priority: 1,
    flexibility: false,
    splittable: false,
    venue: 'University Campus',
  })

  const finalPresDay = pickDateOnOrAfter(todayStr, 78, [1, 2, 3, 4, 5], 88, usedFullCollegeDays)
  skipCollege(finalPresDay, 'Capstone Final Project Presentation Day')
  addItem('final_presentation', {
    date: finalPresDay,
    startHhMm: '10:30',
    duration_minutes: 90,
    title: 'Final Capstone Project Jury Presentation',
    task_type: 'meeting',
    priority: 1,
    flexibility: false,
    splittable: false,
    venue: 'University Auditorium',
  })

  // ── 4. Hackathons & Workshops ───────────────────────────────────────────────
  const workshopDay = pickDateOnOrAfter(todayStr, 31, [1, 2, 3, 4, 5], 44, usedFullCollegeDays)
  skipCollege(workshopDay, 'Full-Day Cloud Zero-Trust Workshop')
  addItem('cloud_workshop', {
    date: workshopDay,
    startHhMm: '10:00',
    duration_minutes: 300,
    title: 'Cloud & Zero-Trust Security Hands-On Workshop',
    task_type: 'class',
    priority: 2,
    flexibility: false,
    splittable: false,
    venue: 'Innovation Center',
  })

  const hackathonSat = pickDateOnOrAfter(todayStr, 38, [6], 52, usedMiddayWeekendDays)
  usedMiddayWeekendDays.add(hackathonSat)
  seriesDefs.satProgramming.exceptions[hackathonSat] = { type: 'skipped', reason: '24-Hour Campus Hackathon' }
  seriesDefs.satOutdoor.exceptions[hackathonSat] = { type: 'skipped', reason: 'Campus Hackathon' }
  seriesDefs.cybersecurity.exceptions[hackathonSat] = { type: 'skipped', reason: 'Campus Hackathon' }
  seriesDefs.satProject.exceptions[hackathonSat] = { type: 'skipped', reason: 'Campus Hackathon' }
  addItem('hackathon', {
    date: hackathonSat,
    startHhMm: '09:30',
    duration_minutes: 570,
    title: 'Annual FinTech & AI Security Hackathon',
    task_type: 'meeting',
    priority: 1,
    flexibility: false,
    splittable: false,
    venue: 'Tech Park Arena',
  })

  const ctfSat = pickDateOnOrAfter(todayStr, 62, [6], 75, usedMiddayWeekendDays)
  usedMiddayWeekendDays.add(ctfSat)
  addItem('ctf_workshop', {
    date: ctfSat,
    startHhMm: '12:30',
    duration_minutes: 105,
    title: 'Capture-The-Flag Ethical Hacking Workshop',
    task_type: 'study',
    priority: 2,
    flexibility: true,
    splittable: false,
    preferred_period: 'afternoon',
    venue: null,
  })

  // ── 5. Doctor Appointments ──────────────────────────────────────────────────
  const dentalDay = pickDateOnOrAfter(todayStr, 8, [2, 4], 24, usedEveningDays)
  usedEveningDays.add(dentalDay)
  addItem('doctor_dental', {
    date: dentalDay,
    startHhMm: '18:15',
    duration_minutes: 45,
    title: 'Dental Routine Checkup & Cleaning',
    task_type: 'appointment',
    priority: 1,
    flexibility: false,
    splittable: false,
    venue: 'City Dental Clinic',
  })

  const visionDay = pickDateOnOrAfter(todayStr, 54, [2, 4], 75, usedEveningDays)
  usedEveningDays.add(visionDay)
  addItem('doctor_vision', {
    date: visionDay,
    startHhMm: '18:15',
    duration_minutes: 60,
    title: 'Annual Health & Vision Checkup Appointment',
    task_type: 'appointment',
    priority: 1,
    flexibility: false,
    splittable: false,
    venue: 'Metro Health Clinic',
  })

  // ── 6. Birthdays & Social Gatherings ────────────────────────────────────────
  const birthdayDay = pickDateOnOrAfter(todayStr, 9, [2, 4, 6], 28, new Set([...usedEveningDays, ...usedMiddayWeekendDays]))
  usedEveningDays.add(birthdayDay)
  skipEveningMealAndGaming(birthdayDay, "Maya's Birthday Dinner Party")
  addItem('birthday_maya', {
    date: birthdayDay,
    startHhMm: '20:00',
    duration_minutes: 135,
    title: "Maya's Birthday Dinner & Celebration",
    task_type: 'family',
    priority: 1,
    flexibility: false,
    splittable: false,
    venue: 'Downtown Bistro',
  })

  const reunionDay = pickDateOnOrAfter(todayStr, 42, [5], 60, usedEveningDays)
  usedEveningDays.add(reunionDay)
  skipEveningMealAndGaming(reunionDay, 'College Friends Reunion Night')
  addItem('friends_reunion', {
    date: reunionDay,
    startHhMm: '19:30',
    duration_minutes: 150,
    title: 'Friends Social Gathering & Bowling Night',
    task_type: 'family',
    priority: 2,
    flexibility: false,
    splittable: false,
    venue: 'Strike Social Club',
  })

  const familyBrunchSun = pickDateOnOrAfter(todayStr, 22, [0], 38, usedMiddayWeekendDays)
  usedMiddayWeekendDays.add(familyBrunchSun)
  addItem('family_brunch', {
    date: familyBrunchSun,
    startHhMm: '11:45',
    duration_minutes: 105,
    title: 'Family Sunday Brunch & Catch-Up',
    task_type: 'family',
    priority: 2,
    flexibility: false,
    splittable: false,
    venue: null,
  })

  // ── 7. Shopping & Personal Errands ──────────────────────────────────────────
  const errand1Day = pickDateOnOrAfter(todayStr, 3, [2, 4], 25, usedEveningDays)
  usedEveningDays.add(errand1Day)
  addItem('shopping_1', {
    date: errand1Day,
    startHhMm: '19:05',
    duration_minutes: 45,
    title: 'Weekly Grocery & Personal Essentials Shopping',
    task_type: 'personal',
    priority: 3,
    flexibility: true,
    splittable: false,
    preferred_period: 'evening',
    venue: null,
  })

  const errand2Sat = pickDateOnOrAfter(todayStr, 17, [6], 30, usedMiddayWeekendDays)
  usedMiddayWeekendDays.add(errand2Sat)
  addItem('errand_hardware', {
    date: errand2Sat,
    startHhMm: '12:30',
    duration_minutes: 75,
    title: 'Laptop Charger & Desk Accessories Errand',
    task_type: 'personal',
    priority: 3,
    flexibility: true,
    splittable: false,
    preferred_period: 'afternoon',
    venue: null,
  })

  const errand3Sun = pickDateOnOrAfter(todayStr, 65, [0], 78, usedMiddayWeekendDays)
  usedMiddayWeekendDays.add(errand3Sun)
  addItem('errand_restock', {
    date: errand3Sun,
    startHhMm: '12:00',
    duration_minutes: 75,
    title: 'Monthly Bank & Apartment Supplies Errands',
    task_type: 'personal',
    priority: 3,
    flexibility: true,
    splittable: false,
    preferred_period: 'afternoon',
    venue: null,
  })

  // ── 8. Holidays & College Events ────────────────────────────────────────────
  const holidayDay = pickDateOnOrAfter(todayStr, 35, [1, 2, 3, 4, 5], 49, usedFullCollegeDays)
  skipCollege(holidayDay, 'Mid-Semester Public Holiday')
  addItem('college_holiday', {
    date: holidayDay,
    startHhMm: '10:30',
    duration_minutes: 180,
    title: 'Mid-Semester Holiday: Leisure & Hobby Day',
    task_type: 'personal',
    priority: 3,
    flexibility: true,
    splittable: true,
    preferred_period: 'morning',
    venue: null,
  })

  const festDay = pickDateOnOrAfter(todayStr, 63, [1, 2, 3, 4, 5], 76, usedFullCollegeDays)
  skipCollege(festDay, 'Annual College Tech & Cultural Fest')
  addItem('college_fest', {
    date: festDay,
    startHhMm: '10:00',
    duration_minutes: 330,
    title: 'Annual College Tech & Cultural Fest Event',
    task_type: 'meeting',
    priority: 2,
    flexibility: false,
    splittable: false,
    venue: 'University Campus',
  })

  const seriesList = Object.values(seriesDefs)
  const materializedWindowInserts = []
  let rollingOccupied = [...phase1Items, ...phase2Defs.map((d) => d.row)]
  for (const s of seriesList) {
    const mat = buildSeriesMaterializedInserts(s, rollingOccupied, { wake_time: '06:30', sleep_time: '23:00' }, tzCtx, {
      windowDays: 14,
      userId,
      startDateStr: todayStr,
    })
    materializedWindowInserts.push(...mat.inserts)
    rollingOccupied = [...rollingOccupied, ...mat.inserts]
  }

  // Validate FULL 90-day projected plan before returning!
  const allStaticRows = [...phase1Items, ...phase2Defs.map((d) => d.row)]
  const allProjected90 = projectSeriesIntoHorizon({
    existingItems: allStaticRows,
    seriesList,
    targetDates: [],
    startDateStr: todayStr,
    horizonDays: DEMO_HORIZON_DAYS,
    userPrefs: { wake_time: '06:30', sleep_time: '23:00' },
    tzCtx,
  })
  const fullHorizonItems = [...allStaticRows, ...allProjected90]
  const fixedFull = fullHorizonItems.filter((it) => isFixedCommitmentJS(it))
  const flexFull = fullHorizonItems.filter((it) => !isFixedCommitmentJS(it))
  const windows90 = buildWorkingWindowsJS({
    startDateStr: todayStr,
    horizonDays: DEMO_HORIZON_DAYS,
    wakeTime: '06:30',
    sleepTime: '23:00',
    unavailableWindows: [],
    tzCtx,
    minStartMs: 0,
  })
  const validation = validatePlanJS(flexFull, fixedFull, windows90, { checkFixedInternal: true })
  if (!validation.valid) {
    throw new Error(`Demo schedule validation failed: ${(validation.errors || []).join('; ')}`)
  }

  return {
    todayStr,
    horizonEndStr,
    seriesList,
    phase1Items,
    phase2Defs,
    materializedWindowInserts,
    validation,
    stats: {
      seriesCount: seriesList.length,
      occasionalCount: allStaticRows.length,
      materializedInitialCount: materializedWindowInserts.length,
      projected90Count: fullHorizonItems.length,
    },
  }
}

/**
 * Atomically seeds (or resets) the demo workspace inside Supabase via Chrona's
 * atomic PostgreSQL RPC without AI calls and without touching any other user.
 */
export async function resetDemoWorkspaceJS(supabase, userId, tzCtx, { clearExisting = true } = {}) {
  const meta = await getUserMeta(supabase, userId)
  if (!isDemoWorkspaceUser(meta)) {
    const err = new Error('Reset demo is restricted exclusively to the designated Chrona demo workspace.')
    err.statusCode = 403
    throw err
  }

  const effectiveTz = {
    ...tzCtx,
    timeZone: tzCtx?.timeZone || meta.timezone || 'Asia/Kolkata',
  }

  const out = await withUserLockJS(supabase, userId, null, async () => {
    let deleteIds = []
    let deleteSeriesOps = []

    if (clearExisting) {
      const [existingItems, existingSeries] = await Promise.all([
        fetchRawActiveScheduleItems(supabase, userId),
        fetchRecurrenceSeriesJS(supabase, userId, { includeCancelled: true }),
      ])
      deleteIds = existingItems.map((it) => it.id).filter(Boolean)
      deleteSeriesOps = existingSeries.map((s) => makeSeriesDeleteOp(s.id))
    }

    const plan = buildDemoWorkspacePlan(effectiveTz, userId)
    const seriesOps = [...deleteSeriesOps, ...plan.seriesList.map((s) => makeSeriesUpsertOp(s))]
    const batch1Inserts = [...plan.materializedWindowInserts, ...plan.phase1Items]

    const keyByMatch = new Map()
    const mut1 = await applyScheduleMutationsAtomicJS(supabase, userId, {
      inserts: batch1Inserts,
      deletes: deleteIds,
      seriesOps,
      lockKey: `user:${userId}`,
    })

    // Resolve real inserted PostgreSQL UUIDs for phase-1 prerequisite tasks so phase-2 depends_on links use true DB IDs
    for (const insertedRow of mut1.inserted || []) {
      const matched = plan.phase1Items.find(
        (p) => p.title === insertedRow.title && p.start_time === insertedRow.start_time
      )
      if (matched?._demo_key) {
        keyByMatch.set(matched._demo_key, insertedRow.id)
      }
    }

    const phase2Inserts = plan.phase2Defs.map(({ row, dependsOnKeys }) => ({
      ...row,
      depends_on: dependsOnKeys.map((k) => keyByMatch.get(k) || k),
    }))

    let mut2 = { inserted: [] }
    if (phase2Inserts.length > 0) {
      mut2 = await applyScheduleMutationsAtomicJS(supabase, userId, {
        inserts: phase2Inserts,
        lockKey: `user:${userId}`,
      })
    }

    return {
      success: true,
      reset: clearExisting,
      today: plan.todayStr,
      horizon_end: plan.horizonEndStr,
      series_count: plan.seriesList.length,
      inserted_count: (mut1.inserted?.length || 0) + (mut2.inserted?.length || 0),
      projected_90_day_count: plan.stats.projected90Count,
      validation: plan.validation,
      transaction: mut1.transaction || 'postgres_rpc_atomic',
    }
  })

  return out
}

/**
 * Ensures the designated demo account (`demo@chrona.app`) exists, seeds its 90-day schedule if empty
 * (preserving ongoing edits during demos unless explicitly reset), and returns an authenticated session.
 */
export async function ensureDemoAccountJS(supabase, tzCtx) {
  const demoPassword = getDemoAccountPassword()
  const { data: listData, error: listErr } = await supabase.auth.admin.listUsers({ perPage: 500 })
  if (listErr) throw new Error(listErr.message || 'Could not query demo account')

  let demoUser = (listData?.users || []).find((u) => String(u.email || '').toLowerCase() === DEMO_EMAIL)
  const demoMetaPatch = {
    full_name: DEMO_DISPLAY_NAME,
    is_demo_workspace: true,
    is_guest: false,
    oauth_provider: 'demo',
    timezone: tzCtx?.timeZone || 'Asia/Kolkata',
    wake_time: '06:30',
    sleep_time: '23:00',
    notification_channel: 'whatsapp',
  }

  if (!demoUser) {
    const { data: created, error: createErr } = await supabase.auth.admin.createUser({
      email: demoEmailSafe(),
      password: demoPassword,
      email_confirm: true,
      user_metadata: {
        ...demoMetaPatch,
        ics_feed_token: crypto.randomBytes(16).toString('base64url'),
      },
    })
    if (createErr || !created?.user) {
      throw new Error(createErr?.message || 'Could not create Chrona demo account')
    }
    demoUser = created.user
  } else {
    const existingMeta = demoUser.user_metadata || {}
    await supabase.auth.admin.updateUserById(demoUser.id, {
      password: demoPassword,
      email_confirm: true,
      user_metadata: {
        ...existingMeta,
        ...demoMetaPatch,
        ics_feed_token: existingMeta.ics_feed_token || crypto.randomBytes(16).toString('base64url'),
      },
    })
  }

  const pubClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: sess, error: loginErr } = await pubClient.auth.signInWithPassword({
    email: DEMO_EMAIL,
    password: demoPassword,
  })
  if (loginErr || !sess?.session) {
    throw new Error(loginErr?.message || 'Demo workspace sign-in failed')
  }

  const [existingSeries, existingItems] = await Promise.all([
    fetchRecurrenceSeriesJS(supabase, demoUser.id),
    fetchRawActiveScheduleItems(supabase, demoUser.id),
  ])

  let seeded = null
  if (existingSeries.length === 0 && existingItems.length === 0) {
    seeded = await resetDemoWorkspaceJS(supabase, demoUser.id, tzCtx, { clearExisting: false })
  }

  const meta = await getUserMeta(supabase, demoUser.id)
  return {
    access_token: sess.session.access_token,
    refresh_token: sess.session.refresh_token,
    token_type: 'bearer',
    user: { id: demoUser.id, email: DEMO_EMAIL, ...meta },
    seeded: Boolean(seeded),
    seed_summary: seeded,
  }
}

function demoEmailSafe() {
  return DEMO_EMAIL
}
