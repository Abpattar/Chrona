import { useState, useEffect, useRef } from 'react'
import { api } from '../lib/api'

export default function FocusTimerModal({ task, onClose, onCompleted }) {
  const initialMins = Math.min(180, Math.max(5, Number(task?.duration_minutes || 25)))
  const [secondsLeft, setSecondsLeft] = useState(initialMins * 60)
  const [running, setRunning] = useState(true)
  const [completing, setCompleting] = useState(false)
  const startTimeRef = useRef(Date.now())

  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => {
      setSecondsLeft((s) => {
        if (s <= 1) {
          setRunning(false)
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            new Notification('Chrona Focus Timer Complete', {
              body: `Finished focus session for "${task?.title || 'Task'}"`,
            })
          }
          return 0
        }
        return s - 1
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [running, task])

  if (!task) return null

  const mins = Math.floor(secondsLeft / 60)
  const secs = secondsLeft % 60
  const pct = Math.round(((initialMins * 60 - secondsLeft) / (initialMins * 60)) * 100)

  const handleMarkDone = async () => {
    setCompleting(true)
    try {
      const elapsedMin = Math.max(1, Math.round((Date.now() - startTimeRef.current) / 60000))
      if (task.id && !String(task.id).startsWith('local-')) {
        await api.completeTask(task.id, elapsedMin, `Completed via Focus Timer (${elapsedMin}m)`)
      }
      onCompleted?.()
      onClose()
    } catch {
      onClose()
    } finally {
      setCompleting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-md animate-fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-[28px] p-6 card-sunset-ideas border border-white/15 shadow-[0_20px_60px_rgba(0,0,0,0.75)] relative"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={onClose}
          className="absolute top-4 right-4 w-7 h-7 rounded-full bg-white/[0.06] hover:bg-white/[0.14] text-neutral-300 hover:text-white text-xs transition-all"
        >
          ✕
        </button>

        <div className="text-center">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[10px] font-mono uppercase tracking-wider bg-amber-500/15 border border-amber-400/30 text-amber-200 mb-3">
            ⏱️ Focus Timer
          </span>
          <h3 className="text-base font-semibold text-white truncate">{task.title}</h3>

          <div className="my-6">
            <div className="text-5xl font-mono font-bold tracking-wider text-white tabular-nums">
              {String(mins).padStart(2, '0')}:{String(secs).padStart(2, '0')}
            </div>
            <div className="w-full h-1.5 bg-white/10 rounded-full overflow-hidden mt-4">
              <div
                className="h-full bg-gradient-to-r from-amber-400 to-sky-400 transition-all duration-500"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>

          <div className="flex items-center justify-center gap-2">
            <button
              onClick={() => setRunning((r) => !r)}
              className="px-4 py-2 rounded-full text-xs font-medium bg-white/[0.08] hover:bg-white/[0.15] border border-white/15 text-neutral-100 transition-all"
            >
              {running ? '⏸ Pause' : '▶ Resume'}
            </button>
            <button
              onClick={() => { setSecondsLeft(25 * 60); setRunning(true) }}
              className="px-3.5 py-2 rounded-full text-xs font-mono bg-white/[0.04] hover:bg-white/[0.1] border border-white/10 text-neutral-300 transition-all"
            >
              25m
            </button>
            <button
              onClick={handleMarkDone}
              disabled={completing}
              className="px-4 py-2 rounded-full text-xs font-medium bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-emerald-200 transition-all"
            >
              {completing ? 'Saving...' : '✓ Done'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
