import { Routes, Route, NavLink, Navigate, useLocation } from 'react-router-dom'
import { useState, useEffect, useCallback } from 'react'
import Dashboard from './pages/Dashboard'
import Chat from './pages/Chat'
import Calendar from './pages/Calendar'
import Integrations from './pages/Integrations'
import Auth from './pages/Auth'
import FocusTimerModal from './components/FocusTimerModal'
import { AuthProvider, useAuth } from './context/AuthContext'
import { getSkyTheme } from './lib/theme'
import { api } from './lib/api'
import dayjs from 'dayjs'

const navLinks = [
  { to: '/dashboard', label: 'Today', icon: '◈' },
  { to: '/chat', label: 'Chrona AI', icon: '✧' },
  { to: '/calendar', label: 'Mind Map', icon: '❖' },
  { to: '/week', label: 'Week Grid', icon: '▦' },
  { to: '/integrations', label: 'Connect', icon: '⊶' },
]

function ChronaShell() {
  const { isAuthenticated, loading, user, logout, activeTimerTask, setActiveTimerTask } = useAuth()
  const [clock, setClock] = useState(dayjs())
  const [notifOpen, setNotifOpen] = useState(false)
  const [notifications, setNotifications] = useState([])
  const [unreadCount, setUnreadCount] = useState(0)

  const location = useLocation()
  const isDashboard = location.pathname === '/dashboard' || location.pathname === '/'
  const isChat = location.pathname === '/chat'
  const isMindmap = location.pathname === '/calendar'
  const skyTheme = getSkyTheme(clock.hour())

  useEffect(() => {
    const timer = setInterval(() => setClock(dayjs()), 10000)
    return () => clearInterval(timer)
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
    const id = setInterval(fetchNotifs, 20000)
    return () => clearInterval(id)
  }, [fetchNotifs, isAuthenticated])

  const handleOpenNotifs = async () => {
    const next = !notifOpen
    setNotifOpen(next)
    if (next && unreadCount > 0) {
      try {
        await api.markNotificationsRead()
        setUnreadCount(0)
      } catch {}
    }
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

          {/* Clean Menu Bar Links — Centered across all authenticated views */}
          {isAuthenticated && (
            <nav className="sm:absolute sm:left-1/2 sm:-translate-x-1/2 flex items-center bg-[#1e1c18]/85 p-1 rounded-full border border-white/10 shadow-inner backdrop-blur-xl z-20 overflow-x-auto max-w-[55vw] sm:max-w-none scrollbar-none">
              {navLinks.map((link) => (
                <NavLink
                  key={link.to}
                  to={link.to}
                  className={({ isActive }) =>
                    `flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-full text-xs font-medium tracking-wide transition-all whitespace-nowrap ${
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

          {/* Right Live Clock, Alerts & Account Pill */}
          <div className="flex items-center gap-2 sm:gap-2.5 flex-shrink-0 z-10 relative">
            {/* Digital Clock Style Widget */}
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

                <button
                  onClick={logout}
                  title={`Signed in as ${user?.full_name || user?.email || 'User'}${user?.oauth_provider ? ` (${user.oauth_provider})` : ''} — Click to sign out`}
                  className="pl-1.5 pr-3 py-1 rounded-full bg-[#1b1916]/85 hover:bg-rose-950/60 border border-white/10 hover:border-rose-400/40 text-[10px] sm:text-[11px] font-mono text-neutral-200 hover:text-rose-200 transition-all backdrop-blur-xl flex items-center gap-1.5"
                >
                  {user?.avatar_url ? (
                    <img
                      src={user.avatar_url}
                      alt={user?.full_name || 'Avatar'}
                      className="w-4 h-4 rounded-full object-cover border border-white/25"
                    />
                  ) : (
                    <span className="w-1.5 h-1.5 ml-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]" />
                  )}
                  <span>{(user?.full_name || user?.email || 'Account').split('@')[0].slice(0, 14)} · Out</span>
                </button>

                {notifOpen && (
                  <div className="absolute right-0 top-11 w-80 max-h-96 overflow-y-auto rounded-2xl p-3.5 bg-[#161513]/95 border border-white/15 shadow-2xl backdrop-blur-2xl z-50 space-y-2 text-slate-100">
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
            <Route path="/integrations" element={<Integrations />} />

            {/* Redirect legacy routes */}
            <Route path="/tasks" element={<Navigate to="/dashboard" replace />} />
            <Route path="/priority" element={<Navigate to="/dashboard" replace />} />
            <Route path="/mindmap" element={<Navigate to="/calendar" replace />} />
            <Route path="/upload" element={<Navigate to="/chat" replace />} />
            <Route path="*" element={<Navigate to="/dashboard" replace />} />
          </Routes>
        )}
      </main>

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
