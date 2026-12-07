/**
 * Chrona API Client — v3
 * Supports authenticated multi-user JWT isolation, Voice-first commands,
 * Cronos Adaptive Day Repair, Calendar/Free-App Integrations, and Phone Notifications.
 */

export const TEST_USER_ID = '00000000-0000-0000-0000-000000000001'
const AUTH_TOKEN_KEY = 'chrona_auth_token_v1'
const AUTH_REFRESH_KEY = 'chrona_auth_refresh_v1'
const AUTH_USER_KEY = 'chrona_auth_user_v1'

export function getAuthToken() {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY) || ''
  } catch {
    return ''
  }
}

export function getAuthUser() {
  try {
    const raw = localStorage.getItem(AUTH_USER_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function getCurrentUserId() {
  const u = getAuthUser()
  return u?.id || TEST_USER_ID
}

export function setAuthSession(data) {
  try {
    if (data?.access_token) localStorage.setItem(AUTH_TOKEN_KEY, data.access_token)
    if (data?.refresh_token) localStorage.setItem(AUTH_REFRESH_KEY, data.refresh_token)
    if (data?.user) localStorage.setItem(AUTH_USER_KEY, JSON.stringify(data.user))
  } catch {}
}

export function clearAuthSession() {
  try {
    localStorage.removeItem(AUTH_TOKEN_KEY)
    localStorage.removeItem(AUTH_REFRESH_KEY)
    localStorage.removeItem(AUTH_USER_KEY)
  } catch {}
}

export function getClientTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata'
  } catch {
    return 'Asia/Kolkata'
  }
}

export function getClientTimezoneOffset() {
  try {
    return String(-new Date().getTimezoneOffset())
  } catch {
    return '330'
  }
}

const rawApiUrl = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '')
const normalizedApiUrl = rawApiUrl === '/api' ? '' : rawApiUrl.replace(/\/api$/, '')
export const API_BASE = rawApiUrl
  ? normalizedApiUrl
  : (import.meta.env.PROD ? '' : 'http://localhost:8000')

const TIMEOUT = 45000

function buildAuthHeaders(extra = {}) {
  const token = getAuthToken()
  const headers = {
    'X-User-ID': getCurrentUserId(),
    'X-Timezone': getClientTimezone(),
    'X-Timezone-Offset': getClientTimezoneOffset(),
    ...extra,
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

async function request(endpoint, options = {}) {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT)

  try {
    const response = await fetch(`${API_BASE}${endpoint}`, {
      headers: buildAuthHeaders({
        'Content-Type': 'application/json',
        ...options.headers,
      }),
      signal: controller.signal,
      ...options,
    })

    clearTimeout(timeoutId)

    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('text/html')) {
      throw new Error(`API endpoint ${endpoint} returned HTML (server route unavailable)`)
    }

    if (response.status === 401 && getAuthToken()) {
      clearAuthSession()
    }

    if (!response.ok) {
      const err = await response.json().catch(() => ({ detail: `HTTP ${response.status}` }))
      throw new Error(err.detail || err.error || `HTTP ${response.status}`)
    }

    return response.json()
  } catch (err) {
    clearTimeout(timeoutId)
    if (err.name === 'AbortError') throw new Error('Request timed out — server is busy')
    throw err
  }
}

async function uploadRequest(endpoint, formData) {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT)

  try {
    const response = await fetch(`${API_BASE}${endpoint}`, {
      method: 'POST',
      headers: buildAuthHeaders(),
      body: formData,
      signal: controller.signal,
    })
    clearTimeout(timeoutId)
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('text/html')) {
      throw new Error(`API endpoint ${endpoint} returned HTML (HTTP ${response.status})`)
    }
    if (!response.ok) {
      const err = await response.json().catch(() => ({ detail: `HTTP ${response.status}` }))
      throw new Error(err.detail || err.error || `HTTP ${response.status}`)
    }
    return response.json()
  } catch (err) {
    clearTimeout(timeoutId)
    if (err.name === 'AbortError') throw new Error('Upload timed out')
    throw err
  }
}

