import fs from 'fs'
import crypto from 'crypto'
import { createClient } from '@supabase/supabase-js'
import { IncomingForm } from 'formidable'
import {
  setCors,
  resolveUserId,
  getTimezoneContext,
  getSupabase,
  getUserMeta,
  updateUserMeta,
  deriveNameFromEmail,
  extractOAuthProfile,
  computeUserStatsJS,
  normalizeE164,
  getNotificationCapabilities,
  deliverExternalNotificationJS,
  notifyUserJS,
  checkTaskRemindersJS,
  runCronosRepairJS,
  runCronosAdaptiveRepairJS,
  hasAnyOverlapJS,
  processScheduleChatTurnJS,
  withUserLockJS,
  applyScheduleMutationsAtomicJS,
  toDbScheduleRow,
  toDbSchedulePatch,
  isFixedCommitmentJS,
  parseIcsContentJS,
  generateIcsFeedJS,
  fetchRawActiveScheduleItems,
  deduplicateScheduleItems,
  enrichScheduleItem,
  buildChatAgentPrompt,
  callGemini,
  executeScheduleOperations,
  saveExtractedTasks,
  fetchRecurrenceSeriesJS,
  detectLongTermRecurrenceConflicts,
  buildScopedSeriesPlan,
  parseRecurrenceRuleFromNL,
  buildSeriesMaterializedInserts,
  expandSeriesOccurrences,
  newSeriesId,
  projectSeriesIntoHorizon,
  ensureRollingWindowMaterializedJS,
  makeSeriesUpsertOp,
  makeSeriesExceptionOp,
  isoToLocalYmd,
} from './_lib/chrona.js'
import {
  ensureDemoAccountJS,
  resetDemoWorkspaceJS,
} from './_lib/demo.js'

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
  try {
    const u = new URL(req.url || '/', 'http://localhost')
    const qr = u.searchParams.get('route') || u.searchParams.get('slug')
    if (qr && qr.trim()) return qr.trim().replace(/^\/+|\/+$/g, '')
  } catch {}
  const urlPath = (req.url || '').split('?')[0]
  return urlPath.replace(/^\/api\/(?:v4\/)?/, '').replace(/^\/+|\/+$/g, '')
}

function otpDigest(userId, phone, code) {
  const secret = process.env.CHRONA_JWT_SECRET || process.env.SUPABASE_SERVICE_KEY || 'chrona-otp'
  return crypto.createHmac('sha256', secret).update(`${userId}:${phone}:${code}`).digest('hex')
}

function resolveVirtualRecurringItem(rawAllItems = [], seriesList = [], itemId, tzCtx) {
  const real = rawAllItems.find((it) => it.id === itemId)
  if (real) return { item: real, isVirtual: false }
  const m = /^rec:([^:]+):(\d{4}-\d{2}-\d{2})$/.exec(String(itemId || ''))
  if (!m) return { item: null, isVirtual: false }
  const [, seriesId, ymd] = m
  const series = (seriesList || []).find((s) => s.id === seriesId)
  if (!series) return { item: null, isVirtual: false }
  const occs = expandSeriesOccurrences(series, ymd, ymd, tzCtx)
  const hit = occs.find((o) => o.id === itemId && !o.skipped_by_vacation && !o.skipped_by_exception)
  return { item: hit || null, isVirtual: Boolean(hit) }
}

