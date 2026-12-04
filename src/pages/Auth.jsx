import { useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { getSkyTheme } from '../lib/theme'
import dayjs from 'dayjs'

export default function Auth() {
  const { login, signup } = useAuth()
  const [mode, setMode] = useState('login') // 'login' | 'signup'
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [fullName, setFullName] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  const skyTheme = getSkyTheme(dayjs().hour())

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

  return (
    <div className="flex-1 flex items-center justify-center p-4 relative z-10 overflow-y-auto">
      {/* Subtle Sky Horizon Atmosphere */}
      <div className="absolute inset-0 pointer-events-none -z-10 overflow-hidden">
        <div className={`absolute -bottom-16 inset-x-0 h-[280px] bg-gradient-to-t ${skyTheme.horizonGlow} blur-3xl opacity-75 animate-warm-breath`} />
        <div className={`absolute -bottom-6 left-1/4 w-[440px] h-[200px] rounded-full ${skyTheme.orbLeft} blur-3xl opacity-50`} />
        <div className={`absolute -bottom-6 right-1/4 w-[460px] h-[200px] rounded-full ${skyTheme.orbRight} blur-3xl opacity-50`} />
      </div>

      <div className="w-full max-w-md rounded-[28px] p-6 sm:p-8 card-sunset-ideas border border-white/15 backdrop-blur-2xl shadow-[0_24px_70px_rgba(0,0,0,0.65)] relative overflow-hidden">
        <div
          className="absolute top-0 left-10 right-10 h-px"
          style={{ background: 'linear-gradient(90deg, transparent, rgba(251,191,36,0.45), transparent)' }}
        />

        {/* Brand Crest */}
        <div className="text-center mb-6">
          <div className="w-12 h-12 mx-auto rounded-full bg-gradient-to-br from-[#2a2620] to-[#141311] border border-white/15 flex items-center justify-center text-xl font-bold text-white shadow-lg mb-3">
            ◈
          </div>
          <h1 className="text-2xl font-light tracking-widest text-white uppercase">CHRONA</h1>
          <p className="text-xs font-mono text-neutral-300/80 mt-1">
            Adaptive AI Time Copilot · Isolated Personal Workspace
          </p>
        </div>

        {/* Mode Switcher */}
        <div className="grid grid-cols-2 bg-[#1e1c18]/85 p-1 rounded-full border border-white/10 mb-5 shadow-inner">
          <button
            type="button"
            onClick={() => { setMode('login'); setError(null) }}
            className={`py-2 rounded-full text-xs font-medium tracking-wide transition-all ${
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
            className={`py-2 rounded-full text-xs font-medium tracking-wide transition-all ${
              mode === 'signup'
                ? 'bg-white/15 text-white shadow-sm border border-white/15'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'signup' && (
            <div>
              <label className="block text-[11px] font-mono uppercase tracking-wider text-neutral-300 mb-1.5">
                Full Name
              </label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Alex Rivera"
                className="w-full px-4 py-2.5 rounded-2xl bg-black/35 border border-white/15 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/60"
              />
            </div>
          )}

          <div>
            <label className="block text-[11px] font-mono uppercase tracking-wider text-neutral-300 mb-1.5">
              Email Address
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full px-4 py-2.5 rounded-2xl bg-black/35 border border-white/15 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/60"
            />
          </div>

          <div>
            <label className="block text-[11px] font-mono uppercase tracking-wider text-neutral-300 mb-1.5">
              Password
            </label>
            <input
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Minimum 6 characters"
              className="w-full px-4 py-2.5 rounded-2xl bg-black/35 border border-white/15 text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-amber-400/60"
            />
          </div>

          {error && (
            <div className="p-3 rounded-2xl bg-rose-950/60 border border-rose-500/35 text-xs font-mono text-rose-200">
              ⚠️ {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-full text-xs font-semibold tracking-wider uppercase text-white bg-[#1e1c19]/95 hover:bg-[#2b2723] border border-amber-400/35 shadow-[0_10px_28px_rgba(0,0,0,0.45)] transition-all disabled:opacity-50 active:scale-95"
          >
            {loading
              ? (mode === 'signup' ? 'Creating Workspace...' : 'Authenticating...')
              : (mode === 'signup' ? 'Create Personal Account →' : 'Enter Chrona →')}
          </button>
        </form>

        <div className="mt-5 pt-4 border-t border-white/10 text-center">
          <p className="text-[11px] font-mono text-neutral-400">
            🔒 Protected with JWT auth & strict per-user schedule isolation
          </p>
        </div>
      </div>
    </div>
  )
}
