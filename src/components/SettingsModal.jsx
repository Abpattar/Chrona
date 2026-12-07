import { useState, useEffect, useCallback } from 'react'
import { api, API_BASE } from '../lib/api'
import { useAuth } from '../context/AuthContext'
import dayjs from 'dayjs'

export default function SettingsModal({ initialTab = 'status', onClose }) {
  const { user, refreshProfile } = useAuth()
  const [tab, setTab] = useState(initialTab) // 'profile' | 'status' | 'phone' | 'calendars'
  const [loading, setLoading] = useState(true)
  const [banner, setBanner] = useState(null)

  // Live Productivity Status
  const [stats, setStats] = useState(null)

  // Profile fields
  const [fullName, setFullName] = useState(user?.full_name || '')
  const [timezone, setTimezone] = useState(user?.timezone || 'Asia/Kolkata')
  const [wakeTime, setWakeTime] = useState(user?.wake_time || '07:30')
  const [sleepTime, setSleepTime] = useState(user?.sleep_time || '23:00')
  const [channel, setChannel] = useState(user?.notification_channel || 'whatsapp')

  // Phone & Notifications
  const [capabilities, setCapabilities] = useState(null)
  const [notifications, setNotifications] = useState([])
  const [phoneInput, setPhoneInput] = useState(user?.phone_number || '')
  const [otpSent, setOtpSent] = useState(false)
  const [otpCode, setOtpCode] = useState('')

  // Calendar / App integrations
  const [integData, setIntegData] = useState(null)
  const [icsUrl, setIcsUrl] = useState('')
  const [todoistToken, setTodoistToken] = useState('')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [resettingDemo, setResettingDemo] = useState(false)

  const showBanner = (msg, type = 'success') => {
    setBanner({ msg, type })
    setTimeout(() => setBanner(null), 4500)
  }

  const loadSettingsData = useCallback(async () => {
    try {
      const [sRes, cRes, nRes, iRes] = await Promise.all([
        api.authStats().catch(() => null),
        api.notificationCapabilities().catch(() => null),
        api.notifications(20).catch(() => ({ notifications: [] })),
        api.integrations().catch(() => null),
      ])
      if (sRes) setStats(sRes)
      if (cRes) {
        setCapabilities(cRes)
        if (cRes.phone_number && !phoneInput) setPhoneInput(cRes.phone_number)
        if (cRes.notification_channel) setChannel(cRes.notification_channel)
      }
      setNotifications(nRes?.notifications || [])
      if (iRes) setIntegData(iRes)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadSettingsData()
  }, [loadSettingsData])

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const handleSaveProfile = async (e) => {
    e.preventDefault()
    try {
      await api.updateMe({
        full_name: fullName.trim(),
        timezone: timezone.trim() || 'Asia/Kolkata',
        wake_time: wakeTime,
        sleep_time: sleepTime,
        notification_channel: channel,
      })
      await refreshProfile()
      showBanner('Profile & schedule preferences saved ✓')
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleSendOtp = async (e) => {
    e.preventDefault()
    try {
      const res = await api.phoneStart(phoneInput, channel)
      if (res.otp_sent) {
        setOtpSent(true)
        showBanner(`Verification code sent to ${res.phone_e164} via ${channel.toUpperCase()}!`)
      } else {
        showBanner(res.error || 'SMS/WhatsApp credentials not configured in environment.', 'error')
      }
      loadSettingsData()
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleVerifyOtp = async (e) => {
    e.preventDefault()
    try {
      const res = await api.phoneVerify(otpCode, phoneInput)
      if (res.verified) {
        setOtpSent(false)
        setOtpCode('')
        showBanner(`Phone ${res.phone_e164} verified for alerts! ✓`)
        await refreshProfile()
        loadSettingsData()
      }
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleTestNotification = async () => {
    try {
      const res = await api.testNotification({ channel })
      if (res.external_delivered) {
        showBanner('External notification delivered successfully!')
      } else {
        const extErr = (res.results || []).find((r) => r.channel !== 'in_app')?.error
        showBanner(
          extErr ? `In-app alert saved (${channel}: ${extErr})` : 'In-app test alert logged ✓',
          extErr ? 'error' : 'success'
        )
      }
      loadSettingsData()
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleGoogleConnect = async () => {
    try {
      const res = await api.googleAuthUrl()
      if (res?.auth_url) window.open(res.auth_url, '_blank', 'noopener,noreferrer')
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleIcsConnect = async (e) => {
    e.preventDefault()
    try {
      const res = await api.icsConnect(icsUrl)
      showBanner(`Calendar synced: ${res.imported} imported, ${res.skipped_duplicates} duplicates skipped.`)
      setIcsUrl('')
      loadSettingsData()
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleIcsFile = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    const fd = new FormData()
    fd.append('file', file)
    try {
      const res = await api.icsUpload(fd)
      showBanner(`Imported ${res.imported} event(s) from ${file.name}.`)
      loadSettingsData()
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleTodoistConnect = async (e) => {
    e.preventDefault()
    try {
      const res = await api.todoistConnect(todoistToken)
      showBanner(`Todoist connected (${res.imported} task(s) imported).`)
      setTodoistToken('')
      loadSettingsData()
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const handleWebhookConnect = async (e) => {
    e.preventDefault()
    try {
      await api.webhookConnect(webhookUrl)
      showBanner('Push / webhook bridge saved ✓')
      setWebhookUrl('')
      loadSettingsData()
    } catch (err) {
      showBanner(err.message, 'error')
    }
  }

  const connectedMap = {}
  for (const it of integData?.integrations || []) connectedMap[it.provider] = it
  const feedUrl = integData?.ics_export_token
    ? `${API_BASE || window.location.origin}/api/calendar/feed.ics?token=${integData.ics_export_token}`
    : ''

  const initials = (user?.full_name || user?.email || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('')

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/70 backdrop-blur-md animate-fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-[30px] card-sunset-ideas border border-white/15 shadow-[0_28px_80px_rgba(0,0,0,0.8)] overflow-hidden relative text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="absolute top-0 left-12 right-12 h-px"
          style={{ background: 'linear-gradient(90deg, transparent, rgba(251,191,36,0.45), transparent)' }}
        />

        {/* Modal Top Header */}
        <div className="flex-none px-5 sm:px-7 pt-5 pb-4 border-b border-white/10 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {user?.avatar_url ? (
              <img
                src={user.avatar_url}
                alt={user.full_name || 'User'}
                className="w-10 h-10 rounded-full object-cover border border-amber-400/40 shadow"
              />
            ) : (
              <div className="w-10 h-10 rounded-full bg-gradient-to-br from-amber-500/25 to-orange-500/15 border border-amber-400/35 flex items-center justify-center text-sm font-bold text-amber-200">
                {initials || '◈'}
              </div>
            )}
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-medium text-white truncate">
                {user?.full_name || 'Personal Account'}
              </h2>
              <p className="text-[11px] font-mono text-neutral-400 truncate">
                {user?.email} {user?.oauth_provider ? `· ${user.oauth_provider}` : ''}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/[0.06] hover:bg-white/[0.15] text-neutral-300 hover:text-white flex items-center justify-center text-xs transition-all"
          >
            ✕
          </button>
        </div>

        {/* Rounded Pill Tabs */}
        <div className="flex-none px-5 sm:px-7 py-3 bg-black/20 border-b border-white/[0.06] flex items-center gap-1.5 overflow-x-auto scrollbar-none">
          {[
            { id: 'status', label: '📊 Productivity Status' },
            { id: 'profile', label: '👤 Edit Profile' },
            { id: 'phone', label: '📱 Phone & Alerts' },
            { id: 'calendars', label: '🔗 Calendars & Apps' },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-3.5 py-1.5 rounded-full text-xs font-medium whitespace-nowrap transition-all ${
                tab === t.id
                  ? 'bg-white/15 text-white border border-white/15 shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Feedback Banner */}
        {banner && (
          <div
            className={`mx-5 sm:mx-7 mt-3 px-4 py-2 rounded-2xl border text-xs font-mono ${
              banner.type === 'error'
                ? 'bg-rose-950/70 border-rose-500/40 text-rose-200'
                : 'bg-amber-500/15 border-amber-400/35 text-amber-100'
            }`}
          >
            {banner.msg}
          </div>
        )}

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-7 space-y-5">
          {loading ? (
            <div className="py-12 flex items-center justify-center">
              <div className="w-7 h-7 rounded-full border-2 border-white/15 border-t-amber-400 animate-spin" />
            </div>
          ) : (
            <>
              {/* ── TAB: PRODUCTIVITY STATUS ─────────────────────────────────── */}
              {tab === 'status' && (
                <div className="space-y-4">
                  <div className="rounded-[24px] p-5 bg-black/30 border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-mono uppercase tracking-wider bg-amber-500/15 border border-amber-400/30 text-amber-200">
                        ✧ Auto-Tracked Productivity Status
                      </span>
                      <h3 className="text-xl font-light text-white pt-1">
                        {stats?.status_label || 'Active Workspace'}
                      </h3>
                      <p className="text-xs text-neutral-300/85 leading-relaxed max-w-lg">
                        {stats?.insight || 'Chrona updates your productivity status automatically as you schedule, adapt, and finish tasks in Chat.'}
                      </p>
                    </div>

                    <div className="flex-shrink-0 w-24 h-24 rounded-full bg-[#1e1c18] border-2 border-amber-400/45 flex flex-col items-center justify-center shadow-[0_0_24px_rgba(245,158,11,0.2)] mx-auto sm:mx-0">
                      <span className="text-2xl font-mono font-bold text-white">
                        {stats?.productivity_score ?? 0}%
                      </span>
                      <span className="text-[9px] font-mono uppercase text-amber-300">Score</span>
                    </div>
                  </div>

                  {/* 4 Key Metrics Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div className="rounded-2xl p-4 bg-black/30 border border-white/10">
                      <p className="text-[10px] font-mono uppercase text-neutral-400">Completed</p>
                      <p className="text-2xl font-mono font-bold text-emerald-300 mt-1">
                        {stats?.completed_tasks ?? 0}
                      </p>
                      <p className="text-[10px] text-neutral-400 mt-0.5">of {stats?.total_tasks ?? 0} total</p>
                    </div>

                    <div className="rounded-2xl p-4 bg-black/30 border border-white/10">
                      <p className="text-[10px] font-mono uppercase text-neutral-400">Rescheduled</p>
                      <p className="text-2xl font-mono font-bold text-amber-300 mt-1">
                        {stats?.rescheduled_count ?? 0}
                      </p>
                      <p className="text-[10px] text-neutral-400 mt-0.5">Auto-adapted</p>
                    </div>

                    <div className="rounded-2xl p-4 bg-black/30 border border-white/10">
                      <p className="text-[10px] font-mono uppercase text-neutral-400">Missed / Deferred</p>
                      <p className="text-2xl font-mono font-bold text-rose-300 mt-1">
                        {stats?.missed_tasks ?? 0}
                      </p>
                      <p className="text-[10px] text-neutral-400 mt-0.5">Fix via Chat AI</p>
                    </div>

                    <div className="rounded-2xl p-4 bg-black/30 border border-white/10">
                      <p className="text-[10px] font-mono uppercase text-neutral-400">Rescheduled → Done</p>
                      <p className="text-2xl font-mono font-bold text-sky-300 mt-1">
                        {stats?.rescheduled_completed_count ?? 0}
                      </p>
                      <p className="text-[10px] text-neutral-400 mt-0.5">Recovered wins</p>
                    </div>
                  </div>

                  {/* Rescheduled & Completed Tasks List */}
                  <div className="rounded-[24px] p-4 bg-black/30 border border-white/10 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <h4 className="text-xs font-semibold text-white uppercase tracking-wider font-mono">
                        ✓ Rescheduled Tasks Completed Successfully
                      </h4>
                      <span className="text-[10px] font-mono text-emerald-300">
                        {stats?.rescheduled_completed_count ?? 0} completed
                      </span>
                    </div>
                    {stats?.rescheduled_completed_tasks?.length > 0 ? (
                      <div className="space-y-1.5">
                        {stats.rescheduled_completed_tasks.map((rt, idx) => (
                          <div key={rt.id || idx} className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-emerald-200 truncate">✓ {rt.title}</p>
                              {rt.note && <p className="text-[10px] text-neutral-400 truncate">{rt.note}</p>}
                            </div>
                            {rt.completed_at && (
                              <span className="text-[10px] font-mono text-neutral-400 flex-shrink-0">
                                {dayjs(rt.completed_at).format('MMM D, h:mm A')}
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs font-mono text-neutral-400">
                        No rescheduled tasks finished yet — once Chrona moves a conflicting task and you mark it done, it appears here.
                      </p>
                    )}
                  </div>

                  {/* Recent Adaptive Repairs */}
                  {stats?.recent_reschedules?.length > 0 && (
                    <div className="rounded-[24px] p-4 bg-black/30 border border-white/10 space-y-2">
                      <h4 className="text-xs font-semibold text-white uppercase tracking-wider font-mono">
                        ⚡ Recent Chat Adaptive Repairs
                      </h4>
                      {stats.recent_reschedules.map((log, i) => (
                        <div key={log.id || i} className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10 space-y-0.5">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-medium text-amber-200">{log.disruption_title}</span>
                            <span className="text-[10px] font-mono text-neutral-500">
                              {dayjs(log.created_at).format('MMM D, h:mm A')}
                            </span>
                          </div>
                          <p className="text-[11px] text-neutral-300">{log.explanation}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* ── TAB: EDIT PROFILE ────────────────────────────────────────── */}
              {tab === 'profile' && (
                <form onSubmit={handleSaveProfile} className="space-y-4">
                  <div className="rounded-[24px] p-5 bg-black/30 border border-white/10 space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Full Name</label>
                        <input
                          type="text"
                          value={fullName}
                          onChange={(e) => setFullName(e.target.value)}
                          placeholder="Your name"
                          className="w-full px-3.5 py-2.5 rounded-2xl bg-black/40 border border-white/15 text-xs text-white focus:outline-none focus:border-amber-400/50"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Timezone</label>
                        <input
                          type="text"
                          value={timezone}
                          onChange={(e) => setTimezone(e.target.value)}
                          placeholder="Asia/Kolkata"
                          className="w-full px-3.5 py-2.5 rounded-2xl bg-black/40 border border-white/15 text-xs font-mono text-white focus:outline-none focus:border-amber-400/50"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3.5">
                      <div>
                        <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Wake Time</label>
                        <input
                          type="time"
                          value={wakeTime}
                          onChange={(e) => setWakeTime(e.target.value)}
                          className="w-full px-3.5 py-2.5 rounded-2xl bg-black/40 border border-white/15 text-xs font-mono text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1">Sleep Time</label>
                        <input
                          type="time"
                          value={sleepTime}
                          onChange={(e) => setSleepTime(e.target.value)}
                          className="w-full px-3.5 py-2.5 rounded-2xl bg-black/40 border border-white/15 text-xs font-mono text-white"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-[10px] font-mono uppercase text-neutral-400 mb-1.5">Preferred Notification Channel</label>
                      <div className="flex gap-2">
                        {['whatsapp', 'sms'].map((ch) => (
                          <button
                            key={ch}
                            type="button"
                            onClick={() => setChannel(ch)}
                            className={`px-4 py-1.5 rounded-full text-xs font-medium uppercase transition-all ${
                              channel === ch
                                ? 'bg-white/15 border border-white/25 text-white'
                                : 'bg-black/30 border border-white/10 text-neutral-400'
                            }`}
                          >
                            {ch}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="submit"
                        className="px-6 py-2.5 rounded-full text-xs font-semibold bg-[#1e1c19] hover:bg-[#2b2723] border border-amber-400/40 text-amber-100 shadow transition-all"
                      >
                        Save Profile Changes
                      </button>

                      {(user?.is_demo_workspace || ['demo@chrona.app', 'fatedneo@gmail.com'].includes(String(user?.email || '').toLowerCase())) && (
                        <button
                          type="button"
                          disabled={resettingDemo}
                          onClick={async () => {
                            setResettingDemo(true)
                            try {
                              const res = await api.resetDemo()
                              await loadSettingsData()
                              window.dispatchEvent(new CustomEvent('chrona-schedule-updated'))
                              showBanner(`Demo workspace restored (${res.series_count} series · ${res.projected_90_day_count} 90-day occurrences)`)
                            } catch (err) {
                              showBanner(err.message || 'Could not reset demo workspace', 'error')
                            } finally {
                              setResettingDemo(false)
                            }
                          }}
                          className="px-5 py-2.5 rounded-full text-xs font-semibold bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/35 text-sky-100 transition-all disabled:opacity-50"
                        >
                          {resettingDemo ? 'Restoring 90-Day Demo...' : '↻ Reset 90-Day Demo Schedule'}
                        </button>
                      )}
                    </div>
                  </div>
                </form>
              )}

              {/* ── TAB: PHONE & NOTIFICATIONS ───────────────────────────────── */}
              {tab === 'phone' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="rounded-[24px] p-5 bg-black/30 border border-white/10 space-y-3.5">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold text-white">Connect Phone Number</h3>
                      <span className={`text-[10px] font-mono px-2.5 py-0.5 rounded-full border ${
                        capabilities?.phone_verified
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                          : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                      }`}>
                        {capabilities?.phone_verified ? 'Verified ✓' : 'Not Verified'}
                      </span>
                    </div>

                    <div className="p-2.5 rounded-2xl bg-black/35 border border-white/10 text-[11px] font-mono text-neutral-300 space-y-1">
                      <div>SMS (Twilio): {capabilities?.capabilities?.sms_configured ? '✅ Ready' : '⚠️ Needs Twilio phone number'}</div>
                      <div>WhatsApp (Twilio): {capabilities?.capabilities?.whatsapp_configured ? '✅ Sandbox Connected' : '⚠️ Missing WhatsApp keys'}</div>
                      <div>ntfy.sh Push: {connectedMap.webhook ? `✅ ${connectedMap.webhook?.config?.webhook_url || 'Connected'}` : '⚠️ Set in Calendars & Apps'}</div>
                      <div>In-App Alerts: ✅ Active</div>
                    </div>

                    <form onSubmit={handleSendOtp} className="space-y-2.5">
                      <input
                        type="tel"
                        required
                        value={phoneInput}
                        onChange={(e) => setPhoneInput(e.target.value)}
                        placeholder="+919876543210"
                        className="w-full px-3.5 py-2.5 rounded-2xl bg-black/40 border border-white/15 text-xs font-mono text-white"
                      />
                      <div className="flex items-center gap-2">
                        {['whatsapp', 'sms'].map((ch) => (
                          <button
                            key={ch}
                            type="button"
                            onClick={() => setChannel(ch)}
                            className={`px-3 py-1.5 rounded-full text-xs uppercase ${
                              channel === ch ? 'bg-white/15 text-white border border-white/25' : 'bg-black/30 text-neutral-400 border border-white/10'
                            }`}
                          >
                            {ch}
                          </button>
                        ))}
                        <button
                          type="submit"
                          className="ml-auto px-4 py-1.5 rounded-full text-xs font-medium bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-amber-100"
                        >
                          Send OTP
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
                          placeholder="6-digit code"
                          className="flex-1 px-3 py-2 rounded-2xl bg-black/40 border border-amber-400/40 text-xs font-mono text-white"
                        />
                        <button type="submit" className="px-4 py-2 rounded-full text-xs font-medium bg-emerald-500/25 border border-emerald-400/40 text-emerald-200">
                          Verify
                        </button>
                      </form>
                    )}

                    <button
                      type="button"
                      onClick={handleTestNotification}
                      className="w-full py-2 rounded-full text-xs font-medium bg-white/10 hover:bg-white/15 border border-white/15 text-white"
                    >
                      Send Test Alert
                    </button>
                  </div>

                  <div className="rounded-[24px] p-5 bg-black/30 border border-white/10 flex flex-col max-h-[340px]">
                    <div className="flex items-center justify-between mb-2.5">
                      <h3 className="text-sm font-semibold text-white">Alert Log</h3>
                      <button
                        onClick={() => api.markNotificationsRead().then(loadSettingsData)}
                        className="text-[11px] font-mono text-amber-300"
                      >
                        Mark read
                      </button>
                    </div>
                    <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                      {notifications.length === 0 ? (
                        <p className="text-xs font-mono text-neutral-400">No alerts yet.</p>
                      ) : (
                        notifications.map((n) => (
                          <div key={n.id} className="p-2.5 rounded-2xl bg-black/35 border border-white/10 space-y-0.5">
                            <div className="flex items-center justify-between gap-1">
                              <span className="text-xs font-medium text-white truncate">{n.title}</span>
                              <span className="text-[9px] font-mono text-amber-300 uppercase">{n.channel} · {n.status}</span>
                            </div>
                            <p className="text-[11px] text-neutral-300">{n.body}</p>
                            {n.error_detail && <p className="text-[10px] font-mono text-rose-300">{n.error_detail}</p>}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* ── TAB: CALENDARS & APPS ────────────────────────────────────── */}
              {tab === 'calendars' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="rounded-[24px] p-5 bg-black/30 border border-white/10 space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold text-white">Google Calendar & ICS</h3>
                      {connectedMap.google_calendar && <span className="text-[10px] font-mono text-emerald-300">Connected</span>}
                    </div>
                    <p className="text-xs text-neutral-300/80">
                      Sync external calendars without duplicates. All daily tasks & repairs happen directly inside Chrona AI Chat.
                    </p>
                    <button
                      onClick={handleGoogleConnect}
                      className="px-4 py-2 rounded-full text-xs font-medium bg-white/10 hover:bg-white/15 border border-white/15 text-white"
                    >
                      Connect Google OAuth
                    </button>
                    <form onSubmit={handleIcsConnect} className="flex gap-2 pt-1">
                      <input
                        type="url"
                        required
                        value={icsUrl}
                        onChange={(e) => setIcsUrl(e.target.value)}
                        placeholder="Secret iCal / .ics URL"
                        className="flex-1 px-3 py-2 rounded-2xl bg-black/40 border border-white/15 text-xs text-white"
                      />
                      <button type="submit" className="px-3.5 py-2 rounded-full text-xs bg-white/15 text-white">Sync</button>
                    </form>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <label className="cursor-pointer px-3 py-1.5 rounded-full text-[11px] font-mono bg-white/[0.06] border border-white/15 text-neutral-200">
                        📂 Import .ics
                        <input type="file" accept=".ics,text/calendar" className="hidden" onChange={handleIcsFile} />
                      </label>
                      <a
                        href={`${API_BASE}/api/integrations/ics/export`}
                        target="_blank"
                        rel="noreferrer"
                        className="px-3 py-1.5 rounded-full text-[11px] font-mono bg-white/[0.06] border border-white/15 text-amber-200"
                      >
                        ⬇ Export .ics
                      </a>
                    </div>
                    {feedUrl && (
                      <p className="text-[10px] font-mono text-neutral-400 break-all">
                        Feed: {feedUrl}
                      </p>
                    )}
                  </div>

                  <div className="rounded-[24px] p-5 bg-black/30 border border-white/10 space-y-3">
                    <h3 className="text-sm font-semibold text-white">Todoist & Free Push Bridges</h3>
                    <p className="text-xs text-neutral-300/80">
                      Link Todoist tasks or connect a free ntfy.sh / IFTTT webhook for instant schedule notifications.
                    </p>
                    <form onSubmit={handleTodoistConnect} className="flex gap-2">
                      <input
                        type="password"
                        required
                        value={todoistToken}
                        onChange={(e) => setTodoistToken(e.target.value)}
                        placeholder="Todoist API Token"
                        className="flex-1 px-3 py-2 rounded-2xl bg-black/40 border border-white/15 text-xs text-white"
                      />
                      <button type="submit" className="px-3.5 py-2 rounded-full text-xs bg-white/15 text-white">Link</button>
                    </form>
                    <form onSubmit={handleWebhookConnect} className="flex gap-2">
                      <input
                        type="url"
                        required
                        value={webhookUrl}
                        onChange={(e) => setWebhookUrl(e.target.value)}
                        placeholder="https://ntfy.sh/your-topic"
                        className="flex-1 px-3 py-2 rounded-2xl bg-black/40 border border-white/15 text-xs text-white"
                      />
                      <button type="submit" className="px-3.5 py-2 rounded-full text-xs bg-white/15 text-white">Save</button>
                    </form>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
