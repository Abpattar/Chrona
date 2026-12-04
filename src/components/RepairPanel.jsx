import { useState, useEffect } from 'react'
import { api } from '../lib/api'

export default function RepairPanel({ task, onClose, onRepaired }) {
  const [proposals, setProposals] = useState([])
  const [loading, setLoading] = useState(true)
  const [applying, setApplying] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    if (!task) return
    setLoading(true)
    setError(null)

    api.repairPropose(task.id, 'user_requested')
      .then((data) => {
        const mapped = (data.proposals || []).map((p, i) => ({
          id: p.strategy || `proposal-${i}`,
          title: p.label || p.title || 'Repair option',
          risk: p.risk || 'medium',
          description:
            p.note ||
            p.warning ||
            (p.urgency_after !== undefined ? `Recalculated urgency: ${Math.round(p.urgency_after * 100)}%` : ''),
          new_start: p.new_start,
          new_end: p.new_end,
          task_id: task.id,
          ...p,
        }))
        setProposals(mapped)
        setLoading(false)
      })
      .catch((e) => {
        setError(e.message)
        setProposals([])
        setLoading(false)
      })
  }, [task])

  const handleApply = async (proposal) => {
    setApplying(proposal.id)
    setError(null)
    try {
      await api.repairApply({ ...proposal, task_id: task.id })
      onRepaired?.()
      onClose()
    } catch (e) {
      setError(e.message)
    } finally {
      setApplying(null)
    }
  }

  const handleCronosAutoRepair = async () => {
    setApplying('cronos_auto')
    setError(null)
    try {
      await api.cronosRepair({ auto_apply: true, notify: true })
      onRepaired?.()
      onClose()
    } catch (e) {
      setError(e.message)
    } finally {
      setApplying(null)
    }
  }

  const riskStyles = {
    low: { bg: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.25)', color: '#34d399', label: '● Low Risk' },
    medium: { bg: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.28)', color: '#fbbf24', label: '● Medium Risk' },
    high: { bg: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.3)', color: '#f87171', label: '● High Risk' },
    critical: { bg: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#f87171', label: '● Critical' },
  }

  if (!task) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-md animate-fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl p-5 sm:p-7 relative bg-[#0b101d] border border-slate-700/70 shadow-[0_20px_60px_rgba(0,0,0,0.8)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="absolute top-0 left-6 right-6 h-px"
          style={{ background: 'linear-gradient(90deg, transparent, rgba(56,189,248,0.5), transparent)' }}
        />

        <button
          onClick={onClose}
          className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-lg bg-white/[0.04] hover:bg-white/[0.1] text-slate-400 hover:text-white transition-all"
        >
          ✕
        </button>

        <div className="mb-5">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider mb-3 bg-amber-500/10 text-amber-300 border border-amber-500/25">
            🛡️ Cronos Conflict Repair
          </div>
          <h2 className="text-lg sm:text-xl font-bold tracking-tight text-slate-100">
            {task.title}
          </h2>
          <p className="text-xs font-mono text-slate-400 mt-1">
            Choose a validated repair strategy or auto-repair your day
          </p>
        </div>

        {error && (
          <div className="mb-3 p-2.5 rounded-xl bg-rose-950/40 border border-rose-500/30 text-xs font-mono text-rose-200">
            ⚠️ {error}
          </div>
        )}

        {loading ? (
          <div className="text-center py-8">
            <div className="w-9 h-9 mx-auto rounded-full border-2 border-slate-700 border-t-cyan-400 animate-spin mb-3" />
            <p className="text-xs font-mono text-slate-400">Analyzing free slots & urgency...</p>
          </div>
        ) : (
          <div className="space-y-2.5">
            <button
              onClick={handleCronosAutoRepair}
              disabled={applying !== null}
              className="w-full text-left rounded-xl p-3.5 bg-cyan-500/10 hover:bg-cyan-500/15 border border-cyan-500/35 transition-all disabled:opacity-50"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-sm font-semibold text-cyan-200">⚡ Cronos Auto-Repair Full Day</p>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Preserve fixed commitments, recalculate priorities, place cleanly & notify
                  </p>
                </div>
                <span className="text-[10px] font-mono text-cyan-300 uppercase">
                  {applying === 'cronos_auto' ? '...' : 'Auto'}
                </span>
              </div>
            </button>

            {proposals.map((proposal) => {
              const risk = riskStyles[proposal.risk] || riskStyles.medium
              return (
                <button
                  key={proposal.id}
                  onClick={() => handleApply(proposal)}
                  disabled={applying !== null || !proposal.new_start}
                  className="w-full text-left rounded-xl p-3.5 transition-all duration-200 hover:-translate-y-0.5 disabled:opacity-50"
                  style={{ background: risk.bg, border: risk.border }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-100">{proposal.title}</p>
                      <p className="text-xs text-slate-400 mt-0.5">{proposal.description}</p>
                    </div>
                    <span className="text-[10px] font-mono font-bold whitespace-nowrap" style={{ color: risk.color }}>
                      {applying === proposal.id ? '...' : risk.label}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        )}

        <button
          onClick={onClose}
          className="w-full mt-4 py-2.5 rounded-xl text-xs font-semibold bg-white/[0.04] hover:bg-white/[0.08] text-slate-400 border border-slate-800 transition-all"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
