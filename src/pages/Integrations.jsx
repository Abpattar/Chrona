import { useState, useEffect, useCallback } from 'react'
import { api, API_BASE } from '../lib/api'
import { useAuth } from '../context/AuthContext'
import dayjs from 'dayjs'

export default function Integrations() {
  const { user, refreshProfile, setActiveTimerTask } = useAuth()
  const [tab, setTab] = useState('calendars') // 'calendars' | 'apps' | 'alerts' | 'repair'
  const [integData, setIntegData] = useState(null)
  const [capabilities, setCapabilities] = useState(null)
  const [notifications, setNotifications] = useState([])
  const [repairLogs, setRepairLogs] = useState([])
  const [statusMsg, setStatusMsg] = useState(null)
  const [loading, setLoading] = useState(true)

  // Calendar / App forms
  const [icsUrl, setIcsUrl] = useState('')
  const [todoistToken, setTodoistToken] = useState('')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [deliveryText, setDeliveryText] = useState('')
  const [deliveryResult, setDeliveryResult] = useState(null)

  // Phone verification forms
  const [phoneInput, setPhoneInput] = useState(user?.phone_number || '')
  const [channel, setChannel] = useState(user?.notification_channel || 'whatsapp')
  const [otpSent, setOtpSent] = useState(false)
  const [otpCode, setOtpCode] = useState('')

  // Cronos Repair tester
  const [disruptionTitle, setDisruptionTitle] = useState('Unexpected meeting')
  const [disruptionStart, setDisruptionStart] = useState(dayjs().format('YYYY-MM-DD') + 'T17:00')
  const [disruptionEnd, setDisruptionEnd] = useState(dayjs().format('YYYY-MM-DD') + 'T18:00')
  const [repairResult, setRepairResult] = useState(null)

  // Account preferences
  const [wakeTime, setWakeTime] = useState(user?.wake_time || '07:30')
  const [sleepTime, setSleepTime] = useState(user?.sleep_time || '23:00')

  const notifyBanner = (msg, type = 'success') => {
    setStatusMsg({ msg, type })
    setTimeout(() => setStatusMsg(null), 5000)
  }

  const loadAll = useCallback(async () => {
    try {
      const [iRes, cRes, nRes, rRes] = await Promise.all([
        api.integrations(),
        api.notificationCapabilities(),
        api.notifications(25),
        api.repairLogs(),
      ])
      setIntegData(iRes)
      setCapabilities(cRes)
      setNotifications(nRes.notifications || [])
      setRepairLogs(rRes.logs || [])
      if (cRes?.phone_number && !phoneInput) setPhoneInput(cRes.phone_number)
      if (cRes?.notification_channel) setChannel(cRes.notification_channel)
    } catch (e) {
      notifyBanner(e.message, 'error')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadAll()
  }, [loadAll])

  const connectedMap = {}
  for (const it of integData?.integrations || []) {
    connectedMap[it.provider] = it
  }

  const handleGoogleConnect = async () => {
    try {
      const res = await api.googleAuthUrl()
      if (res?.auth_url) window.open(res.auth_url, '_blank', 'noopener,noreferrer')
    } catch (e) {
      notifyBanner(e.message, 'error')
    }
  }

  const handleGoogleSync = async () => {
    try {
      const res = await api.googleSync()
      notifyBanner(`Google Calendar synced: ${res.imported} imported, ${res.updated} updated, ${res.skipped_duplicates} duplicates skipped.`)
      loadAll()
    } catch (e) {
      notifyBanner(e.message, 'error')
    }
  }

  const handleIcsConnect = async (e) => {
    e.preventDefault()
    try {
      const res = await api.icsConnect(icsUrl)
      notifyBanner(`ICS Calendar synced: ${res.imported} imported, ${res.updated} updated, ${res.skipped_duplicates} skipped.`)
      setIcsUrl('')
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleIcsFile = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    const fd = new FormData()
    fd.append('file', file)
    try {
      const res = await api.icsUpload(fd)
      notifyBanner(`Imported ${res.imported} event(s) from ${file.name} (${res.skipped_duplicates} duplicates skipped).`)
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleTodoistConnect = async (e) => {
    e.preventDefault()
    try {
      const res = await api.todoistConnect(todoistToken)
      notifyBanner(`Todoist connected: ${res.imported} task(s) imported.`)
      setTodoistToken('')
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleWebhookConnect = async (e) => {
    e.preventDefault()
    try {
      await api.webhookConnect(webhookUrl)
      notifyBanner('Webhook / ntfy.sh bridge connected!')
      setWebhookUrl('')
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleDeliveryParse = async (e) => {
    e.preventDefault()
    try {
      const res = await api.deliveryParse(deliveryText, true)
      setDeliveryResult(res)
      notifyBanner(`Scheduled "${res.parsed_task?.title}" with tracking links!`)
      setDeliveryText('')
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleStartPhoneVerification = async (e) => {
    e.preventDefault()
    try {
      const res = await api.phoneStart(phoneInput, channel)
      if (res.otp_sent) {
        setOtpSent(true)
        notifyBanner(`Verification code sent to ${res.phone_e164} via ${channel.toUpperCase()}!`)
      } else {
        notifyBanner(res.error || 'SMS/WhatsApp provider credentials are not configured in .env.', 'error')
      }
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleVerifyOtp = async (e) => {
    e.preventDefault()
    try {
      const res = await api.phoneVerify(otpCode, phoneInput)
      if (res.verified) {
        setOtpSent(false)
        setOtpCode('')
        notifyBanner(`Phone ${res.phone_e164} verified!`)
        refreshProfile()
        loadAll()
      }
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleTestNotification = async () => {
    try {
      const res = await api.testNotification({ channel })
      if (res.external_delivered) {
        notifyBanner('External notification delivered successfully!')
      } else {
        const extErr = (res.results || []).find((r) => r.channel !== 'in_app')?.error
        notifyBanner(
          extErr ? `In-app alert saved. External (${channel}): ${extErr}` : 'In-app notification saved.',
          extErr ? 'error' : 'success'
        )
      }
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleRunCronosRepair = async (e) => {
    e.preventDefault()
    try {
      const res = await api.cronosRepair({
        disruption_title: disruptionTitle,
        disruption_start: new Date(disruptionStart).toISOString(),
        disruption_end: new Date(disruptionEnd).toISOString(),
        auto_apply: true,
        notify: true,
      })
      setRepairResult(res)
      notifyBanner(res.repaired ? 'Cronos Adaptive Repair completed!' : 'No overlapping tasks found.')
      loadAll()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const handleSavePrefs = async () => {
    try {
      await api.updateMe({ wake_time: wakeTime, sleep_time: sleepTime, notification_channel: channel })
      notifyBanner('Schedule & notification preferences saved.')
      refreshProfile()
    } catch (err) {
      notifyBanner(err.message, 'error')
    }
  }

  const feedUrl = integData?.ics_export_token
    ? `${API_BASE || window.location.origin}/api/calendar/feed.ics?token=${integData.ics_export_token}`
    : ''

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="w-7 h-7 rounded-full border-2 border-white/15 border-t-amber-400 animate-spin" />
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5 max-w-6xl mx-auto w-full space-y-5">
      {statusMsg && (
        <div
          className={`px-4 py-2.5 rounded-2xl border text-xs font-mono backdrop-blur-xl ${
            statusMsg.type === 'error'
              ? 'bg-rose-950/70 border-rose-500/40 text-rose-200'
              : 'bg-[#1e1c19]/90 border-amber-400/40 text-amber-200'
          }`}
        >
          {statusMsg.msg}
        </div>
      )}

      {/* Header + Sub-tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/10">
        <div>
          <h1 className="text-xl sm:text-2xl font-light text-white tracking-tight">
            Integrations, Alerts & Cronos Repair
          </h1>
          <p className="text-xs font-mono text-neutral-400 mt-0.5">
            Account: {user?.email || 'Authenticated User'} · Strict Data Isolation Active
          </p>
        </div>

        <div className="flex items-center bg-[#1e1c18]/85 p-1 rounded-full border border-white/10 gap-1 flex-wrap shadow-inner">
          {[
            { id: 'calendars', label: '📅 Calendars' },
            { id: 'apps', label: '⚡ Free Apps' },
            { id: 'alerts', label: '📱 Phone & Alerts' },
            { id: 'repair', label: '🛡️ Cronos Repair' },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-medium transition-all ${
                tab === t.id
                  ? 'bg-white/15 text-white border border-white/15 shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: CALENDARS */}
      {tab === 'calendars' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Google Calendar */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Google Calendar (2-Way Sync)</h2>
              <span className={`text-[10px] font-mono px-2.5 py-0.5 rounded-full border ${
                connectedMap.google_calendar
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-white/5 text-neutral-300 border-white/15'
              }`}>
                {connectedMap.google_calendar ? 'Connected' : (integData?.google_oauth?.oauth_configured ? 'Ready' : 'ICS Fallback Available')}
              </span>
            </div>
            <p className="text-xs text-neutral-300/80">
              Syncs Google Calendar events as fixed commitments without duplicates and pushes Chrona tasks back.
            </p>
            {!integData?.google_oauth?.oauth_configured && (
              <div className="p-3 rounded-2xl bg-amber-500/10 border border-amber-400/25 text-[11px] font-mono text-amber-200">
                Set GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET in .env for OAuth 2.0, OR paste your free Google Calendar Secret ICS URL on the right!
              </div>
            )}
            <div className="flex items-center gap-2 pt-1">
              <button
                onClick={handleGoogleConnect}
                className="px-4 py-2 rounded-full text-xs font-medium bg-white/10 hover:bg-white/15 border border-white/15 text-white transition-all"
              >
                Connect Google OAuth
              </button>
              {connectedMap.google_calendar && (
                <button
                  onClick={handleGoogleSync}
                  className="px-4 py-2 rounded-full text-xs font-medium bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 transition-all"
                >
                  ↻ Sync Now
                </button>
              )}
            </div>
          </div>

          {/* Universal ICS / Google Secret ICS / Apple / Outlook */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">Universal ICS / iCal Sync (Free)</h2>
              {connectedMap.ics_feed && (
                <button
                  onClick={() => api.icsSync().then((r) => { notifyBanner(`Synced ${r.imported} new, ${r.skipped_duplicates} existing`); loadAll() }).catch((e) => notifyBanner(e.message, 'error'))}
                  className="text-[11px] font-mono px-3 py-1 rounded-full bg-white/10 border border-white/15 text-amber-200"
                >
                  ↻ Re-sync
                </button>
              )}
            </div>
            <p className="text-xs text-neutral-300/80">
              Works with Google Calendar Secret iCal URL, Apple Calendar, Outlook, and college timetables with zero duplicates.
            </p>
            <form onSubmit={handleIcsConnect} className="flex gap-2">
              <input
                type="url"
                required
                value={icsUrl}
                onChange={(e) => setIcsUrl(e.target.value)}
                placeholder="https://calendar.google.com/calendar/ical/.../basic.ics"
                className="flex-1 px-3.5 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/50"
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-full text-xs font-medium bg-white/15 hover:bg-white/20 border border-white/15 text-white transition-all"
              >
                Sync URL
              </button>
            </form>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <label className="cursor-pointer px-3.5 py-1.5 rounded-full text-xs font-mono bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-neutral-200 transition-all">
                📂 Import .ics File
                <input type="file" accept=".ics,text/calendar" className="hidden" onChange={handleIcsFile} />
              </label>
              <a
                href={`${API_BASE}/api/integrations/ics/export`}
                target="_blank"
                rel="noreferrer"
                className="px-3.5 py-1.5 rounded-full text-xs font-mono bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-amber-200 transition-all"
              >
                ⬇ Export Chrona .ics
              </a>
            </div>
            {feedUrl && (
              <div className="p-2.5 rounded-2xl bg-black/35 border border-white/10 text-[10px] font-mono text-neutral-400 break-all">
                <span className="text-amber-300">Your Subscribe Feed:</span> {feedUrl}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: FREE REAL-WORLD APPS */}
      {tab === 'apps' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Focus Timer */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <h2 className="text-sm font-semibold text-white">⏱️ Built-in Focus & Pomodoro Timer</h2>
            <p className="text-xs text-neutral-300/80">
              Start a live focus timer on any scheduled task or launch a quick 25-minute deep-work session.
            </p>
            <button
              onClick={() => setActiveTimerTask({ title: 'Deep Focus Session', duration_minutes: 25 })}
              className="px-4 py-2 rounded-full text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-200 transition-all"
            >
              ▶ Launch 25m Focus Timer
            </button>
          </div>

          {/* Amazon & Food Delivery Parser */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <h2 className="text-sm font-semibold text-white">📦 Amazon & Food Delivery Scheduler</h2>
            <p className="text-xs text-neutral-300/80">
              Paste a delivery SMS/email (e.g. "Amazon package arriving tomorrow at 4pm") to reserve your availability window & attach tracking links.
            </p>
            <form onSubmit={handleDeliveryParse} className="space-y-2.5">
              <input
                type="text"
                required
                value={deliveryText}
                onChange={(e) => setDeliveryText(e.target.value)}
                placeholder="e.g. Amazon package arriving today at 6:30 PM"
                className="w-full px-3.5 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/50"
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-full text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-200 transition-all"
              >
                Schedule Delivery Window
              </button>
            </form>
            {deliveryResult?.saved_item && (
              <div className="text-[11px] font-mono text-emerald-300">
                ✓ Saved "{deliveryResult.saved_item.title}" ({deliveryResult.conflict_note || 'No conflicts'})
              </div>
            )}
          </div>

          {/* Todoist Free Personal API */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">✅ Todoist Personal Sync (Free)</h2>
              {connectedMap.todoist && <span className="text-[10px] font-mono text-emerald-300">Connected</span>}
            </div>
            <p className="text-xs text-neutral-300/80">
              Connect your free Todoist API token to import pending tasks with priority & deadline mapping.
            </p>
            <form onSubmit={handleTodoistConnect} className="flex gap-2">
              <input
                type="password"
                required
                value={todoistToken}
                onChange={(e) => setTodoistToken(e.target.value)}
                placeholder="Paste Todoist API Token"
                className="flex-1 px-3.5 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/50"
              />
              <button type="submit" className="px-4 py-2 rounded-full text-xs font-medium bg-white/15 hover:bg-white/20 border border-white/15 text-white transition-all">
                Connect
              </button>
            </form>
          </div>

          {/* Free ntfy.sh / Webhook Bridge */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">🔔 ntfy.sh / n8n / IFTTT Webhook (Free)</h2>
              {connectedMap.webhook && <span className="text-[10px] font-mono text-emerald-300">Connected</span>}
            </div>
            <p className="text-xs text-neutral-300/80">
              Receive instant free phone push notifications via https://ntfy.sh/your-topic or trigger n8n/IFTTT workflows on schedule changes.
            </p>
            <form onSubmit={handleWebhookConnect} className="flex gap-2">
              <input
                type="url"
                required
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://ntfy.sh/chrona-yourname"
                className="flex-1 px-3.5 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/50"
              />
              <button type="submit" className="px-4 py-2 rounded-full text-xs font-medium bg-white/15 hover:bg-white/20 border border-white/15 text-white transition-all">
                Save
              </button>
            </form>
          </div>
        </div>
      )}

      {/* TAB 3: PHONE VERIFICATION & NOTIFICATIONS */}
      {tab === 'alerts' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">📱 Phone Verification (WhatsApp / SMS)</h2>
              <span className={`text-[10px] font-mono px-2.5 py-0.5 rounded-full border ${
                capabilities?.phone_verified
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
              }`}>
                {capabilities?.phone_verified ? 'Verified ✓' : 'Unverified'}
              </span>
            </div>

            <div className="p-3 rounded-2xl bg-black/35 border border-white/10 text-[11px] font-mono text-neutral-300 space-y-1">
              <div>SMS Provider (Twilio): {capabilities?.capabilities?.sms_configured ? '✅ Ready' : '⚠️ Missing TWILIO_SMS_FROM / keys in .env'}</div>
              <div>WhatsApp Provider: {capabilities?.capabilities?.whatsapp_configured ? '✅ Ready' : '⚠️ Missing WHATSAPP / TWILIO_WHATSAPP_FROM in .env'}</div>
              <div>In-App & Webhook Alerts: ✅ Active</div>
            </div>

            <form onSubmit={handleStartPhoneVerification} className="space-y-3">
              <div>
                <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Phone Number (E.164)</label>
                <input
                  type="tel"
                  required
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  placeholder="+919876543210"
                  className="w-full px-3.5 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs text-white font-mono focus:outline-none focus:border-amber-400/50"
                />
              </div>
              <div className="flex items-center gap-2">
                {['whatsapp', 'sms'].map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => setChannel(ch)}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-medium uppercase transition-all ${
                      channel === ch
                        ? 'bg-white/15 border border-white/25 text-white'
                        : 'bg-black/30 border border-white/10 text-neutral-400'
                    }`}
                  >
                    {ch}
                  </button>
                ))}
                <button
                  type="submit"
                  className="ml-auto px-4 py-1.5 rounded-full text-xs font-medium bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-amber-200 transition-all"
                >
                  Send Code
                </button>
              </div>
            </form>

            {otpSent && (
              <form onSubmit={handleVerifyOtp} className="flex gap-2 pt-2 border-t border-white/10">
                <input
                  type="text"
                  required
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder="6-digit OTP"
                  className="flex-1 px-3.5 py-2 rounded-2xl bg-black/35 border border-amber-400/40 text-xs font-mono text-white"
                />
                <button type="submit" className="px-4 py-2 rounded-full text-xs font-medium bg-emerald-500/25 border border-emerald-400/40 text-emerald-200">
                  Verify OTP
                </button>
              </form>
            )}

            <div className="pt-3 border-t border-white/10 flex flex-wrap items-center gap-2">
              <input type="time" value={wakeTime} onChange={(e) => setWakeTime(e.target.value)} className="px-2.5 py-1 rounded-xl bg-black/35 border border-white/15 text-xs font-mono text-white" />
              <span className="text-xs text-neutral-400">to</span>
              <input type="time" value={sleepTime} onChange={(e) => setSleepTime(e.target.value)} className="px-2.5 py-1 rounded-xl bg-black/35 border border-white/15 text-xs font-mono text-white" />
              <button onClick={handleSavePrefs} className="px-3.5 py-1.5 rounded-full text-xs bg-white/[0.08] border border-white/15 text-neutral-200">
                Save Hours
              </button>
              <button onClick={handleTestNotification} className="ml-auto px-3.5 py-1.5 rounded-full text-xs bg-white/15 border border-white/15 text-white">
                Send Test Alert
              </button>
            </div>
          </div>

          {/* Notification Delivery Log */}
          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas flex flex-col max-h-[460px]">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold text-white">Notification Delivery Log</h2>
              <button
                onClick={() => api.markNotificationsRead().then(loadAll)}
                className="text-[11px] font-mono text-amber-300 hover:text-amber-200"
              >
                Mark all read
              </button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {notifications.length === 0 ? (
                <p className="text-xs font-mono text-neutral-400">No notifications logged yet.</p>
              ) : (
                notifications.map((n) => (
                  <div key={n.id} className="p-3 rounded-2xl bg-black/35 border border-white/10 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white">{n.title}</span>
                      <span className={`text-[9px] font-mono px-2 py-0.5 rounded-full uppercase ${
                        n.status === 'sent' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'
                      }`}>
                        {n.channel} · {n.status}
                      </span>
                    </div>
                    <p className="text-[11px] text-neutral-300">{n.body}</p>
                    {n.error_detail && (
                      <p className="text-[10px] font-mono text-rose-300">Note: {n.error_detail}</p>
                    )}
                    <p className="text-[9px] font-mono text-neutral-500">{dayjs(n.created_at).format('MMM D, h:mm A')}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: CRONOS ADAPTIVE DAY REPAIR */}
      {tab === 'repair' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <form onSubmit={handleRunCronosRepair} className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas space-y-3">
            <h2 className="text-sm font-semibold text-white">🛡️ Trigger Cronos Adaptive Day Repair</h2>
            <p className="text-xs text-neutral-300/80">
              Add an unexpected commitment and let Cronos detect conflicts, preserve fixed anchors, recalculate priorities/urgencies, re-place affected tasks, explain changes, and notify you.
            </p>
            <div>
              <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Unexpected Event Title</label>
              <input
                type="text"
                required
                value={disruptionTitle}
                onChange={(e) => setDisruptionTitle(e.target.value)}
                className="w-full px-3.5 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs text-white focus:outline-none focus:border-amber-400/50"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Start</label>
                <input
                  type="datetime-local"
                  value={disruptionStart}
                  onChange={(e) => setDisruptionStart(e.target.value)}
                  className="w-full px-3 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">End</label>
                <input
                  type="datetime-local"
                  value={disruptionEnd}
                  onChange={(e) => setDisruptionEnd(e.target.value)}
                  className="w-full px-3 py-2 rounded-2xl bg-black/35 border border-white/15 text-xs font-mono text-white"
                />
              </div>
            </div>
            <button
              type="submit"
              className="w-full py-2.5 rounded-full text-xs font-semibold bg-[#1e1c19]/95 hover:bg-[#2b2723] border border-amber-400/35 text-amber-200 transition-all shadow-lg"
            >
              ⚡ Run Cronos Day Repair
            </button>
            {repairResult && (
              <div className="p-3 rounded-2xl bg-black/40 border border-amber-400/30 text-xs text-neutral-100 space-y-1.5">
                <p className="font-semibold">{repairResult.explanation}</p>
                {repairResult.changes?.map((c, idx) => (
                  <p key={idx} className="text-[11px] font-mono text-amber-300">
                    → {c.title}: {c.old_display} ➔ {c.new_display} (P{c.priority}, urgency {c.urgency_score})
                  </p>
                ))}
              </div>
            )}
          </form>

          <div className="rounded-[26px] p-5 sm:p-6 card-sunset-ideas flex flex-col max-h-[440px]">
            <h2 className="text-sm font-semibold text-white mb-3">Cronos Repair Audit History</h2>
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {repairLogs.length === 0 ? (
                <p className="text-xs font-mono text-neutral-400">No day repairs logged yet.</p>
              ) : (
                repairLogs.map((log) => (
                  <div key={log.id} className="p-3 rounded-2xl bg-black/35 border border-white/10 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-amber-300">⚡ {log.disruption_title}</span>
                      <span className="text-[9px] font-mono text-neutral-500">{dayjs(log.created_at).format('MMM D, h:mm A')}</span>
                    </div>
                    <p className="text-[11px] text-neutral-300">{log.explanation}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
