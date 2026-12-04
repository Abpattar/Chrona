import { Routes, Route, NavLink, Navigate, useLocation } from 'react-router-dom'
import { useState, useEffect, useCallback, useRef } from 'react'
import Dashboard from './pages/Dashboard'
import Chat from './pages/Chat'
import Calendar from './pages/Calendar'
import Auth from './pages/Auth'
import FocusTimerModal from './components/FocusTimerModal'
import SettingsModal from './components/SettingsModal'
import { AuthProvider, useAuth } from './context/AuthContext'
import { getSkyTheme } from './lib/theme'
import { api } from './lib/api'
import dayjs from 'dayjs'

const navLinks = [
  { to: '/dashboard', label: 'Today', icon: '◈' },
  { to: '/chat', label: 'Chrona AI', icon: '✧' },
  { to: '/calendar', label: 'Mind Map', icon: '❖' },
  { to: '/week', label: 'Week Grid', icon: '▦' },
]

function ChronaShell() {
  const { isAuthenticated, loading, user, logout, activeTimerTask, setActiveTimerTask } = useAuth()
  const [clock, setClock] = useState(dayjs())
  const [notifOpen, setNotifOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState(null) // null | 'status' | 'profile' | 'phone' | 'calendars'
  const [notifications, setNotifications] = useState([])
  const [unreadCount, setUnreadCount] = useState(0)
  const menuRef = useRef(null)

  const location = useLocation()
  const isDashboard = location.pathname === '/dashboard' || location.pathname === '/'
  const isChat = location.pathname === '/chat'
  const isMindmap = location.pathname === '/calendar'
  const skyTheme = getSkyTheme(clock.hour())

  useEffect(() => {
    const timer = setInterval(() => setClock(dayjs()), 10000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    const onDocClick = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setProfileOpen(false)
        setNotifOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  const fetchNotifs = useCallback(async () => {
    if (!isAuthenticated) return
    try {
      const res = await api.notifications(12)
      setNotifications(res.notifications || [])
      setUnreadCount(res.unread_count || 0)
    } catch {}
  }, [isAuthenticated])

  useEffect(() => {
    fetchNotifs()
    if (!isAuthenticated) return
    api.checkReminders().then((r) => { if (r?.triggered_count > 0) fetchNotifs() }).catch(() => {})
    const id = setInterval(fetchNotifs, 25000)
    const remId = setInterval(() => {
      api.checkReminders().then((r) => { if (r?.triggered_count > 0) fetchNotifs() }).catch(() => {})
    }, 90000)
    return () => {
      clearInterval(id)
      clearInterval(remId)
    }
  }, [fetchNotifs, isAuthenticated])

  const handleOpenNotifs = async () => {
    const next = !notifOpen
    setProfileOpen(false)
    setNotifOpen(next)
    if (next && unreadCount > 0) {
      try {
        await api.markNotificationsRead()
        setUnreadCount(0)
      } catch {}
    }
  }

  const openSettings = (tabId) => {
    setProfileOpen(false)
    setNotifOpen(false)
    setSettingsTab(tabId)
  }

  const rootBgClass = !isAuthenticated
    ? `${skyTheme.bgClass} sky-transition text-slate-100`
    : isDashboard
    ? `${skyTheme.bgClass} sky-transition text-slate-100`
    : isChat
    ? 'bg-copilot-daylight text-slate-800'
    : isMindmap
    ? 'bg-mindmap-canvas text-slate-100'
    : 'bg-week-canvas text-slate-100'

  const initials = (user?.full_name || user?.email || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('')

  return (
    <div
      className={`relative flex flex-col h-screen h-dvh overflow-hidden select-none transition-colors duration-700 ${rootBgClass}`}
    >
      {/* ── Sleek Ultra-Glass Header Bar Over Seamless Screen Background ─── */}
      <header className="flex-none z-40 h-13 sm:h-14 bg-black/10 backdrop-blur-md border-b border-white/[0.05] px-4 sm:px-8 shadow-xs">
        <div className="relative w-full h-full flex items-center justify-between gap-2 sm:gap-4">

          {/* Brand Crest */}
          <NavLink to="/dashboard" className="flex items-center gap-2 sm:gap-2.5 flex-shrink-0 group z-10">
            <div className="w-8 h-8 rounded-full bg-gradient-to-br from-[#2a2620] to-[#141311] border border-white/15 flex items-center justify-center text-xs sm:text-sm font-bold text-white shadow-md group-hover:scale-105 transition-transform">
              ◈
            </div>
            <span className="text-sm sm:text-base font-semibold tracking-wider text-white uppercase leading-none font-sans">
              CHRONA
            </span>
          </NavLink>

          {/* Clean 4-Tab Nav — Centered cleanly like origin/UI */}
          {isAuthenticated && (
            <nav className="sm:absolute sm:left-1/2 sm:-translate-x-1/2 flex items-center bg-[#1e1c18]/85 p-1 rounded-full border border-white/10 shadow-inner backdrop-blur-xl z-20">
              {navLinks.map((link) => (
                <NavLink
                  key={link.to}
                  to={link.to}
                  className={({ isActive }) =>
                    `flex items-center gap-1.5 px-3 sm:px-4 py-1 sm:py-1.5 rounded-full text-xs font-medium tracking-wide transition-all whitespace-nowrap ${
                      isActive
                        ? 'bg-white/15 text-white shadow-sm border border-white/15'
                        : 'text-neutral-400 hover:text-white'
                    }`
                  }
                >
                  <span className="text-xs text-neutral-300">{link.icon}</span>
                  <span className="text-[11px] sm:text-xs leading-none hidden md:inline">
                    {link.label}
                  </span>
                </NavLink>
              ))}
            </nav>
          )}

          {/* Right Live Clock, Notifications & Profile Dropdown */}
          <div ref={menuRef} className="flex items-center gap-2 sm:gap-2.5 flex-shrink-0 z-30 relative">
            {/* Digital Clock Widget */}
            <div className="hidden sm:flex items-center gap-2 px-3 py-1 rounded-full bg-[#121419]/90 border border-white/10 shadow-inner backdrop-blur-xl font-mono">
              <div className="hidden xl:flex items-center gap-1.5 text-[10px] text-neutral-400 font-semibold tracking-wider uppercase">
                <span className="text-neutral-400 text-xs">▦</span>
                <span>{clock.format('ddd, MMM D')}</span>
                <span className="text-neutral-600 text-xs ml-0.5">|</span>
              </div>
              <div className="flex items-center gap-0.5 text-xs font-bold tracking-widest text-white">
                <span>{clock.format('hh')}</span>
                <span className="animate-pulse text-amber-400 font-bold">:</span>
                <span>{clock.format('mm')}</span>
                <span className="text-[9px] text-amber-300 ml-1 font-medium">{clock.format('A')}</span>
              </div>
            </div>

            {isAuthenticated ? (
              <>
                <button
                  onClick={handleOpenNotifs}
                  title="Notifications"
                  className="relative w-8 h-8 rounded-full bg-[#121419]/90 border border-white/10 hover:border-amber-400/40 text-xs text-neutral-200 flex items-center justify-center transition-all backdrop-blur-xl"
                >
                  <span>🔔</span>
                  {unreadCount > 0 && (
                    <span className="absolute -top-1 -right-1 px-1 min-w-[16px] h-4 rounded-full bg-amber-400 text-[#141210] text-[9px] font-bold flex items-center justify-center shadow">
                      {unreadCount}
                    </span>
                  )}
                </button>

                {/* Profile Icon Pill Button */}
                <button
                  onClick={() => { setNotifOpen(false); setProfileOpen((o) => !o) }}
                  title={user?.full_name || user?.email || 'Account'}
                  className="pl-1 pr-2.5 py-1 rounded-full bg-[#1b1916]/90 hover:bg-[#27231e] border border-white/15 text-xs text-white transition-all backdrop-blur-xl flex items-center gap-2 shadow"
                >
                  {user?.avatar_url ? (
                    <img
                      src={user.avatar_url}
                      alt={user?.full_name || 'Profile'}
                      className="w-6 h-6 rounded-full object-cover border border-amber-400/40"
                    />
                  ) : (
                    <div className="w-6 h-6 rounded-full bg-gradient-to-br from-amber-500/30 to-orange-500/20 border border-amber-400/40 flex items-center justify-center text-[10px] font-bold text-amber-200">
                      {initials || '◈'}
                    </div>
                  )}
                  <span className="hidden sm:inline text-[11px] font-medium max-w-[96px] truncate">
                    {(user?.full_name || user?.email || 'Account').split('@')[0]}
                  </span>
                  <span className="text-[9px] text-neutral-400">▾</span>
                </button>

                {/* Profile Dropdown Popover */}
                {profileOpen && (
                  <div className="absolute right-0 top-11 w-64 rounded-[24px] p-3 bg-[#161412]/95 border border-white/15 shadow-2xl backdrop-blur-2xl z-50 space-y-1.5 text-slate-100 animate-fade-in">
                    <div className="px-2.5 py-2 border-b border-white/10">
                      <p className="text-xs font-semibold text-white truncate">
                        {user?.full_name || 'Chrona Account'}
                      </p>
                      <p className="text-[10px] font-mono text-neutral-400 truncate">
                        {user?.email}
                      </p>
                    </div>

                    <button
                      onClick={() => openSettings('status')}
                      className="w-full px-3 py-2 rounded-2xl text-left text-xs text-neutral-200 hover:bg-white/10 hover:text-white transition-all flex items-center gap-2.5"
                    >
                      <span>📊</span>
                      <span>View Status & Insights</span>
                    </button>

                    <button
                      onClick={() => openSettings('profile')}
                      className="w-full px-3 py-2 rounded-2xl text-left text-xs text-neutral-200 hover:bg-white/10 hover:text-white transition-all flex items-center gap-2.5"
                    >
                      <span>👤</span>
                      <span>Edit Profile</span>
                    </button>

                    <button
                      onClick={() => openSettings('phone')}
                      className="w-full px-3 py-2 rounded-2xl text-left text-xs text-neutral-200 hover:bg-white/10 hover:text-white transition-all flex items-center gap-2.5"
                    >
                      <span>📱</span>
                      <span>Phone Notifications</span>
                    </button>

                    <button
                      onClick={() => openSettings('calendars')}
                      className="w-full px-3 py-2 rounded-2xl text-left text-xs text-neutral-200 hover:bg-white/10 hover:text-white transition-all flex items-center gap-2.5"
                    >
                      <span>⚙️</span>
                      <span>Settings & Calendars</span>
                    </button>

                    <div className="pt-1 border-t border-white/10">
                      <button
                        onClick={() => { setProfileOpen(false); logout() }}
                        className="w-full px-3 py-2 rounded-2xl text-left text-xs text-rose-300 hover:bg-rose-500/15 hover:text-rose-200 transition-all flex items-center gap-2.5"
                      >
                        <span>↪</span>
                        <span>Sign Out</span>
                      </button>
                    </div>
                  </div>
                )}

                {notifOpen && (
                  <div className="absolute right-0 top-11 w-80 max-h-96 overflow-y-auto rounded-[24px] p-3.5 bg-[#161513]/95 border border-white/15 shadow-2xl backdrop-blur-2xl z-50 space-y-2 text-slate-100 animate-fade-in">
                    <div className="flex items-center justify-between px-1 pb-1.5 border-b border-white/10">
                      <span className="text-xs font-semibold tracking-wide text-white">Chrona Alerts</span>
                      <button onClick={() => setNotifOpen(false)} className="text-xs text-neutral-400 hover:text-white">✕</button>
                    </div>
                    {notifications.length === 0 ? (
                      <p className="text-[11px] font-mono text-neutral-400 p-2">No alerts yet.</p>
                    ) : (
                      notifications.map((n) => (
                        <div key={n.id} className="p-2.5 rounded-xl bg-white/[0.04] border border-white/10 space-y-0.5">
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[11px] font-semibold text-amber-200 truncate">{n.title}</span>
                            <span className="text-[9px] font-mono text-neutral-400 uppercase">{n.channel}</span>
                          </div>
                          <p className="text-[11px] text-neutral-300 leading-snug">{n.body}</p>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#1b1916]/80 border border-white/10">
                <div className="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)] animate-pulse" />
                <span className="text-[10px] font-mono tracking-wider text-emerald-400 uppercase hidden sm:inline font-semibold">
                  Online
                </span>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* ── Screen-Fit Main Viewport ─────────────────────────────────────────── */}
      <main className="flex-1 flex flex-col overflow-hidden relative z-10 w-full min-h-0">
        {loading ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="w-8 h-8 rounded-full border-2 border-amber-500/30 border-t-amber-400 animate-spin" />
          </div>
        ) : !isAuthenticated ? (
          <Auth />
        ) : (
          <Routes>
            <Route path="/" element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/chat" element={<Chat />} />
            <Route path="/calendar" element={<Calendar initialView="mindmap" />} />
            <Route path="/week" element={<Calendar initialView="timeline" />} />

            {/* Redirect legacy/removed routes */}
            <Route path="/integrations" element={<Navigate to="/dashboard" replace />} />
            <Route path="/tasks" element={<Navigate to="/dashboard" replace />} />
            <Route path="/priority" element={<Navigate to="/dashboard" replace />} />
            <Route path="/mindmap" element={<Navigate to="/calendar" replace />} />
            <Route path="/upload" element={<Navigate to="/chat" replace />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        )}
      </main>

      {settingsTab && (
        <SettingsModal
          initialTab={settingsTab}
          onClose={() => setSettingsTab(null)}
        />
      )}

      {activeTimerTask && (
        <FocusTimerModal
          task={activeTimerTask}
          onClose={() => setActiveTimerTask(null)}
          onCompleted={() => window.dispatchEvent(new CustomEvent('chrona-schedule-updated'))}
        />
      )}
    </div>
  )
}

export default function App() {
  return (
    <AuthProvider>
      <ChronaShell />
    </AuthProvider>
  )
}
