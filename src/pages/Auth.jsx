import { useState } from 'react'
import { useAuth } from '../context/AuthContext'

export default function Auth() {
  const { login, signup } = useAuth()
  const [mode, setMode] = useState('login') // 'login' | 'signup'
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [fullName, setFullName] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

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
      <div className="w-full max-w-md rounded-2xl p-6 sm:p-8 bg-[#0b101d]/95 border border-slate-800/90 backdrop-blur-xl shadow-[0_20px_60px_rgba(0,0,0,0.75)] relative overflow-hidden">
        <div
          className="absolute top-0 left-8 right-8 h-px"
          style={{ background: 'linear-gradient(90deg, transparent, rgba(56,189,248,0.5), transparent)' }}
        />

        {/* Brand Crest */}
        <div className="text-center mb-6">
          <div className="w-12 h-12 mx-auto rounded-xl bg-gradient-to-br from-[#121b2d] to-[#0a101b] border border-cyan-500/40 flex items-center justify-center text-xl font-bold text-cyan-300 shadow-[0_0_20px_rgba(56,189,248,0.25)] mb-3">
            ◈
          </div>
          <h1 className="text-2xl font-bold tracking-widest text-white font-cinzel">CHRONA</h1>
          <p className="text-xs font-mono text-slate-400 mt-1">
            Adaptive AI Time Copilot · Isolated Personal Workspace
          </p>
        </div>

        {/* Mode Switcher */}
        <div className="grid grid-cols-2 bg-[#070a12] p-1 rounded-xl border border-slate-800 mb-5">
          <button
            type="button"
            onClick={() => { setMode('login'); setError(null) }}
            className={`py-2 rounded-lg text-xs font-semibold tracking-wide transition-all ${
              mode === 'login'
                ? 'bg-gradient-to-b from-[#182338] to-[#111929] text-white border border-cyan-500/30 shadow-[0_0_12px_rgba(56,189,248,0.2)]'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => { setMode('signup'); setError(null) }}
            className={`py-2 rounded-lg text-xs font-semibold tracking-wide transition-all ${
              mode === 'signup'
                ? 'bg-gradient-to-b from-[#182338] to-[#111929] text-white border border-cyan-500/30 shadow-[0_0_12px_rgba(56,189,248,0.2)]'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Create Account
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'signup' && (
            <div>
              <label className="block text-[11px] font-mono uppercase tracking-wider text-slate-400 mb-1.5">
                Full Name
              </label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Alex Rivera"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#070a12] border border-slate-700/70 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500/60"
              />
            </div>
          )}

          <div>
            <label className="block text-[11px] font-mono uppercase tracking-wider text-slate-400 mb-1.5">
              Email Address
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#070a12] border border-slate-700/70 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500/60"
            />
          </div>

          <div>
            <label className="block text-[11px] font-mono uppercase tracking-wider text-slate-400 mb-1.5">
              Password
            </label>
            <input
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Minimum 6 characters"
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#070a12] border border-slate-700/70 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500/60"
            />
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/30 text-xs font-mono text-rose-200">
              ⚠️ {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-xl text-xs font-bold tracking-wider uppercase text-white bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 shadow-[0_0_20px_rgba(56,189,248,0.28)] transition-all disabled:opacity-50"
          >
            {loading
              ? (mode === 'signup' ? 'Creating Workspace...' : 'Authenticating...')
              : (mode === 'signup' ? 'Create Personal Account →' : 'Enter Chrona →')}
          </button>
        </form>

        <div className="mt-5 pt-4 border-t border-slate-800/80 text-center">
          <p className="text-[11px] font-mono text-slate-500">
            🔒 Protected with JWT auth & strict per-user schedule isolation
          </p>
        </div>
      </div>
    </div>
  )
}
