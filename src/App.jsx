import { Routes, Route, NavLink, Navigate } from 'react-router-dom'
import { useState, useEffect, useCallback } from 'react'
import Dashboard from './pages/Dashboard'
import Chat from './pages/Chat'
import Calendar from './pages/Calendar'
import Integrations from './pages/Integrations'
import Auth from './pages/Auth'
import ParticleBackground from './components/ParticleBackground'
import FocusTimerModal from './components/FocusTimerModal'
import { AuthProvider, useAuth } from './context/AuthContext'
import { api } from './lib/api'
import dayjs from 'dayjs'

const navLinks = [
  { to: '/dashboard', label: 'Today', icon: '◈' },
  { to: '/chat', label: 'Chrona AI', icon: '✧' },
  { to: '/calendar', label: 'Mind Map', icon: '🗺️' },
  { to: '/week', label: 'Week Grid', icon: '📅' },
  { to: '/integrations', label: 'Connect', icon: '🔗' },
]

function ChronaShell() {
  const { isAuthenticated, loading, user, logout, activeTimerTask, setActiveTimerTask } = useAuth()
  const [clock, setClock] = useState(dayjs())
  const [notifOpen, setNotifOpen] = useState(false)
  const [notifications, setNotifications] = useState([])
  const [unreadCount, setUnreadCount] = useState(0)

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

  return (
    <div className="relative flex flex-col h-screen h-dvh overflow-hidden bg-[#05070c] text-[#cbd5e1] select-none">
      <ParticleBackground />

      {/* ── ONLY SINGLE ROW: Sleek Unified Top Menu Bar ──────────────────────── */}
      <header className="flex-none z-40 h-13 sm:h-14 bg-[#080c16]/90 backdrop-blur-xl border-b border-slate-800/80 px-3 sm:px-6 shadow-[0_4px_20px_rgba(0,0,0,0.5)]">
        <div className="max-w-6xl mx-auto h-full flex items-center justify-between gap-2 sm:gap-4">
          <NavLink to="/dashboard" className="flex items-center gap-2 sm:gap-2.5 flex-shrink-0">
            <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-lg sm:rounded-xl bg-gradient-to-br from-[#121b2d] to-[#0a101b] border border-cyan-500/30 flex items-center justify-center text-xs sm:text-sm font-bold text-cyan-300 shadow-[0_0_12px_rgba(56,189,248,0.25)]">
              ◈
            </div>
            <span className="text-sm sm:text-base font-bold tracking-widest text-white uppercase font-cinzel leading-tight">
              CHRONA
            </span>
          </NavLink>

          {isAuthenticated && (
            <nav className="flex items-center bg-[#0b0f1a]/90 p-0.5 sm:p-1 rounded-xl sm:rounded-2xl border border-slate-800 shadow-inner overflow-x-auto">
              {navLinks.map((link) => (
                <NavLink
                  key={link.to}
                  to={link.to}
                  className={({ isActive }) =>
                    `flex items-center gap-1.5 px-2 sm:px-3 py-1 sm:py-1.5 rounded-lg sm:rounded-xl text-xs font-semibold tracking-wide transition-all whitespace-nowrap ${
                      isActive
                        ? 'bg-gradient-to-b from-[#182338] to-[#111929] text-white border border-cyan-500/30 shadow-[0_0_12px_rgba(56,189,248,0.2)]'
                        : 'text-slate-400 hover:text-slate-200'
                    }`
                  }
                >
                  <span className="text-xs text-cyan-400/90">{link.icon}</span>
                  <span className="text-[11px] sm:text-xs leading-none">{link.label}</span>
                </NavLink>
              ))}
            </nav>
          )}

          {/* Right Live Time, Notifications & User Pill */}
          <div className="flex items-center gap-2 sm:gap-3 flex-shrink-0 relative">
            <span className="hidden lg:inline text-xs font-mono text-slate-400">
              {clock.format('ddd · h:mm A')}
            </span>

            {isAuthenticated ? (
              <>
                <button
                  onClick={handleOpenNotifs}
                  title="Notifications"
                  className="relative p-1.5 rounded-lg bg-[#0b0f1a] border border-slate-800 hover:border-cyan-500/40 text-xs text-slate-300 transition-all"
                >
                  <span>🔔</span>
                  {unreadCount > 0 && (
                    <span className="absolute -top-1 -right-1 px-1 min-w-[16px] h-4 rounded-full bg-cyan-500 text-[#05070c] text-[9px] font-bold flex items-center justify-center">
                      {unreadCount}
                    </span>
                  )}
                </button>

                <button
                  onClick={logout}
                  title={`Signed in as ${user?.email || 'User'} — Click to sign out`}
                  className="px-2.5 py-1 rounded-lg bg-[#0b0f1a] hover:bg-rose-950/40 border border-slate-800 hover:border-rose-500/40 text-[10px] sm:text-[11px] font-mono text-slate-300 hover:text-rose-200 transition-all"
                >
                  {(user?.full_name || user?.email || 'Account').split('@')[0].slice(0, 14)} · Out
                </button>

                {notifOpen && (
                  <div className="absolute right-0 top-11 w-80 max-h-96 overflow-y-auto rounded-2xl p-3 bg-[#0b101d]/95 border border-slate-700/80 shadow-2xl backdrop-blur-xl z-50 space-y-2">
                    <div className="flex items-center justify-between px-1 pb-1 border-b border-slate-800">
                      <span className="text-xs font-bold text-slate-200">Chrona Alerts</span>
                      <button onClick={() => setNotifOpen(false)} className="text-xs text-slate-400 hover:text-white">✕</button>
                    </div>
                    {notifications.length === 0 ? (
                      <p className="text-[11px] font-mono text-slate-500 p-2">No alerts yet.</p>
                    ) : (
                      notifications.map((n) => (
                        <div key={n.id} className="p-2.5 rounded-xl bg-[#070a12] border border-slate-800 space-y-0.5">
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-[11px] font-semibold text-cyan-200 truncate">{n.title}</span>
                            <span className="text-[9px] font-mono text-slate-500 uppercase">{n.channel}</span>
                          </div>
                          <p className="text-[11px] text-slate-400 leading-snug">{n.body}</p>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="flex items-center gap-1.5">
                <div className="w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)] animate-pulse" />
                <span className="text-[9px] font-mono tracking-wider text-emerald-400 uppercase hidden sm:inline">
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
            <div className="w-8 h-8 rounded-full border-2 border-slate-700 border-t-cyan-400 animate-spin" />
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
