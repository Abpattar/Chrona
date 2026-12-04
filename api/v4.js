import fs from 'fs'
import crypto from 'crypto'
import { IncomingForm } from 'formidable'
import {
  setCors,
  resolveUserId,
  getTimezoneContext,
  getSupabase,
  getUserMeta,
  updateUserMeta,
  normalizeE164,
  getNotificationCapabilities,
  deliverExternalNotificationJS,
  notifyUserJS,
  runCronosRepairJS,
  parseIcsContentJS,
  generateIcsFeedJS,
  fetchRawActiveScheduleItems,
  deduplicateScheduleItems,
  enrichScheduleItem,
  buildChatAgentPrompt,
  callGemini,
  executeScheduleOperations,
  saveExtractedTasks,
} from './_lib/chrona.js'

export const config = {
  api: {
    bodyParser: false,
  },
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function parseMultipart(req) {
  return new Promise((resolve, reject) => {
    const form = new IncomingForm({ keepExtensions: true, maxFileSize: 15 * 1024 * 1024 })
    form.parse(req, (err, fields, files) => {
      if (err) reject(err)
      else resolve({ fields, files })
    })
  })
}

function getSlugPath(req) {
  const r = req.query?.route
  if (Array.isArray(r)) return r.join('/').replace(/^\/+|\/+$/g, '')
  if (typeof r === 'string' && r.trim()) return r.trim().replace(/^\/+|\/+$/g, '')
  const s = req.query?.slug
  if (Array.isArray(s)) return s.join('/').replace(/^\/+|\/+$/g, '')
  if (typeof s === 'string' && s.trim()) return s.trim().replace(/^\/+|\/+$/g, '')
  const urlPath = (req.url || '').split('?')[0]
  return urlPath.replace(/^\/api\/(?:v4\/)?/, '').replace(/^\/+|\/+$/g, '')
}

function otpDigest(userId, phone, code) {
  const secret = process.env.CHRONA_JWT_SECRET || process.env.SUPABASE_SERVICE_KEY || 'chrona-otp'
  return crypto.createHmac('sha256', secret).update(`${userId}:${phone}:${code}`).digest('hex')
}

export default async function handler(req, res) {
  setCors(res, 'GET, POST, PATCH, DELETE, OPTIONS')
  if (req.method === 'OPTIONS') return res.status(200).end()

  const route = getSlugPath(req)
  const supabase = getSupabase()
  if (!supabase) {
    return res.status(500).json({ detail: 'Supabase is not configured on the server' })
  }

  try {
    // ── AUTH ROUTES ──────────────────────────────────────────────────────────
    if (route === 'auth/signup' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const email = String(body.email || '').trim().toLowerCase()
      const password = String(body.password || '')
      const fullName = String(body.full_name || '').trim()
      if (!email || !email.includes('@')) return res.status(400).json({ detail: 'Valid email is required' })
      if (password.length < 6) return res.status(400).json({ detail: 'Password must be at least 6 characters' })

      const { data: created, error: createErr } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: {
          full_name: fullName,
          timezone: body.timezone || 'Asia/Kolkata',
          wake_time: '07:30',
          sleep_time: '23:00',
          notification_channel: 'whatsapp',
          ics_feed_token: crypto.randomBytes(16).toString('base64url'),
        },
      })
      if (createErr) {
        const status = /already|exists|registered/i.test(createErr.message) ? 409 : 400
        return res.status(status).json({ detail: createErr.message })
      }

      const { data: sess, error: loginErr } = await supabase.auth.signInWithPassword({ email, password })
      if (loginErr || !sess?.session) {
        return res.status(400).json({ detail: loginErr?.message || 'Created user but login failed' })
      }
      const meta = await getUserMeta(supabase, created.user.id)
      return res.status(200).json({
        access_token: sess.session.access_token,
        refresh_token: sess.session.refresh_token,
        token_type: 'bearer',
        user: { id: created.user.id, email, ...meta },
      })
    }

    if (route === 'auth/login' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const email = String(body.email || '').trim().toLowerCase()
      const password = String(body.password || '')
      const { data, error } = await supabase.auth.signInWithPassword({ email, password })
      if (error || !data?.session) {
        return res.status(401).json({ detail: error?.message || 'Invalid email or password' })
      }
      const meta = await getUserMeta(supabase, data.user.id)
      return res.status(200).json({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        token_type: 'bearer',
        user: { id: data.user.id, email: data.user.email, ...meta },
      })
    }

    if (route === 'auth/logout' && req.method === 'POST') {
      return res.status(200).json({ success: true })
    }

    if (route === 'auth/me') {
      const userId = await resolveUserId(req, res, true)
      if (!userId) return
      if (req.method === 'GET') {
        const meta = await getUserMeta(supabase, userId)
        return res.status(200).json({ user: meta })
      }
      if (req.method === 'PATCH') {
        const body = await readJsonBody(req)
        const allowed = {}
        for (const k of ['full_name', 'timezone', 'wake_time', 'sleep_time', 'whatsapp_opt_in', 'sms_opt_in', 'notification_channel']) {
          if (body[k] !== undefined) allowed[k] = body[k]
        }
        const meta = await updateUserMeta(supabase, userId, allowed)
        return res.status(200).json({ success: true, user: meta })
      }
    }

    // ── PUBLIC ICS SUBSCRIPTION FEED ─────────────────────────────────────────
    if (route === 'calendar/feed.ics' && req.method === 'GET') {
      const token = String(req.query?.token || '').trim()
      if (!token) return res.status(400).json({ detail: 'token required' })
      const { data: usersList } = await supabase.auth.admin.listUsers({ perPage: 200 })
      const matched = (usersList?.users || []).find((u) => (u.user_metadata?.ics_feed_token || Buffer.from(u.id).toString('base64url').slice(0, 24)) === token)
      if (!matched) return res.status(404).json({ detail: 'Invalid feed token' })
      const items = await fetchRawActiveScheduleItems(supabase, matched.id)
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8')
      return res.status(200).send(generateIcsFeedJS(items))
    }

    // All routes below resolve user (strictly verifying Bearer token if present)
    const userId = await resolveUserId(req, res, false)
    if (!userId) return
    const tzCtx = getTimezoneContext(req)

    // ── VOICE COMMAND / TRANSCRIPTION ────────────────────────────────────────
    if ((route === 'voice/transcribe' || route === 'voice/command') && req.method === 'POST') {
      const { fields, files } = await parseMultipart(req)
      const rawFile = files.file
      const file = Array.isArray(rawFile) ? rawFile[0] : rawFile
      if (!file) return res.status(400).json({ detail: 'Audio file required' })
      let transcript = ''
      let provider = 'groq-whisper'
      try {
        const groqKey = (process.env.GROQ_API_KEY || process.env.GROQ_KEY_CHAT || '').trim()
        const buf = fs.readFileSync(file.filepath)
        if (groqKey) {
          const fd = new FormData()
          fd.append('file', new Blob([buf], { type: file.mimetype || 'audio/webm' }), file.originalFilename || 'voice.webm')
          fd.append('model', 'whisper-large-v3-turbo')
          const gr = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${groqKey}` },
            body: fd,
          })
          if (gr.ok) {
            const gd = await gr.json()
            transcript = (gd.text || '').trim()
          }
        }
        if (!transcript) {
          provider = 'gemini-audio'
          transcript = await callGemini({
            parts: [
              { text: 'Transcribe the spoken audio into plain English preserving all dates, times, priorities, and tasks verbatim.' },
              { inlineData: { mimeType: file.mimetype || 'audio/webm', data: buf.toString('base64') } },
            ],
            jsonMode: false,
          })
        }
      } finally {
        try { fs.unlinkSync(file.filepath) } catch {}
      }

      if (route === 'voice/transcribe') {
        return res.status(200).json({ success: true, transcript, provider })
      }

      const rawItems = await fetchRawActiveScheduleItems(supabase, userId)
      const promptItems = deduplicateScheduleItems(rawItems, tzCtx.offsetMinutes)
      const parsed = await callGemini({
        parts: [{ text: buildChatAgentPrompt(tzCtx, promptItems, transcript, []) }],
        jsonMode: true,
      })
      const { saved } = await saveExtractedTasks(supabase, userId, parsed?.tasks || [], tzCtx)
      return res.status(200).json({
        transcript,
        transcription_provider: provider,
        message: parsed?.message || `Scheduled ${saved.length} task(s) from voice command.`,
        tasks_saved: saved,
        tasks_extracted: saved,
        schedule_trigger: saved.length > 0,
      })
    }

    // ── CRONOS ADAPTIVE DAY REPAIR & FIXED COMMITMENTS ───────────────────────
    if (route === 'schedule/fixed' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const { data, error } = await supabase
        .from('schedule_items')
        .insert({
          user_id: userId,
          title: body.title,
          task_type: body.task_type || 'fixed',
          start_time: body.start_time,
          end_time: body.end_time,
          priority: 1,
          flexibility: false,
          status: 'scheduled',
        })
        .select()
        .single()
      if (error) return res.status(500).json({ detail: error.message })
      return res.status(200).json({ success: true, item: enrichScheduleItem(data) })
    }

    if (route === 'repair/cronos' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const meta = await getUserMeta(supabase, userId)
      const allItems = await fetchRawActiveScheduleItems(supabase, userId)

      let disruptionItem = null
      if (body.disruption_title && body.disruption_start) {
        const sIso = new Date(body.disruption_start).toISOString()
        const eIso = body.disruption_end ? new Date(body.disruption_end).toISOString() : new Date(new Date(sIso).getTime() + 3600000).toISOString()
        const payload = {
          user_id: userId,
          title: body.disruption_title,
          task_type: body.task_type || 'meeting',
          start_time: sIso,
          end_time: eIso,
          priority: 1,
          flexibility: false,
          status: 'scheduled',
          completion_note: 'Unexpected commitment preserved by Cronos',
        }
        if (body.auto_apply !== false) {
          const { data: inserted } = await supabase.from('schedule_items').insert(payload).select().single()
          disruptionItem = inserted ? enrichScheduleItem(inserted) : payload
        } else {
          disruptionItem = payload
        }
      }

      const result = await runCronosRepairJS(supabase, userId, allItems, disruptionItem, tzCtx, {
        wakeTime: meta.wake_time || '07:30',
        sleepTime: meta.sleep_time || '23:00',
        autoApply: body.auto_apply !== false,
        notify: body.notify !== false,
      })
      return res.status(200).json({ success: true, ...result })
    }

    if (route === 'repair/logs' && req.method === 'GET') {
      const { data } = await supabase
        .from('repair_proposals')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(20)
      const logs = (data || []).map((r) => ({
        id: r.id,
        disruption_title: 'Schedule Repair',
        explanation: r.agent_reasoning || '',
        changes: r.proposals || [],
        created_at: r.created_at,
      }))
      return res.status(200).json({ logs })
    }

    // ── INTEGRATIONS (GOOGLE / ICS / TODOIST / WEBHOOK / DELIVERY) ───────────
    if (route === 'integrations' && req.method === 'GET') {
      const meta = await getUserMeta(supabase, userId)
      return res.status(200).json({
        integrations: Object.values(meta.integrations || {}),
        google_oauth: {
          oauth_configured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
        },
        ics_export_token: meta.ics_feed_token,
      })
    }

    if (route === 'integrations/google/auth-url' && req.method === 'GET') {
      const cid = (process.env.GOOGLE_CLIENT_ID || '').trim()
      const csec = (process.env.GOOGLE_CLIENT_SECRET || '').trim()
      if (!cid || !csec) {
        return res.status(400).json({ detail: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET not configured (use free Google Secret ICS URL).' })
      }
      const redirectUri = (process.env.GOOGLE_REDIRECT_URI || `https://${req.headers.host}/api/integrations/google/callback`).trim()
      const q = new URLSearchParams({
        client_id: cid,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly',
        access_type: 'offline',
        prompt: 'consent',
        state: userId,
      })
      return res.status(200).json({ auth_url: `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}` })
    }

    if (route === 'integrations/ics/export' && req.method === 'GET') {
      const items = await fetchRawActiveScheduleItems(supabase, userId)
      res.setHeader('Content-Type', 'text/calendar; charset=utf-8')
      res.setHeader('Content-Disposition', 'attachment; filename="chrona-schedule.ics"')
      return res.status(200).send(generateIcsFeedJS(items))
    }

    if ((route === 'integrations/ics/connect' || route === 'integrations/ics/upload' || route === 'integrations/ics/sync') && req.method === 'POST') {
      let icsText = ''
      const meta = await getUserMeta(supabase, userId)
      const integrations = { ...(meta.integrations || {}) }

      if (route === 'integrations/ics/upload') {
        const contentType = req.headers['content-type'] || ''
        if (contentType.includes('multipart/form-data')) {
          const { fields, files } = await parseMultipart(req)
          const f = Array.isArray(files.file) ? files.file[0] : files.file
          if (f) {
            icsText = fs.readFileSync(f.filepath, 'utf8')
            try { fs.unlinkSync(f.filepath) } catch {}
          } else {
            icsText = Array.isArray(fields.ics_text) ? fields.ics_text[0] : (fields.ics_text || '')
          }
        } else {
          const b = await readJsonBody(req)
          icsText = b.ics_text || ''
        }
      } else {
        const b = route === 'integrations/ics/connect' ? await readJsonBody(req) : {}
        const feedUrl = (b.feed_url || integrations?.ics_feed?.config?.feed_url || '').replace(/^webcal:\/\//i, 'https://')
        if (!feedUrl) return res.status(400).json({ detail: 'ICS feed URL required' })
        const r = await fetch(feedUrl)
        if (!r.ok) return res.status(400).json({ detail: `Could not fetch ICS feed (${r.status})` })
        icsText = await r.text()
        integrations.ics_feed = {
          provider: 'ics_feed',
          display_name: b.display_name || 'Calendar ICS Feed',
          status: 'connected',
          config: { feed_url: feedUrl },
          last_synced_at: new Date().toISOString(),
        }
      }

      const rawEvents = parseIcsContentJS(icsText)
      const existing = await fetchRawActiveScheduleItems(supabase, userId)
      let imported = 0, skipped = 0
      for (const ev of rawEvents) {
        const dup = existing.some(
          (it) =>
            (it.title || '').toLowerCase() === ev.title.toLowerCase() &&
            it.start_time &&
            Math.abs(new Date(it.start_time) - new Date(ev.start_time)) <= 1800000
        )
        if (dup) { skipped++; continue }
        const { data: ins } = await supabase
          .from('schedule_items')
          .insert({
            user_id: userId,
            title: ev.title,
            task_type: 'meeting',
            start_time: ev.start_time,
            end_time: ev.end_time,
            priority: 1,
            flexibility: false,
            status: 'scheduled',
            completion_note: `Synced from ICS (${ev.external_event_id})`,
          })
          .select()
          .single()
        if (ins) {
          existing.push(enrichScheduleItem(ins))
          imported++
        }
      }
      await updateUserMeta(supabase, userId, { integrations })
      return res.status(200).json({ success: true, events_parsed: rawEvents.length, imported, updated: 0, skipped_duplicates: skipped })
    }

    if (route === 'integrations/webhook/connect' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const url = String(body.webhook_url || '').trim()
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        return res.status(400).json({ detail: 'Valid http(s):// webhook URL required' })
      }
      const meta = await getUserMeta(supabase, userId)
      const integrations = { ...(meta.integrations || {}) }
      integrations.webhook = {
        provider: 'webhook',
        display_name: body.display_name || 'Webhook / ntfy.sh',
        status: 'connected',
        config: { webhook_url: url },
        last_synced_at: new Date().toISOString(),
      }
      await updateUserMeta(supabase, userId, { integrations })
      return res.status(200).json({ success: true, integration: integrations.webhook })
    }

    if (route === 'integrations/todoist/connect' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const tok = String(body.api_token || '').trim()
      if (!tok) return res.status(400).json({ detail: 'Todoist API token required' })
      const r = await fetch('https://api.todoist.com/rest/v2/tasks', { headers: { Authorization: `Bearer ${tok}` } })
      if (!r.ok) return res.status(400).json({ detail: `Todoist API error (${r.status})` })
      const tasks = await r.json()
      const { saved } = await saveExtractedTasks(
        supabase,
        userId,
        (tasks || []).slice(0, 20).map((t) => ({
          title: t.content,
          task_type: 'task',
          duration_minutes: 60,
          priority: Math.max(1, Math.min(4, 5 - Number(t.priority || 1))),
        })),
        tzCtx
      )
      const meta = await getUserMeta(supabase, userId)
      const integrations = { ...(meta.integrations || {}), todoist: { provider: 'todoist', display_name: 'Todoist', status: 'connected', last_synced_at: new Date().toISOString() } }
      await updateUserMeta(supabase, userId, { integrations })
      return res.status(200).json({ success: true, imported: saved.length, skipped_duplicates: 0 })
    }

    if (route === 'integrations/delivery/parse' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const text = String(body.text || '').trim()
      if (!text) return res.status(400).json({ detail: 'Delivery text required' })
      const isAmazon = /amazon|package|parcel|flipkart|tracking/i.test(text)
      const title = isAmazon ? 'Receive Amazon Package' : 'Food / Grocery Delivery'
      const parsed = await saveExtractedTasks(
        supabase,
        userId,
        [{ title, task_type: isAmazon ? 'errand' : 'task', duration_minutes: 30, priority: 2, movability: isAmazon ? 'immovable' : 'fluid' }],
        tzCtx
      )
      return res.status(200).json({ success: true, parsed_task: parsed.saved[0], saved_item: parsed.saved[0] })
    }

    // ── PHONE VERIFICATION & NOTIFICATIONS ───────────────────────────────────
    if (route === 'notifications/capabilities' && req.method === 'GET') {
      const meta = await getUserMeta(supabase, userId)
      return res.status(200).json({
        capabilities: getNotificationCapabilities(),
        phone_number: meta.phone_number,
        phone_verified: Boolean(meta.phone_verified),
        notification_channel: meta.notification_channel || 'whatsapp',
        whatsapp_opt_in: Boolean(meta.whatsapp_opt_in ?? true),
        sms_opt_in: Boolean(meta.sms_opt_in ?? true),
      })
    }

    if (route === 'notifications/phone/start' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const phone = normalizeE164(body.phone_number)
      const channel = (body.channel || 'whatsapp').toLowerCase()
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0')
      const expiresAt = new Date(Date.now() + 10 * 60000).toISOString()
      const delivery = await deliverExternalNotificationJS(phone, `Your Chrona verification code is ${code}. Expires in 10 minutes.`, channel)

      await updateUserMeta(supabase, userId, {
        phone_number: phone,
        phone_verified: false,
        notification_channel: channel,
        pending_otp: { phone, channel, hash: otpDigest(userId, phone, code), expires_at: expiresAt },
      })
      return res.status(200).json({
        phone_e164: phone,
        channel,
        otp_sent: delivery.delivered,
        status: delivery.status,
        error: delivery.error,
        capabilities: getNotificationCapabilities(),
      })
    }

    if (route === 'notifications/phone/verify' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const code = String(body.code || '').trim()
      const meta = await getUserMeta(supabase, userId)
      const pending = meta.pending_otp
      if (!pending || new Date() > new Date(pending.expires_at)) {
        return res.status(400).json({ detail: 'No valid pending verification code. Request a new one.' })
      }
      if (otpDigest(userId, pending.phone, code) !== pending.hash) {
        return res.status(400).json({ detail: 'Invalid verification code' })
      }
      await updateUserMeta(supabase, userId, {
        phone_number: pending.phone,
        phone_verified: true,
        notification_channel: pending.channel || 'whatsapp',
        pending_otp: null,
      })
      return res.status(200).json({ success: true, verified: true, phone_e164: pending.phone })
    }

    if (route === 'notifications' && req.method === 'GET') {
      const meta = await getUserMeta(supabase, userId)
      const items = meta.notification_logs || []
      const unread = items.filter((n) => !n.read_at && n.channel === 'in_app').length
      return res.status(200).json({ notifications: items, unread_count: unread })
    }

    if (route === 'notifications/read' && req.method === 'POST') {
      const meta = await getUserMeta(supabase, userId)
      const now = new Date().toISOString()
      const next = (meta.notification_logs || []).map((n) => ({ ...n, read_at: n.read_at || now }))
      await updateUserMeta(supabase, userId, { notification_logs: next })
      return res.status(200).json({ success: true })
    }

    if (route === 'notifications/test' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const resNotif = await notifyUserJS(supabase, userId, {
        title: body.title || 'Chrona Test Alert',
        body: body.body || 'Your Chrona alerts are connected.',
        eventType: 'test',
        preferredChannel: body.channel,
      })
      return res.status(200).json(resNotif)
    }

    // ── TASK ACTIONS & ITEM UPDATES ──────────────────────────────────────────
    if ((route === 'tasks/complete' || route === 'tasks/skip') && req.method === 'POST') {
      const body = await readJsonBody(req)
      const taskId = body.task_id
      if (!taskId) return res.status(400).json({ error: 'task_id is required' })
      const isComplete = route === 'tasks/complete'
      await supabase
        .from('schedule_items')
        .update({
          status: isComplete ? 'completed' : 'skipped',
          ...(isComplete ? { actual_end: new Date().toISOString() } : {}),
          completion_note: body.note || (isComplete ? null : 'Deferred by user'),
        })
        .eq('id', taskId)
        .eq('user_id', userId)
      return res.status(200).json({ success: true, task_id: taskId, status: isComplete ? 'completed' : 'skipped' })
    }

    if (route.startsWith('schedule/items/') && ['PATCH', 'DELETE'].includes(req.method)) {
      const itemId = decodeURIComponent(route.slice('schedule/items/'.length))
      if (!itemId) return res.status(400).json({ error: 'Item id is required' })
      if (req.method === 'DELETE') {
        await supabase.from('schedule_items').delete().eq('id', itemId).eq('user_id', userId)
        return res.status(200).json({ success: true, id: itemId })
      }
      const body = await readJsonBody(req)
      const allowed = {}
      for (const key of ['title', 'status', 'start_time', 'end_time', 'priority', 'flexibility', 'completion_note']) {
        if (body[key] !== undefined) allowed[key] = body[key]
      }
      const { data, error } = await supabase
        .from('schedule_items')
        .update(allowed)
        .eq('id', itemId)
        .eq('user_id', userId)
        .select()
        .single()
      if (error) return res.status(500).json({ error: error.message })
      return res.status(200).json({ success: true, item: data })
    }

    return res.status(404).json({ detail: `Route not found: ${route}` })
  } catch (err) {
    console.error('api/v4 error:', err)
    return res.status(500).json({ detail: err.message || 'Internal server error' })
  }
}