export const api = {
  // ── Health ──────────────────────────────────────────────
  health: () => request('/api/health'),

  // ── Accounts & Auth ─────────────────────────────────────
  signup: async (email, password, fullName = '') => {
    const res = await request('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({
        email,
        password,
        full_name: fullName,
        timezone: getClientTimezone(),
      }),
    })
    setAuthSession(res)
    return res
  },

  login: async (email, password) => {
    const res = await request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    })
    setAuthSession(res)
    return res
  },

  logout: async () => {
    try {
      await request('/api/auth/logout', { method: 'POST' })
    } catch {}
    clearAuthSession()
  },

  me: () => request('/api/auth/me'),

  authStats: () => request('/api/auth/stats'),

  authProviders: () => request('/api/auth/providers'),

  oauthUrl: (provider, redirectTo = window.location.origin) =>
    request(`/api/auth/oauth/url?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(redirectTo)}`),

  oauthExchangeSession: async (accessToken, refreshToken = '') => {
    const res = await request('/api/auth/oauth/session', {
      method: 'POST',
      body: JSON.stringify({
        access_token: accessToken,
        refresh_token: refreshToken,
        timezone: getClientTimezone(),
      }),
    })
    setAuthSession(res)
    return res
  },

  guestLogin: async (displayName = '') => {
    const res = await request('/api/auth/guest', {
      method: 'POST',
      body: JSON.stringify({
        display_name: displayName,
        timezone: getClientTimezone(),
      }),
    })
    setAuthSession(res)
    return res
  },

  demoLogin: async () => {
    const res = await request('/api/auth/demo', {
      method: 'POST',
      body: JSON.stringify({
        timezone: getClientTimezone(),
        timezone_offset: getClientTimezoneOffset(),
      }),
    })
    setAuthSession(res)
    return res
  },

  resetDemo: () => request('/api/demo/reset', {
    method: 'POST',
    body: JSON.stringify({
      timezone: getClientTimezone(),
      timezone_offset: getClientTimezoneOffset(),
    }),
  }),

  updateMe: (data) => request('/api/auth/me', {
    method: 'PATCH',
    body: JSON.stringify(data),
  }),

  // ── Onboarding ──────────────────────────────────────────
  onboarding: (data) => request('/api/onboarding', {
    method: 'POST',
    body: JSON.stringify({ user_id: getCurrentUserId(), ...data }),
  }),

  // ── Chat / Natural Language ──────────────────────────────
  chat: (message, sessionId = null, context = null, history = []) => request('/api/chat', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      message,
      session_id: sessionId,
      timezone: getClientTimezone(),
      timezone_offset: getClientTimezoneOffset(),
      client_time: new Date().toISOString(),
      context,
      history,
    }),
  }),

  chatHistory: (sessionId) => request(`/api/chat/history?session_id=${encodeURIComponent(sessionId)}`),

  clearChatHistory: (sessionId) => request(`/api/chat/history?session_id=${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  }),

  // ── Voice-First Audio ────────────────────────────────────
  voiceTranscribe: (blob, filename = 'voice.webm') => {
    const fd = new FormData()
    fd.append('file', blob, filename)
    return uploadRequest('/api/voice/transcribe', fd)
  },

  voiceCommand: (blob, sessionId = null, filename = 'voice.webm') => {
    const fd = new FormData()
    fd.append('file', blob, filename)
    if (sessionId) fd.append('session_id', sessionId)
    return uploadRequest('/api/voice/command', fd)
  },

  // ── Process Event (file/text extraction) ─────────────────
  processEvent: (textOrFormData) => {
    if (typeof textOrFormData === 'string') {
      return request('/api/process-event', {
        method: 'POST',
        body: JSON.stringify({ text: textOrFormData }),
      })
    }
    return uploadRequest('/api/process-event', textOrFormData)
  },

  // ── Task Decomposition ────────────────────────────────────
  decompose: (title, description, deadline, priority = 3) => request('/api/decompose', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      title,
      description,
      deadline,
      priority,
    }),
  }),

  // ── Schedule ─────────────────────────────────────────────
  scheduleGenerate: (startDate = null, endDate = null, force = false) =>
    request('/api/schedule/generate', {
      method: 'POST',
      body: JSON.stringify({
        user_id: getCurrentUserId(),
        start_date: startDate,
        end_date: endDate,
        force,
      }),
    }),

  scheduleAccept: (version, scheduledItems) => request('/api/schedule/accept', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      version,
      scheduled_items: scheduledItems,
    }),
  }),

  scheduleItems: async (start = null, end = null, status = null) => {
    const params = new URLSearchParams()
    if (start) params.set('start', start)
    if (end) params.set('end', end)
    if (status) params.set('status', status)
    const qs = params.toString()
    try {
      const res = await request(`/api/schedule/items${qs ? '?' + qs : ''}`)
      if (res && res.items) return res
    } catch (e) {
      console.warn('scheduleItems fetch notice:', e.message)
    }
    return { items: [] }
  },

  scheduleFixedCreate: (data) => request('/api/schedule/fixed', {
    method: 'POST',
    body: JSON.stringify({ user_id: getCurrentUserId(), ...data }),
  }),

  overrideBreak: (data) => request('/api/schedule/override-break', {
    method: 'POST',
    body: JSON.stringify({ user_id: getCurrentUserId(), ...data }),
  }),

  explainSchedule: (taskId) => request(`/api/schedule/explain/${taskId}`),

  executeAgent: (taskId, action = null, instructions = null) => request('/api/agents/execute', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      task_id: taskId,
      action,
      instructions,
    }),
  }),

  scheduleFixedDelete: (itemId) => request(`/api/schedule/fixed/${itemId}`, {
    method: 'DELETE',
  }),

  scheduleClear: () => request('/api/schedule/clear', {
    method: 'DELETE',
  }),

  updateScheduleItem: (itemId, data) => request(`/api/schedule/items/${itemId}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  }),

  freeSlots: (start = null, end = null) => {
    const params = new URLSearchParams()
    if (start) params.set('start', start)
    if (end) params.set('end', end)
    const qs = params.toString()
    return request(`/api/schedule/free-slots${qs ? '?' + qs : ''}`)
  },

  // ── Tasks ─────────────────────────────────────────────────
  completeTask: (taskId, actualDurationMinutes = null, note = null) =>
    request('/api/tasks/complete', {
      method: 'POST',
      body: JSON.stringify({
        user_id: getCurrentUserId(),
        task_id: taskId,
        actual_duration_minutes: actualDurationMinutes,
        note,
      }),
    }),

  skipTask: (taskId, note = null) => request('/api/tasks/skip', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      task_id: taskId,
      note,
    }),
  }),

  // ── Auto Reschedule & Cronos Adaptive Repair ─────────────
  autoReschedule: (taskId = null, allUnplaced = false) =>
    request('/api/schedule/auto-reschedule', {
      method: 'POST',
      body: JSON.stringify({
        user_id: getCurrentUserId(),
        task_id: taskId,
        all_unplaced: allUnplaced,
      }),
    }),

  chatUpload: (formData) => uploadRequest('/api/chat/upload', formData),

  repairPropose: (disruptedTaskId, reason = null) => request('/api/repair/propose', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      disrupted_task_id: disruptedTaskId,
      reason,
    }),
  }),

  repairApply: (proposal) => request('/api/repair/apply', {
    method: 'POST',
    body: JSON.stringify({
      user_id: getCurrentUserId(),
      proposal,
    }),
  }),

  cronosRepair: (payload = {}) => request('/api/repair/cronos', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),

  repairLogs: () => request('/api/repair/logs'),

  // ── Real-World Calendar & Free App Integrations ───────────
  integrations: () => request('/api/integrations'),

  googleAuthUrl: () => request('/api/integrations/google/auth-url'),

  googleSync: () => request('/api/integrations/google/sync', { method: 'POST' }),

  icsConnect: (feedUrl, displayName = 'External Calendar (ICS)') =>
    request('/api/integrations/ics/connect', {
      method: 'POST',
      body: JSON.stringify({ feed_url: feedUrl, display_name: displayName }),
    }),

  icsSync: () => request('/api/integrations/ics/sync', { method: 'POST' }),

  icsUpload: (formData) => uploadRequest('/api/integrations/ics/upload', formData),

  todoistConnect: (apiToken) =>
    request('/api/integrations/todoist/connect', {
      method: 'POST',
      body: JSON.stringify({ api_token: apiToken }),
    }),

  todoistSync: () => request('/api/integrations/todoist/sync', { method: 'POST' }),

  webhookConnect: (webhookUrl, displayName = 'Webhook / ntfy.sh') =>
    request('/api/integrations/webhook/connect', {
      method: 'POST',
      body: JSON.stringify({ webhook_url: webhookUrl, display_name: displayName }),
    }),

  deliveryParse: (text, autoSave = true) =>
    request('/api/integrations/delivery/parse', {
      method: 'POST',
      body: JSON.stringify({ text, auto_save: autoSave }),
    }),

  disconnectIntegration: (provider) =>
    request(`/api/integrations/${encodeURIComponent(provider)}`, { method: 'DELETE' }),

  // ── Phone Verification & Notifications ────────────────────
  notificationCapabilities: () => request('/api/notifications/capabilities'),

  phoneStart: (phoneNumber, channel = 'whatsapp') =>
    request('/api/notifications/phone/start', {
      method: 'POST',
      body: JSON.stringify({ phone_number: phoneNumber, channel }),
    }),

  phoneVerify: (code, phoneNumber = null) =>
    request('/api/notifications/phone/verify', {
      method: 'POST',
      body: JSON.stringify({ code, phone_number: phoneNumber }),
    }),

  notifications: (limit = 30) => request(`/api/notifications?limit=${limit}`),

  markNotificationsRead: (notificationId = null) =>
    request(`/api/notifications/read${notificationId ? `?notification_id=${encodeURIComponent(notificationId)}` : ''}`, {
      method: 'POST',
    }),

  testNotification: (payload = {}) =>
    request('/api/notifications/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  checkReminders: () =>
    request('/api/notifications/reminders/check', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // ── Behavior ──────────────────────────────────────────────
  behaviorProfile: () => request('/api/behavior/profile'),

  behaviorUpdate: (taskId, signal, actualStart = null, metadata = null) =>
    request('/api/behavior/update', {
      method: 'POST',
      body: JSON.stringify({
        user_id: getCurrentUserId(),
        task_id: taskId,
        signal,
        actual_start: actualStart,
        metadata,
      }),
    }),

  // ── Context ───────────────────────────────────────────────
  context: async () => {
    try {
      const res = await request('/api/context')
      if (res && (res.today || res.this_week)) return res
    } catch (e) {
      console.warn('context fetch notice:', e.message)
    }
    return {
      today: [],
      this_week: [],
      active_focus: null,
      stats: { total: 0, completed: 0 },
    }
  },

  projects: () => request('/api/projects'),

  events: async () => {
    try {
      const res = await request('/api/events')
      if (res && res.events) return res
    } catch (e) {
      console.warn('events fetch notice:', e.message)
    }
    return { events: [] }
  },

  command: (command) => request('/api/command', {
    method: 'POST',
    body: JSON.stringify({ user_id: getCurrentUserId(), command }),
  }),
}
