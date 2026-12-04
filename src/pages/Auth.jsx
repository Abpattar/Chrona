import { useState, useEffect } from 'react'
import { useAuth } from '../context/AuthContext'
import { getSkyTheme } from '../lib/theme'
import { api } from '../lib/api'
import dayjs from 'dayjs'

const SOCIAL_BUTTONS = [
  {
    id: 'google',
    label: 'Google',
    icon: (
      <svg className="w-4 h-4" viewBox="0 0 24 24">
        <path fill="#EA4335" d="M12 10.2v3.9h5.5c-.24 1.25-.96 2.31-2.04 3.02l3.3 2.56c1.92-1.77 3.04-4.38 3.04-7.48 0-.72-.06-1.41-.19-2.08H12z" />
        <path fill="#34A853" d="M12 22c2.7 0 4.96-.9 6.62-2.42l-3.3-2.56c-.9.61-2.05.98-3.32.98-2.55 0-4.71-1.72-5.48-4.04H3.1v2.63C4.75 19.86 8.11 22 12 22z" />
        <path fill="#4A90E2" d="M6.52 13.96A5.95 5.95 0 0 1 6.2 12c0-.68.12-1.34.32-1.96V7.41H3.1A9.97 9.97 0 0 0 2 12c0 1.61.39 3.13 1.1 4.59l3.42-2.63z" />
        <path fill="#FBBC05" d="M12 6.02c1.47 0 2.79.51 3.83 1.5l2.87-2.87C16.95 3.03 14.7 2 12 2 8.11 2 4.75 4.14 3.1 7.41l3.42 2.63C7.29 7.72 9.45 6.02 12 6.02z" />
      </svg>
    ),
  },
  {
    id: 'github',
    label: 'GitHub',
    icon: (
      <svg className="w-4 h-4 fill-current text-white" viewBox="0 0 24 24">
        <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.57.11.78-.25.78-.55v-2.13c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.27-1.68-1.27-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.02 1.76 2.68 1.25 3.33.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.59.24 2.76.12 3.05.74.8 1.18 1.83 1.18 3.09 0 4.42-2.7 5.39-5.27 5.68.41.36.79 1.06.79 2.14v3.17c0 .3.21.66.79.55A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
      </svg>
    ),
  },
  {
    id: 'facebook',
    label: 'Facebook',
    icon: (
      <svg className="w-4 h-4 fill-[#1877F2]" viewBox="0 0 24 24">
        <path d="M22.68 0H1.32C.59 0 0 .59 0 1.32v21.36C0 23.41.59 24 1.32 24h11.5v-9.29H9.69v-3.62h3.13V8.41c0-3.1 1.89-4.79 4.66-4.79 1.32 0 2.46.1 2.79.14v3.24h-1.92c-1.5 0-1.79.71-1.79 1.76v2.31h3.59l-.47 3.62h-3.12V24h6.12c.73 0 1.32-.59 1.32-1.32V1.32C24 .59 23.41 0 22.68 0z" />
      </svg>
    ),
  },
]