function collectCronosCommitMutations({ changes = [], extraInserts = [], projected = [], baseUpdatesMap = new Map(), baseSeriesOps = [], userId }) {
  const updatesMap = new Map(baseUpdatesMap)
  const inserts = (extraInserts || []).map((ins) => toDbScheduleRow(ins, userId))
  const seriesOps = [...baseSeriesOps]

  for (const c of changes || []) {
    if (!c?.task_id) continue
    const tid = String(c.task_id)
    const patch = toDbSchedulePatch({
      ...(updatesMap.get(tid) || {}),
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
      const basePatch = updatesMap.get(tid) || {}
      updatesMap.delete(tid)
      const virt = projected.find((p) => p.id === tid) || {}
      inserts.push(
        toDbScheduleRow(
          {
            ...virt,
            ...basePatch,
            ...patch,
            title: c.title || basePatch.title || virt.title,
            task_type: virt.task_type || 'task',
            priority: c.priority || basePatch.priority || virt.priority || 3,
            flexibility: virt.flexibility !== false,
            is_exception: true,
          },
          userId
        )
      )
    } else {
      updatesMap.set(tid, patch)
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
  for (const [tid, patch] of [...updatesMap.entries()]) {
    if (String(tid).startsWith('rec:')) {
      updatesMap.delete(tid)
      const virt = projected.find((p) => p.id === tid) || {}
      inserts.push(toDbScheduleRow({ ...virt, ...patch, is_exception: true }, userId))
    }
  }
  return {
    inserts,
    updates: [...updatesMap.entries()].map(([id, patch]) => ({ id, patch })),
    seriesOps,
  }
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
      const fullName = String(body.full_name || '').trim() || deriveNameFromEmail(email)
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

    if (route === 'auth/providers' && req.method === 'GET') {
      const sbUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '')
      const sbAnon = String(process.env.SUPABASE_ANON_KEY || '').trim()
      let ext = {}
      if (sbUrl && sbAnon) {
        try {
          const r = await fetch(`${sbUrl}/auth/v1/settings`, { headers: { apikey: sbAnon } })
          if (r.ok) ext = ((await r.json()) || {}).external || {}
        } catch {}
      }
      const hasDirectGoogle = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)
      const hasDirectGithub = Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET)
      const hasDirectFb = Boolean(process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET)
      return res.status(200).json({
        providers: [
          { id: 'google', label: 'Google', enabled: Boolean(ext.google || hasDirectGoogle), mode: hasDirectGoogle ? 'direct_oauth' : (ext.google ? 'supabase' : 'unconfigured') },
          { id: 'github', label: 'GitHub', enabled: Boolean(ext.github || hasDirectGithub), mode: hasDirectGithub ? 'direct_oauth' : (ext.github ? 'supabase' : 'unconfigured') },
          { id: 'facebook', label: 'Facebook', enabled: Boolean(ext.facebook || hasDirectFb), mode: hasDirectFb ? 'direct_oauth' : (ext.facebook ? 'supabase' : 'unconfigured') },
          { id: 'discord', label: 'Discord', enabled: Boolean(ext.discord), mode: ext.discord ? 'supabase' : 'unconfigured' },
        ],
        guest_enabled: true,
        email_password_enabled: true,
        supabase_callback_url: sbUrl ? `${sbUrl}/auth/v1/callback` : '',
      })
    }

    if (route === 'auth/oauth/url' && req.method === 'GET') {
      const prov = String(req.query?.provider || '').trim().toLowerCase()
      const redirectTo = String(req.query?.redirect_to || `https://${req.headers.host || 'localhost'}`).trim()
      if (!['google', 'github', 'facebook', 'discord', 'apple'].includes(prov)) {
        return res.status(400).json({ detail: `Unsupported OAuth provider: ${prov}` })
      }
      const sbUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '')
      const sbAnon = String(process.env.SUPABASE_ANON_KEY || '').trim()
      let ext = {}
      if (sbUrl && sbAnon) {
        try {
          const r = await fetch(`${sbUrl}/auth/v1/settings`, { headers: { apikey: sbAnon } })
          if (r.ok) ext = ((await r.json()) || {}).external || {}
        } catch {}
      }
      if (ext[prov] && sbUrl) {
        const scopesMap = {
          google: 'email profile',
          github: 'read:user user:email',
          facebook: 'email public_profile',
          discord: 'identify email',
        }
        const q = new URLSearchParams({
          provider: prov,
          redirect_to: redirectTo,
          ...(scopesMap[prov] ? { scopes: scopesMap[prov] } : {}),
        })
        return res.status(200).json({ enabled: true, mode: 'supabase', url: `${sbUrl}/auth/v1/authorize?${q.toString()}` })
      }

      const hostBase = `https://${req.headers.host}`
      const secret = process.env.CHRONA_JWT_SECRET || process.env.SUPABASE_SERVICE_KEY || 'chrona-oauth'
      const statePayload = Buffer.from(JSON.stringify({ provider: prov, origin: redirectTo, exp: Date.now() + 600000 })).toString('base64url')
      const sig = crypto.createHmac('sha256', secret).update(statePayload).digest('base64url')
      const state = `${statePayload}.${sig}`
      const callbackUri = `${hostBase}/api/auth/oauth/callback?provider=${prov}`

      if (prov === 'google' && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
        const q = new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID,
          redirect_uri: callbackUri,
          response_type: 'code',
          scope: 'openid email profile',
          access_type: 'offline',
          prompt: 'select_account',
          state,
        })
        return res.status(200).json({ enabled: true, mode: 'direct_oauth', url: `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}` })
      }
      if (prov === 'github' && process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
        const q = new URLSearchParams({
          client_id: process.env.GITHUB_CLIENT_ID,
          redirect_uri: callbackUri,
          scope: 'read:user user:email',
          state,
        })
        return res.status(200).json({ enabled: true, mode: 'direct_oauth', url: `https://github.com/login/oauth/authorize?${q.toString()}` })
      }
      if (prov === 'facebook' && process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET) {
        const q = new URLSearchParams({
          client_id: process.env.FACEBOOK_APP_ID,
          redirect_uri: callbackUri,
          scope: 'email,public_profile',
          state,
        })
        return res.status(200).json({ enabled: true, mode: 'direct_oauth', url: `https://www.facebook.com/v19.0/dialog/oauth?${q.toString()}` })
      }

      const cb = sbUrl ? `${sbUrl}/auth/v1/callback` : callbackUri
      return res.status(400).json({
        enabled: false,
        supabase_callback_url: cb,
        detail: `${prov.charAt(0).toUpperCase() + prov.slice(1)} login needs to be toggled on in Supabase Auth → Providers (Callback URL: ${cb}) or configured via OAuth env keys. Use 1-Click Instant Guest or Email signup right below!`,
      })
    }

    if (route === 'auth/oauth/callback' && req.method === 'GET') {
      const code = String(req.query?.code || '')
      const state = String(req.query?.state || '')
      const [payloadB64, sig] = state.split('.')
      const secret = process.env.CHRONA_JWT_SECRET || process.env.SUPABASE_SERVICE_KEY || 'chrona-oauth'
      const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64 || '').digest('base64url')
      if (!payloadB64 || sig !== expectedSig) {
        return res.status(400).json({ detail: 'Invalid OAuth state signature' })
      }
      const parsedState = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'))
      if (Date.now() > (parsedState.exp || 0)) {
        return res.status(400).json({ detail: 'OAuth state expired' })
      }
      const prov = String(req.query?.provider || parsedState.provider || '').toLowerCase()
      const origin = parsedState.origin || `https://${req.headers.host}`
      const callbackUri = `https://${req.headers.host}/api/auth/oauth/callback?provider=${prov}`

      let email = ''
      let fullName = ''
      let avatarUrl = ''

      if (prov === 'google') {
        const tr = await (await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: process.env.GOOGLE_CLIENT_ID || '',
            client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
            redirect_uri: callbackUri,
            grant_type: 'authorization_code',
          }),
        })).json()
        if (!tr.access_token) return res.status(400).json({ detail: tr.error_description || 'Google OAuth exchange failed' })
        const info = await (await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
          headers: { Authorization: `Bearer ${tr.access_token}` },
        })).json()
        email = String(info.email || '').trim().toLowerCase()
        fullName = String(info.name || '').trim()
        avatarUrl = String(info.picture || '').trim()
      } else if (prov === 'github') {
        const tr = await (await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            client_id: process.env.GITHUB_CLIENT_ID || '',
            client_secret: process.env.GITHUB_CLIENT_SECRET || '',
            redirect_uri: callbackUri,
          }),
        })).json()
        if (!tr.access_token) return res.status(400).json({ detail: tr.error_description || 'GitHub OAuth exchange failed' })
        const ghHeaders = { Authorization: `Bearer ${tr.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Chrona-App' }
        const uinfo = await (await fetch('https://api.github.com/user', { headers: ghHeaders })).json()
        fullName = String(uinfo.name || uinfo.login || '').trim()
        avatarUrl = String(uinfo.avatar_url || '').trim()
        email = String(uinfo.email || '').trim().toLowerCase()
        if (!email) {
          const emails = await (await fetch('https://api.github.com/user/emails', { headers: ghHeaders })).json()
          if (Array.isArray(emails)) {
            const prim = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified)
            if (prim?.email) email = String(prim.email).trim().toLowerCase()
          }
        }
      } else if (prov === 'facebook') {
        const tr = await (await fetch(
          `https://graph.facebook.com/v19.0/oauth/access_token?${new URLSearchParams({
            client_id: process.env.FACEBOOK_APP_ID || '',
            client_secret: process.env.FACEBOOK_APP_SECRET || '',
            redirect_uri: callbackUri,
            code,
          })}`
        )).json()
        if (!tr.access_token) return res.status(400).json({ detail: 'Facebook OAuth exchange failed' })
        const info = await (await fetch(
          `https://graph.facebook.com/me?${new URLSearchParams({ fields: 'id,name,email,picture.type(large)', access_token: tr.access_token })}`
        )).json()
        email = String(info.email || `fb_${info.id}@facebook.chrona.app`).trim().toLowerCase()
        fullName = String(info.name || '').trim()
        avatarUrl = String(info.picture?.data?.url || '').trim()
      }

      if (!email) return res.status(400).json({ detail: `No verified email returned by ${prov}` })
      const resolvedName = fullName || deriveNameFromEmail(email)

      let linkRes = await supabase.auth.admin.generateLink({ type: 'magiclink', email })
      if (linkRes.error || !linkRes.data?.user) {
        await supabase.auth.admin.createUser({
          email,
          email_confirm: true,
          user_metadata: {
            full_name: resolvedName,
            avatar_url: avatarUrl,
            oauth_provider: prov,
            timezone: 'Asia/Kolkata',
            wake_time: '07:30',
            sleep_time: '23:00',
            notification_channel: 'whatsapp',
            ics_feed_token: crypto.randomBytes(16).toString('base64url'),
          },
        })
        linkRes = await supabase.auth.admin.generateLink({ type: 'magiclink', email })
      }
      if (linkRes.error || !linkRes.data?.properties?.hashed_token) {
        return res.status(500).json({ detail: linkRes.error?.message || 'Could not generate user session' })
      }

      const uid = linkRes.data.user.id
      await updateUserMeta(supabase, uid, { full_name: resolvedName, avatar_url: avatarUrl, oauth_provider: prov })

      const pubClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
      const { data: verified, error: verErr } = await pubClient.auth.verifyOtp({
        token_hash: linkRes.data.properties.hashed_token,
        type: 'magiclink',
      })
      if (verErr || !verified?.session) {
        return res.status(500).json({ detail: verErr?.message || 'Could not verify OAuth session' })
      }

      const frag = new URLSearchParams({
        access_token: verified.session.access_token,
        refresh_token: verified.session.refresh_token || '',
        provider: prov,
      })
      res.writeHead(302, { Location: `${origin.replace(/\/+$/, '')}/#${frag.toString()}` })
      return res.end()
    }

    if (route === 'auth/oauth/session' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const accessToken = String(body.access_token || '').trim()
      const refreshToken = String(body.refresh_token || '').trim()
      if (!accessToken) return res.status(400).json({ detail: 'access_token required' })

      const { data, error } = await supabase.auth.getUser(accessToken)
      if (error || !data?.user?.id) {
        return res.status(401).json({ detail: error?.message || 'Invalid or expired OAuth token' })
      }
      const u = data.user
      const profile = extractOAuthProfile(u)
      const meta = await updateUserMeta(supabase, u.id, {
        full_name: profile.full_name || undefined,
        avatar_url: profile.avatar_url || undefined,
        oauth_provider: profile.oauth_provider || undefined,
        timezone: body.timezone || undefined,
      })
      return res.status(200).json({
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'bearer',
        user: { id: u.id, email: u.email, ...meta },
      })
    }

    if (route === 'auth/guest' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const cleanName = String(body.display_name || '').trim() || `Chrona Guest ${crypto.randomBytes(2).toString('hex').toUpperCase()}`
      const guestEmail = `guest.${crypto.randomBytes(6).toString('hex')}@guest.chrona.app`
      const guestPw = crypto.randomBytes(12).toString('hex') + 'Ch!9'
      const { data: created, error: createErr } = await supabase.auth.admin.createUser({
        email: guestEmail,
        password: guestPw,
        email_confirm: true,
        user_metadata: {
          full_name: cleanName,
          is_guest: true,
          oauth_provider: 'guest',
          timezone: body.timezone || 'Asia/Kolkata',
          wake_time: '07:30',
          sleep_time: '23:00',
          notification_channel: 'whatsapp',
          ics_feed_token: crypto.randomBytes(16).toString('base64url'),
        },
      })
      if (createErr || !created?.user?.id) {
        return res.status(400).json({ detail: createErr?.message || 'Could not create guest workspace' })
      }
      const pubClient = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
      const { data: sess, error: loginErr } = await pubClient.auth.signInWithPassword({ email: guestEmail, password: guestPw })
      if (loginErr || !sess?.session) {
        return res.status(400).json({ detail: loginErr?.message || 'Guest session sign-in failed' })
      }
      const meta = await getUserMeta(supabase, created.user.id)
      return res.status(200).json({
        access_token: sess.session.access_token,
        refresh_token: sess.session.refresh_token,
        token_type: 'bearer',
        user: { id: created.user.id, email: guestEmail, ...meta },
      })
    }

    if (route === 'auth/demo' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const demoTzCtx = getTimezoneContext(req, body)
      const demoSession = await ensureDemoAccountJS(supabase, demoTzCtx)
      return res.status(200).json(demoSession)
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

    if (route === 'auth/stats' && req.method === 'GET') {
      const userId = await resolveUserId(req, res, true)
      if (!userId) return
      const [items, meta] = await Promise.all([
        fetchRawActiveScheduleItems(supabase, userId),
        getUserMeta(supabase, userId),
      ])
      return res.status(200).json(computeUserStatsJS(items, meta))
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

      const idempotencyKey = req.headers['idempotency-key'] || null
      const turn = await processScheduleChatTurnJS(supabase, userId, {
        message: transcript,
        history: [],
        tzCtx,
        idempotencyKey,
        source: 'voice',
      })
      return res.status(200).json({
        transcript,
        transcription_provider: provider,
        message: turn.message,
        action: turn.action,
        tasks_saved: turn.tasks_saved,
        tasks_extracted: turn.tasks_saved,
        tasks_moved: turn.tasks_moved,
        tasks_cancelled: turn.tasks_cancelled,
        repeated_tasks: turn.repeated_tasks,
        unschedulable_tasks: turn.unschedulable_tasks,
        fixed_conflicts: turn.fixed_conflicts,
        cronos_repair: turn.cronos_repair,
        validation: turn.validation,
        schedule_trigger:
          turn.tasks_saved.length > 0 ||
          turn.tasks_cancelled.length > 0 ||
          Boolean(turn.cronos_repair?.repaired),
      })
    }

    // ── CRONOS ADAPTIVE DAY REPAIR & FIXED COMMITMENTS ───────────────────────
    if (route === 'schedule/fixed' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!body.title || !body.start_time || !body.end_time) {
        return res.status(400).json({ detail: 'title, start_time, and end_time are required' })
      }
      const sMs = new Date(body.start_time).getTime()
      const eMs = new Date(body.end_time).getTime()
      if (Number.isNaN(sMs) || Number.isNaN(eMs) || eMs <= sMs) {
        return res.status(400).json({ detail: 'Valid start_time and end_time (end_time > start_time) required' })
      }
      const out = await withUserLockJS(supabase, userId, body.idempotency_key || null, async () => {
        const [meta, rawAllItems, seriesListFix] = await Promise.all([
          getUserMeta(supabase, userId).catch(() => ({})),
          fetchRawActiveScheduleItems(supabase, userId),
          fetchRecurrenceSeriesJS(supabase, userId).catch(() => []),
        ])
        let allItems = rawAllItems
        if (seriesListFix.length > 0) {
          const roll = await ensureRollingWindowMaterializedJS(supabase, userId, { rawItems: rawAllItems, seriesList: seriesListFix, userPrefs: meta, tzCtx, alreadyLocked: true }).catch(() => null)
          if (roll?.synced && Array.isArray(roll.rawItems)) allItems = roll.rawItems.map(enrichScheduleItem)
        }
        const fixedPayload = toDbScheduleRow(
          {
            title: body.title,
            task_type: body.task_type || 'fixed',
            start_time: new Date(sMs).toISOString(),
            end_time: new Date(eMs).toISOString(),
            priority: 1,
            flexibility: false,
            status: 'scheduled',
          },
          userId
        )
        const targetYmd = isoToLocalYmd(fixedPayload.start_time, tzCtx.offsetMinutes)
        const projected = projectSeriesIntoHorizon({
          existingItems: allItems,
          seriesList: seriesListFix,
          targetDates: targetYmd ? [targetYmd] : [],
          startDateStr: targetYmd || tzCtx.localDateStr,
          horizonDays: 14,
          userPrefs: meta,
          tzCtx,
        })
        const preview = runCronosAdaptiveRepairJS({
          allItems: [...allItems, ...projected],
          disruptionItem: { ...fixedPayload, id: `pending-fixed-${Date.now()}` },
          userPrefs: {
            wake_time: meta.wake_time || '06:00',
            sleep_time: meta.sleep_time || '23:00',
            unavailable_windows: meta.unavailable_windows || [],
            preferred_period: meta.preferred_period || null,
          },
          tzCtx,
          triggerContext: { type: 'new_commitment' },
        })
        if (preview.validation && preview.validation.flex_valid === false) {
          throw new Error(`Repair validation failed: ${(preview.validation.errors || []).join('; ')}`)
        }
        const stagedMut = collectCronosCommitMutations({
          changes: preview.changes,
          extraInserts: [fixedPayload, ...(preview.inserts || [])],
          projected,
          userId,
        })
        const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
          inserts: stagedMut.inserts,
          updates: stagedMut.updates,
          deletes: [],
          seriesOps: stagedMut.seriesOps,
          lockKey: `user:${userId}`,
        })
        const ltConflicts = detectLongTermRecurrenceConflicts({
          candidateItems: [fixedPayload],
          existingSeriesList: seriesListFix,
          tzCtx,
        })
        const savedFixed = mut.inserted[0] ? enrichScheduleItem(mut.inserted[0]) : enrichScheduleItem(fixedPayload)
        if (preview.repaired) {
          await notifyUserJS(supabase, userId, {
            title: `Schedule Repaired: ${savedFixed.title}`,
            body: preview.explanation,
            eventType: 'cronos_repair',
          })
        }
        return {
          success: true,
          item: savedFixed,
          fixed_conflicts: [...(preview.fixed_conflicts || []), ...ltConflicts],
          cronos_repair: preview,
          validation: preview.validation,
        }
      })
      return res.status(200).json(out)
    }

    if (route === 'repair/cronos' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const out = await withUserLockJS(supabase, userId, body.idempotency_key || null, async () => {
        const meta = await getUserMeta(supabase, userId)
        const allItems = await fetchRawActiveScheduleItems(supabase, userId)

        let pendingDisruption = null
        if (body.disruption_title && body.disruption_start) {
          const sIso = new Date(body.disruption_start).toISOString()
          const eIso = body.disruption_end ? new Date(body.disruption_end).toISOString() : new Date(new Date(sIso).getTime() + 3600000).toISOString()
          pendingDisruption = {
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
        }

        const autoApply = body.auto_apply !== false
        const result = runCronosAdaptiveRepairJS({
          allItems,
          disruptionItem: pendingDisruption ? { ...pendingDisruption, id: `pending-dis-${Date.now()}` } : null,
          userPrefs: {
            wake_time: meta.wake_time || '06:00',
            sleep_time: meta.sleep_time || '23:00',
            unavailable_windows: meta.unavailable_windows || [],
            preferred_period: meta.preferred_period || null,
          },
          tzCtx,
          triggerContext: {
            type: body.trigger_type || body.disruption_type || (pendingDisruption ? 'new_commitment' : null),
            freedWindow: body.freed_window || null,
          },
        })

        let notifRes = null
        let insertedDisruption = null
        if (autoApply) {
          if (result.validation && result.validation.flex_valid === false) {
            return {
              success: false,
              ...result,
              applied: false,
              explanation: `${result.explanation} Refused to mutate database because validation failed: ${(result.validation.errors || []).join('; ')}`,
            }
          }

          const inserts = []
          if (pendingDisruption) inserts.push(toDbScheduleRow(pendingDisruption, userId))
          for (const ins of result.inserts || []) inserts.push(toDbScheduleRow(ins, userId))

          const updates = result.changes
            .filter((c) => c.task_id)
            .map((c) => ({
              id: c.task_id,
              patch: toDbSchedulePatch({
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
                completion_note: c.reason,
              }),
            }))

          if (inserts.length > 0 || updates.length > 0) {
            const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
              inserts,
              updates,
              deletes: [],
              lockKey: `user:${userId}`,
            })
            if (pendingDisruption && mut.inserted[0]) {
              insertedDisruption = enrichScheduleItem(mut.inserted[0])
            }
          }

          if (result.repaired) {
            if (body.notify !== false) {
              notifRes = await notifyUserJS(supabase, userId, {
                title: `Schedule Repaired: ${result.disruption?.title || 'Schedule Update'}`,
                body: result.explanation,
                eventType: 'cronos_repair',
              })
            }
            try {
              const prevIds = Array.isArray(meta.rescheduled_task_ids) ? meta.rescheduled_task_ids : []
              const newIds = [...new Set([...result.changes.map((c) => c.task_id).filter(Boolean), ...prevIds])].slice(0, 100)
              const prevRepairs = Array.isArray(meta.repair_logs) ? meta.repair_logs : []
              await updateUserMeta(supabase, userId, {
                rescheduled_task_ids: newIds,
                repair_logs: [
                  {
                    id: `repair-${Date.now()}`,
                    disruption_title: result.disruption?.title || 'Disruption',
                    explanation: result.explanation,
                    changes: result.changes,
                    unschedulable_tasks: result.unschedulable_tasks,
                    fixed_conflicts: result.fixed_conflicts,
                    created_at: new Date().toISOString(),
                  },
                  ...prevRepairs,
                ].slice(0, 25),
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
        }

        return {
          success: true,
          ...result,
          disruption: insertedDisruption || result.disruption,
          applied: autoApply && (result.repaired || Boolean(insertedDisruption)),
          notification: notifRes,
        }
      })
      return res.status(out.success === false ? 422 : 200).json(out)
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

    if (route === 'notifications/reminders/check' && req.method === 'POST') {
      const rawItems = await fetchRawActiveScheduleItems(supabase, userId)
      const reminderRes = await checkTaskRemindersJS(supabase, userId, rawItems, tzCtx)
      return res.status(200).json(reminderRes)
    }

    // ── TASK ACTIONS & ITEM UPDATES ──────────────────────────────────────────
    if ((route === 'tasks/complete' || route === 'tasks/skip') && req.method === 'POST') {
      const body = await readJsonBody(req)
      const taskId = body.task_id
      if (!taskId) return res.status(400).json({ error: 'task_id is required' })
      const isComplete = route === 'tasks/complete'
      const out = await withUserLockJS(supabase, userId, body.idempotency_key || null, async () => {
        const [meta, rawAllItems, seriesListComp] = await Promise.all([
          getUserMeta(supabase, userId).catch(() => ({})),
          fetchRawActiveScheduleItems(supabase, userId),
          fetchRecurrenceSeriesJS(supabase, userId).catch(() => []),
        ])
        let allItems = rawAllItems
        if (seriesListComp.length > 0) {
          const roll = await ensureRollingWindowMaterializedJS(supabase, userId, { rawItems: rawAllItems, seriesList: seriesListComp, userPrefs: meta, tzCtx, alreadyLocked: true }).catch(() => null)
          if (roll?.synced && Array.isArray(roll.rawItems)) allItems = roll.rawItems.map(enrichScheduleItem)
        }
        const { item: existing, isVirtual } = resolveVirtualRecurringItem(allItems, seriesListComp, taskId, tzCtx)
        if (!existing) return { errorStatus: 404, body: { error: 'Task not found' } }

        let finalNote = body.note || (isComplete ? null : 'Deferred by user')
        const prevIds = Array.isArray(meta.rescheduled_task_ids) ? meta.rescheduled_task_ids : []
        const wasRescheduled =
          existing?.status === 'rescheduled' ||
          prevIds.includes(taskId) ||
          /(?:^\[Rescheduled\]|Moved '|Auto-rescheduled|Rescheduled via)/i.test(existing?.completion_note || '')
        if (isComplete && wasRescheduled) {
          if (!finalNote) finalNote = existing?.completion_note || '[Rescheduled] Completed'
          else if (!finalNote.includes('[Rescheduled]')) finalNote = `[Rescheduled] ${finalNote}`
        }

        const actualEndIso = body.actual_end ? new Date(body.actual_end).toISOString() : new Date().toISOString()
        let trimmedEndIso = undefined
        if (isComplete && existing.start_time && existing.end_time) {
          const sMs = new Date(existing.start_time).getTime()
          const eMs = new Date(existing.end_time).getTime()
          const aeMs = new Date(actualEndIso).getTime()
          if (!Number.isNaN(aeMs) && aeMs < eMs && aeMs > sMs) {
            trimmedEndIso = actualEndIso
          }
        }
        const patch = toDbSchedulePatch({
          status: isComplete ? 'completed' : 'skipped',
          ...(isComplete ? { actual_end: actualEndIso, remaining_duration_minutes: 0, ...(trimmedEndIso ? { end_time: trimmedEndIso } : {}) } : {}),
          completion_note: finalNote,
        })

        let freedWindow = null
        let triggerType = null
        if (!isComplete && existing.start_time && existing.end_time) {
          triggerType = 'cancellation'
          freedWindow = { start: existing.start_time, end: existing.end_time }
        } else if (isComplete && existing.end_time) {
          const schedEndMs = new Date(existing.end_time).getTime()
          const actEndMs = new Date(actualEndIso).getTime()
          if (!Number.isNaN(schedEndMs) && !Number.isNaN(actEndMs) && schedEndMs - actEndMs >= 15 * 60000) {
            triggerType = 'early_completion'
            freedWindow = { start: actualEndIso, end: existing.end_time }
          }
        }

        const stagedAll = isVirtual
          ? [...allItems, { ...existing, ...patch, is_exception: true }]
          : allItems.map((it) => (it.id === taskId ? { ...it, ...patch } : it))
        const targetDay = existing.start_time ? isoToLocalYmd(existing.start_time, tzCtx.offsetMinutes) : tzCtx.localDateStr
        const projectedComp = triggerType
          ? projectSeriesIntoHorizon({
              existingItems: stagedAll,
              seriesList: seriesListComp,
              targetDates: targetDay ? [targetDay] : [],
              startDateStr: targetDay || tzCtx.localDateStr,
              horizonDays: 14,
              userPrefs: meta,
              tzCtx,
            })
          : []
        const recovery = triggerType
          ? runCronosAdaptiveRepairJS({
              allItems: [...stagedAll, ...projectedComp],
              disruptionItem: null,
              userPrefs: {
                wake_time: meta.wake_time || '06:00',
                sleep_time: meta.sleep_time || '23:00',
                unavailable_windows: meta.unavailable_windows || [],
                preferred_period: meta.preferred_period || null,
              },
              tzCtx,
              triggerContext: { type: triggerType, freedWindow },
            })
          : null

        const baseSeriesOps =
          existing.series_id && existing.occurrence_date
            ? [
                makeSeriesExceptionOp(existing.series_id, existing.occurrence_date, {
                  type: isComplete ? 'completed' : 'skipped',
                  actual_end: isComplete ? actualEndIso : null,
                  reason: finalNote,
                }),
              ]
            : []
        const stagedMut = collectCronosCommitMutations({
          changes: recovery?.changes,
          extraInserts: recovery?.inserts,
          projected: isVirtual ? [existing, ...projectedComp] : projectedComp,
          baseUpdatesMap: new Map([[taskId, patch]]),
          baseSeriesOps,
          userId,
        })

        await applyScheduleMutationsAtomicJS(supabase, userId, {
          inserts: stagedMut.inserts,
          updates: stagedMut.updates,
          deletes: [],
          seriesOps: stagedMut.seriesOps,
          lockKey: `user:${userId}`,
        })

        if (isComplete && wasRescheduled && !prevIds.includes(taskId)) {
          await updateUserMeta(supabase, userId, { rescheduled_task_ids: [taskId, ...prevIds].slice(0, 100) }).catch(() => {})
        }

        return {
          status: 200,
          body: {
            success: true,
            task_id: taskId,
            status: isComplete ? 'completed' : 'skipped',
            recovered_tasks: recovery?.recovered_tasks || [],
            cronos_repair: recovery?.repaired ? recovery : null,
          },
        }
      })
      return res.status(out.errorStatus || out.status || 200).json(out.body)
    }

    if (route.startsWith('schedule/items/') && ['PATCH', 'DELETE'].includes(req.method)) {
      const itemId = decodeURIComponent(route.slice('schedule/items/'.length))
      if (!itemId) return res.status(400).json({ error: 'Item id is required' })
      if (req.method === 'DELETE') {
        const out = await withUserLockJS(supabase, userId, null, async () => {
          const [meta, allItems, seriesListDel] = await Promise.all([
            getUserMeta(supabase, userId).catch(() => ({})),
            fetchRawActiveScheduleItems(supabase, userId),
            fetchRecurrenceSeriesJS(supabase, userId).catch(() => []),
          ])
          const { item: existing, isVirtual } = resolveVirtualRecurringItem(allItems, seriesListDel, itemId, tzCtx)
          const remaining = allItems.filter((it) => it.id !== itemId)
          const targetDay = existing?.start_time ? isoToLocalYmd(existing.start_time, tzCtx.offsetMinutes) : tzCtx.localDateStr
          const virtualSkipSeries = isVirtual && existing?.series_id
            ? seriesListDel.map((s) =>
                s.id === existing.series_id
                  ? { ...s, exceptions: { ...(s.exceptions || {}), [existing.occurrence_date]: { type: 'skipped', reason: 'Cancelled occurrence' } } }
                  : s
              )
            : seriesListDel
          const projectedDel = existing
            ? projectSeriesIntoHorizon({ existingItems: remaining, seriesList: virtualSkipSeries, targetDates: targetDay ? [targetDay] : [], startDateStr: targetDay || tzCtx.localDateStr, horizonDays: 14, userPrefs: meta, tzCtx })
            : []
          const recovery = existing
            ? runCronosAdaptiveRepairJS({
                allItems: [...remaining, ...projectedDel],
                disruptionItem: null,
                userPrefs: {
                  wake_time: meta.wake_time || '06:00',
                  sleep_time: meta.sleep_time || '23:00',
                  unavailable_windows: meta.unavailable_windows || [],
                  preferred_period: meta.preferred_period || null,
                },
                tzCtx,
                triggerContext: {
                  type: 'cancellation',
                  freedWindow: existing.start_time && existing.end_time ? { start: existing.start_time, end: existing.end_time } : null,
                },
              })
            : null

          const baseSeriesOps =
            existing?.series_id && existing?.occurrence_date
              ? [makeSeriesExceptionOp(existing.series_id, existing.occurrence_date, { type: 'skipped', reason: 'Cancelled occurrence' })]
              : []
          const stagedMut = collectCronosCommitMutations({
            changes: recovery?.changes,
            extraInserts: recovery?.inserts,
            projected: projectedDel,
            baseSeriesOps,
            userId,
          })

          await applyScheduleMutationsAtomicJS(supabase, userId, {
            inserts: stagedMut.inserts,
            updates: stagedMut.updates,
            deletes: isVirtual ? [] : [itemId],
            seriesOps: stagedMut.seriesOps,
            lockKey: `user:${userId}`,
          })
          return {
            success: true,
            id: itemId,
            recovered_tasks: recovery?.recovered_tasks || [],
            cronos_repair: recovery?.repaired ? recovery : null,
          }
        })
        return res.status(200).json(out)
      }

      const body = await readJsonBody(req)
      const out = await withUserLockJS(supabase, userId, body.idempotency_key || null, async () => {
        const [meta, rawAllItems, seriesListPatch] = await Promise.all([
          getUserMeta(supabase, userId).catch(() => ({})),
          fetchRawActiveScheduleItems(supabase, userId),
          fetchRecurrenceSeriesJS(supabase, userId).catch(() => []),
        ])
        const allItems = rawAllItems
        const { item: target, isVirtual } = resolveVirtualRecurringItem(allItems, seriesListPatch, itemId, tzCtx)
        if (!target) return { errorStatus: 404, body: { error: 'Schedule item not found' } }

        let nextStart = body.start_time !== undefined ? body.start_time : target.start_time
        let nextEnd = body.end_time !== undefined ? body.end_time : target.end_time
        const delayMin = Number(body.delay_minutes || 0)
        if (delayMin > 0 && target.start_time && body.start_time === undefined) {
          const sMs = new Date(target.start_time).getTime()
          const eMs = target.end_time ? new Date(target.end_time).getTime() : sMs + (target.duration_minutes || 60) * 60000
          nextStart = new Date(sMs + delayMin * 60000).toISOString()
          nextEnd = new Date(eMs + delayMin * 60000).toISOString()
        }
        if (nextStart && nextEnd && new Date(nextEnd) <= new Date(nextStart)) {
          return { errorStatus: 400, body: { error: 'end_time must be after start_time' } }
        }

        const durMin = nextStart && nextEnd ? Math.round((new Date(nextEnd) - new Date(nextStart)) / 60000) : target.duration_minutes
        const allowed = toDbSchedulePatch({
          title: body.title,
          status: body.status,
          start_time: body.start_time !== undefined || delayMin > 0 ? nextStart : undefined,
          end_time: body.end_time !== undefined || delayMin > 0 ? nextEnd : undefined,
          deadline: body.deadline,
          priority: body.priority !== undefined ? Math.max(1, Math.min(4, Number(body.priority) || 3)) : undefined,
          flexibility: body.flexibility,
          duration_minutes: durMin,
          remaining_duration_minutes: body.status === 'completed' ? 0 : durMin,
          splittable: body.splittable,
          depends_on: body.depends_on,
          preferred_period: body.preferred_period,
          ...(target.series_id ? { is_exception: true } : {}),
          completion_note: body.completion_note,
        })

        const stagedTarget = { ...target, ...allowed, ...(isVirtual ? { is_exception: true } : {}) }
        const stagedAll = isVirtual
          ? [...allItems, stagedTarget]
          : allItems.map((it) => (it.id === itemId ? stagedTarget : it))
        const triggerType =
          delayMin > 0
            ? 'delay'
            : body.deadline !== undefined
            ? 'deadline_change'
            : body.status === 'completed'
            ? 'early_completion'
            : isFixedCommitmentJS(stagedTarget)
            ? 'new_commitment'
            : 'manual_reschedule'

        const targetDay = stagedTarget.start_time ? isoToLocalYmd(stagedTarget.start_time, tzCtx.offsetMinutes) : tzCtx.localDateStr
        const projectedPatch = projectSeriesIntoHorizon({
          existingItems: stagedAll,
          seriesList: seriesListPatch,
          targetDates: targetDay ? [targetDay] : [],
          startDateStr: targetDay || tzCtx.localDateStr,
          horizonDays: 14,
          userPrefs: meta,
          tzCtx,
        })
        const repair = runCronosAdaptiveRepairJS({
          allItems: [...stagedAll, ...projectedPatch],
          disruptionItem: isFixedCommitmentJS(stagedTarget) || delayMin > 0 ? stagedTarget : hasAnyOverlapJS([...stagedAll, ...projectedPatch]),
          userPrefs: {
            wake_time: meta.wake_time || '06:00',
            sleep_time: meta.sleep_time || '23:00',
            unavailable_windows: meta.unavailable_windows || [],
            preferred_period: meta.preferred_period || null,
          },
          tzCtx,
          triggerContext: { type: triggerType },
        })

        if (repair.validation && repair.validation.flex_valid === false) {
          return {
            errorStatus: 422,
            body: {
              error: `Schedule validation failed: ${(repair.validation.errors || []).join('; ')}`,
              validation: repair.validation,
            },
          }
        }

        const baseSeriesOps =
          target.series_id && target.occurrence_date
            ? [
                makeSeriesExceptionOp(target.series_id, target.occurrence_date, {
                  type: body.status === 'missed' ? 'missed' : body.status === 'completed' ? 'completed' : 'rescheduled',
                  start_time: nextStart,
                  end_time: nextEnd,
                  duration_minutes: durMin,
                  reason: body.completion_note || 'Manual occurrence update',
                }),
              ]
            : []
        const stagedMut = collectCronosCommitMutations({
          changes: repair.changes,
          extraInserts: repair.inserts,
          projected: isVirtual ? [target, ...projectedPatch] : projectedPatch,
          baseUpdatesMap: new Map([[itemId, allowed]]),
          baseSeriesOps,
          userId,
        })

        const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
          inserts: stagedMut.inserts,
          updates: stagedMut.updates,
          deletes: [],
          seriesOps: stagedMut.seriesOps,
          lockKey: `user:${userId}`,
        })

        const updatedRow =
          (isVirtual
            ? mut.inserted.find((r) => r.series_id === target.series_id && r.occurrence_date === target.occurrence_date)
            : mut.updated.find((r) => r.id === itemId)) || stagedTarget
        return {
          status: 200,
          body: {
            success: true,
            item: enrichScheduleItem(updatedRow),
            cronos_repair: repair.repaired || repair.unschedulable_tasks?.length ? repair : null,
            validation: repair.validation,
          },
        }
      })
      return res.status(out.errorStatus || out.status || 200).json(out.body)
    }

    // ── RECURRENCE SERIES MANAGEMENT ROUTES ──────────────────────────────────
    if (route === 'recurrence/series' || route.startsWith('recurrence/series/')) {
      const seriesIdParam = route.startsWith('recurrence/series/') ? decodeURIComponent(route.slice('recurrence/series/'.length)) : null
      if (req.method === 'GET') {
        const series = await fetchRecurrenceSeriesJS(supabase, userId)
        let occurrences = []
        const urlObj = new URL(req.url || '/', 'http://localhost')
        const startQ = req.query?.start || urlObj.searchParams.get('start') || tzCtx.localDateStr
        const endQ = req.query?.end || urlObj.searchParams.get('end')
        if (endQ) {
          for (const s of series) {
            if (!seriesIdParam || s.id === seriesIdParam) {
              occurrences.push(...expandSeriesOccurrences(s, String(startQ).slice(0, 10), String(endQ).slice(0, 10), tzCtx))
            }
          }
        }
        return res.status(200).json({ success: true, series, occurrences })
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        const out = await withUserLockJS(supabase, userId, body.idempotency_key || null, async () => {
          const existingItems = await fetchRawActiveScheduleItems(supabase, userId)
          const existingSeries = await fetchRecurrenceSeriesJS(supabase, userId)
          const meta = await getUserMeta(supabase, userId).catch(() => ({}))
          if (body.scope === 'vacation' || body.op === 'vacation') {
            const plan = buildScopedSeriesPlan({
              op: { op: 'vacation', scope: 'vacation', vacation_start: body.vacation_start, vacation_end: body.vacation_end, vacation_reason: body.vacation_reason },
              series: seriesIdParam ? existingSeries.find((s) => s.id === seriesIdParam) : null,
              allSeriesList: existingSeries,
              existingItems,
              tzCtx,
              userPrefs: meta,
              userId,
            })
            const seriesOps = plan.seriesUpserts.map((sr) => makeSeriesUpsertOp(sr))
            const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
              deletes: plan.dbDeletes,
              updates: plan.dbUpdates,
              inserts: plan.dbInserts,
              seriesOps,
              lockKey: `user:${userId}`,
            })
            return { success: true, scope: 'vacation', series_updated: mut.series_updated?.length ? mut.series_updated : plan.seriesUpserts, notes: plan.notes }
          }
          const parsedRule = parseRecurrenceRuleFromNL(body.recurrence_text || body.title || '', body, tzCtx)
          if (!parsedRule) return { errorStatus: 400, detail: 'Valid recurrence pattern is required' }
          const seriesObj = { ...parsedRule, id: newSeriesId() }
          const mat = buildSeriesMaterializedInserts(seriesObj, existingItems, meta, tzCtx, { windowDays: body.materialize_days || 14, userId })
          const conflicts = detectLongTermRecurrenceConflicts({ candidateSeries: [seriesObj], existingSeriesList: existingSeries, tzCtx })
          const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
            inserts: mat.inserts,
            seriesOps: [makeSeriesUpsertOp(seriesObj)],
            lockKey: `user:${userId}`,
          })
          const savedSeries = mut.series_updated?.[0] || seriesObj
          return { success: true, series: savedSeries, materialized_count: mut.inserted.length, materialized: mut.inserted, conflicts }
        })
        return res.status(out.errorStatus || 200).json(out)
      }
      if (['PATCH', 'DELETE'].includes(req.method) && seriesIdParam) {
        const body = req.method === 'PATCH' ? await readJsonBody(req) : {}
        const out = await withUserLockJS(supabase, userId, body.idempotency_key || null, async () => {
          const existingItems = await fetchRawActiveScheduleItems(supabase, userId)
          const existingSeries = await fetchRecurrenceSeriesJS(supabase, userId)
          const targetSeries = existingSeries.find((s) => s.id === seriesIdParam)
          if (!targetSeries) return { errorStatus: 404, detail: 'Series not found' }
          const meta = await getUserMeta(supabase, userId).catch(() => ({}))
          const opKind = req.method === 'DELETE' ? 'cancel' : (body.op || 'reschedule')
          const scope = body.scope || 'entire_series'
          const plan = buildScopedSeriesPlan({
            op: { op: opKind, scope, effective_date: body.effective_date, new_local_time: body.local_start_time, new_recurrence: body.new_recurrence, updates: body.updates || body },
            series: targetSeries,
            allSeriesList: existingSeries,
            existingItems,
            tzCtx,
            userPrefs: meta,
            userId,
          })
          const seriesOps = plan.seriesUpserts.map((sr) => makeSeriesUpsertOp(sr))
          const mut = await applyScheduleMutationsAtomicJS(supabase, userId, {
            inserts: plan.dbInserts,
            updates: plan.dbUpdates,
            deletes: plan.dbDeletes,
            seriesOps,
            lockKey: `user:${userId}`,
          })
          return { success: true, scope, series_updated: mut.series_updated?.length ? mut.series_updated : plan.seriesUpserts, notes: plan.notes }
        })
        return res.status(out.errorStatus || 200).json(out)
      }
    }

    // ── DESIGNATED DEMO WORKSPACE RESET ─────────────────────────────────────
    if (route === 'demo/reset' && req.method === 'POST') {
      const authedUserId = await resolveUserId(req, res, true)
      if (!authedUserId) return
      const body = await readJsonBody(req)
      const demoTzCtx = getTimezoneContext(req, body)
      try {
        const result = await resetDemoWorkspaceJS(supabase, authedUserId, demoTzCtx, { clearExisting: true })
        return res.status(200).json(result)
      } catch (err) {
        return res.status(err.statusCode || 500).json({ detail: err.message || 'Demo reset failed' })
      }
    }

    return res.status(404).json({ detail: `Route not found: ${route}` })
  } catch (err) {
    console.error('api/v4 error:', err)
    return res.status(500).json({ detail: err.message || 'Internal server error' })
  }
}