export default function Auth() {
  const { login, signup, guestLogin, startOAuth } = useAuth()
  const [mode, setMode] = useState('login') // 'login' | 'signup'
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [fullName, setFullName] = useState('')
  const [loading, setLoading] = useState(false)
  const [oauthLoading, setOauthLoading] = useState(null)
  const [error, setError] = useState(null)
  const [providerMeta, setProviderMeta] = useState({})

  const skyTheme = getSkyTheme(dayjs().hour())

  useEffect(() => {
    api.authProviders()
      .then((res) => {
        const map = {}
        for (const p of res?.providers || []) map[p.id] = p
        map._callback = res?.supabase_callback_url || ''
        setProviderMeta(map)
      })
      .catch(() => {})
  }, [])

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError(null)
    setLoading(true)
    try {
      if (mode === 'signup') {
        await signup(email, password, fullName)
      } else {
        await login(email, password)
      }
    } catch (err) {
      setError(err.message || 'Authentication failed')
    } finally {
      setLoading(false)
    }
  }

  const handleOAuthClick = async (providerId) => {
    setError(null)
    setOauthLoading(providerId)
    try {
      await startOAuth(providerId)
    } catch (err) {
      setError(err.message)
      setOauthLoading(null)
    }
  }

  const handleGuestAccess = async () => {
    setError(null)
    setOauthLoading('guest')
    try {
      await guestLogin(fullName)
    } catch (err) {
      setError(err.message || 'Could not start instant workspace')
      setOauthLoading(null)
    }
  }

  return (
    <div className="flex-1 flex items-center justify-center p-4 relative z-10 overflow-y-auto">
      {/* Subtle Sky Horizon Atmosphere */}
      <div className="absolute inset-0 pointer-events-none -z-10 overflow-hidden">
        <div className={`absolute -bottom-16 inset-x-0 h-[280px] bg-gradient-to-t ${skyTheme.horizonGlow} blur-3xl opacity-75 animate-warm-breath`} />
        <div className={`absolute -bottom-6 left-1/4 w-[440px] h-[200px] rounded-full ${skyTheme.orbLeft} blur-3xl opacity-50`} />
        <div className={`absolute -bottom-6 right-1/4 w-[460px] h-[200px] rounded-full ${skyTheme.orbRight} blur-3xl opacity-50`} />
      </div>

      <div className="w-full max-w-md rounded-[28px] p-6 sm:p-7 card-sunset-ideas border border-white/15 backdrop-blur-2xl shadow-[0_24px_70px_rgba(0,0,0,0.65)] relative overflow-hidden my-auto">
        <div
          className="absolute top-0 left-10 right-10 h-px"
          style={{ background: 'linear-gradient(90deg, transparent, rgba(251,191,36,0.45), transparent)' }}
        />

        {/* Brand Crest */}
        <div className="text-center mb-5">
          <div className="w-11 h-11 mx-auto rounded-full bg-gradient-to-br from-[#2a2620] to-[#141311] border border-white/15 flex items-center justify-center text-lg font-bold text-white shadow-lg mb-2.5">
            ◈
          </div>
          <h1 className="text-xl font-light tracking-widest text-white uppercase">CHRONA</h1>
          <p className="text-[11px] font-mono text-neutral-300/80 mt-0.5">
            Adaptive AI Time Copilot · Auto-Sync Name & Profile
          </p>
        </div>

        {/* One-Click Social Login (Google, GitHub, Facebook) */}
        <div className="space-y-2 mb-4">
          <div className="grid grid-cols-3 gap-2">
            {SOCIAL_BUTTONS.map((btn) => {
              const info = providerMeta[btn.id]
              const isBusy = oauthLoading === btn.id
              return (
                <button
                  key={btn.id}
                  type="button"
                  disabled={loading || oauthLoading !== null}
                  onClick={() => handleOAuthClick(btn.id)}
                  title={
                    info?.enabled
                      ? `Continue with ${btn.label} (auto-imports name & avatar)`
                      : `Continue with ${btn.label}`
                  }
                  className="py-2.5 px-2 rounded-full bg-white/[0.08] hover:bg-white/[0.15] border border-white/15 text-xs font-medium text-white transition-all flex items-center justify-center gap-1.5 active:scale-95 disabled:opacity-50"
                >
                  {isBusy ? (
                    <span className="w-3.5 h-3.5 rounded-full border-2 border-white/30 border-t-amber-300 animate-spin" />
                  ) : (
                    btn.icon
                  )}
                  <span className="text-[11px]">{btn.label}</span>
                </button>
              )
            })}
          </div>

          {/* 1-Click Free Instant Guest Workspace (Zero setup required) */}
          <button
            type="button"
            disabled={loading || oauthLoading !== null}
            onClick={handleGuestAccess}
            className="w-full py-2.5 px-4 rounded-full bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-xs font-medium text-amber-100 transition-all flex items-center justify-center gap-2 active:scale-95 disabled:opacity-50"
          >
            <span>⚡</span>
            <span>
              {oauthLoading === 'guest'
                ? 'Creating Instant Workspace...'
                : 'Continue Instantly (1-Click Free Account)'}
            </span>
          </button>
        </div>

        <div className="relative flex items-center justify-center my-3.5">
          <div className="w-full border-t border-white/10" />
          <span className="px-3 text-[10px] font-mono uppercase tracking-wider text-neutral-400 bg-[#1a1816] rounded-full">
            or with email
          </span>
        </div>

        {/* Email Mode Switcher */}
        <div className="grid grid-cols-2 bg-[#1e1c18]/85 p-1 rounded-full border border-white/10 mb-4 shadow-inner">
          <button
            type="button"
            onClick={() => { setMode('login'); setError(null) }}
            className={`py-1.5 rounded-full text-xs font-medium tracking-wide transition-all ${
              mode === 'login'
                ? 'bg-white/15 text-white shadow-sm border border-white/15'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => { setMode('signup'); setError(null) }}
            className={`py-1.5 rounded-full text-xs font-medium tracking-wide transition-all ${
              mode === 'signup'
                ? 'bg-white/15 text-white shadow-sm border border-white/15'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          {mode === 'signup' && (
            <div>
              <label className="block text-[10px] font-mono uppercase tracking-wider text-neutral-300 mb-1">
                Full Name <span className="text-neutral-500 normal-case">(optional — auto-filled if blank)</span>
              </label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Alex Rivera"
                className="w-full px-4 py-2 rounded-2xl bg-black/35 border border-white/15 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/60"
              />
            </div>
          )}

          <div>
            <label className="block text-[10px] font-mono uppercase tracking-wider text-neutral-300 mb-1">
              Email Address
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full px-4 py-2 rounded-2xl bg-black/35 border border-white/15 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/60"
            />
          </div>

          <div>
            <label className="block text-[10px] font-mono uppercase tracking-wider text-neutral-300 mb-1">
              Password
            </label>
            <input
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Minimum 6 characters"
              className="w-full px-4 py-2 rounded-2xl bg-black/35 border border-white/15 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/60"
            />
          </div>

          {error && (
            <div className="p-2.5 rounded-2xl bg-rose-950/60 border border-rose-500/35 text-[11px] font-mono text-rose-200 leading-relaxed">
              ⚠️ {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading || oauthLoading !== null}
            className="w-full py-2.5 rounded-full text-xs font-semibold tracking-wider uppercase text-white bg-[#1e1c19]/95 hover:bg-[#2b2723] border border-amber-400/35 shadow-[0_10px_28px_rgba(0,0,0,0.45)] transition-all disabled:opacity-50 active:scale-95"
          >
            {loading
              ? (mode === 'signup' ? 'Creating Workspace...' : 'Authenticating...')
              : (mode === 'signup' ? 'Create Personal Account →' : 'Enter Chrona →')}
          </button>
        </form>

        <div className="mt-4 pt-3 border-t border-white/10 text-center">
          <p className="text-[10px] font-mono text-neutral-400">
            🔒 Protected with JWT auth & strict per-user schedule isolation
          </p>
        </div>
      </div>
    </div>
  )
}
