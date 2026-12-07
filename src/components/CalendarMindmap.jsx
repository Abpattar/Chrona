import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  ReactFlow,
  Background,
  useNodesState,
  useEdgesState,
  Handle,
  Position,
  MarkerType,
  ReactFlowProvider,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import dayjs from 'dayjs'
import isoWeek from 'dayjs/plugin/isoWeek'
import { api } from '../lib/api'

dayjs.extend(isoWeek)

// ── Pin Board Themes ──────────────────────────────────────────────────────────
export function getNodeTheme(item) {
  const isCompleted = item.status === 'completed'
  const isPending = item.status === 'pending' || !item.start_time
  const isRescheduled =
    item.status === 'rescheduled' ||
    !!item.auto_rescheduled ||
    !!item.completion_note?.includes('Auto-rescheduled')
  const movability =
    item.movability ||
    (item.flexibility === false ||
    item.controllability === 'external' ||
    item.task_type === 'fixed' ||
    /exam|midterm|final|quiz|test|lecture|class|lab|movie|cinema|film|theater|theatre|concert|show|doctor|dentist|appointment|clinic|therapy|hospital|surgery|interview|court|family|wedding|ceremony/i.test(
      item.title || ''
    )
      ? 'immovable'
      : Number(item.priority || 3) <= 2
      ? 'negotiable'
      : 'fluid')

  if (isCompleted) {
    return {
      border: 'rgba(52, 211, 153, 0.35)',
      cardBg: 'linear-gradient(165deg, rgba(16, 36, 30, 0.88), rgba(10, 20, 18, 0.94))',
      accentColor: '#34d399',
      glow: '0 0 24px rgba(52, 211, 153, 0.16)',
      badgeBg: 'rgba(16, 185, 129, 0.16)',
      badgeBorder: 'rgba(52, 211, 153, 0.3)',
      badgeText: '#34d399',
      icon: '✓',
      label: 'FULFILLED',
      textStyle: 'line-through text-neutral-400',
    }
  }

  if (isPending) {
    return {
      border: 'rgba(192, 132, 252, 0.35)',
      cardBg: 'linear-gradient(165deg, rgba(32, 22, 48, 0.88), rgba(16, 12, 26, 0.94))',
      accentColor: '#c084fc',
      glow: '0 0 24px rgba(192, 132, 252, 0.18)',
      badgeBg: 'rgba(192, 132, 252, 0.16)',
      badgeBorder: 'rgba(192, 132, 252, 0.3)',
      badgeText: '#d8b4fe',
      icon: '⏳',
      label: 'FLEXIBLE',
      textStyle: 'text-purple-100 font-medium',
    }
  }

  if (movability === 'immovable') {
    return {
      border: 'rgba(255, 255, 255, 0.18)',
      cardBg: 'linear-gradient(165deg, rgba(28, 30, 38, 0.9), rgba(16, 18, 24, 0.95))',
      accentColor: '#f8fafc',
      glow: '0 0 24px rgba(255, 255, 255, 0.1)',
      badgeBg: 'rgba(255, 255, 255, 0.1)',
      badgeBorder: 'rgba(255, 255, 255, 0.22)',
      badgeText: '#f8fafc',
      icon: '◈',
      label: 'ANCHOR',
      textStyle: 'text-white font-semibold',
    }
  }

  if (movability === 'negotiable') {
    return {
      border: 'rgba(245, 158, 11, 0.35)',
      cardBg: 'linear-gradient(165deg, rgba(42, 32, 18, 0.88), rgba(20, 16, 10, 0.94))',
      accentColor: '#fbbf24',
      glow: '0 0 24px rgba(245, 158, 11, 0.18)',
      badgeBg: 'rgba(245, 158, 11, 0.16)',
      badgeBorder: 'rgba(245, 158, 11, 0.3)',
      badgeText: '#fcd34d',
      icon: '✧',
      label: isRescheduled ? 'ALIGNED' : 'PRIORITY',
      textStyle: 'text-amber-100 font-semibold',
    }
  }

  return {
    border: 'rgba(56, 189, 248, 0.32)',
    cardBg: 'linear-gradient(165deg, rgba(16, 34, 48, 0.88), rgba(10, 18, 28, 0.94))',
    accentColor: '#38bdf8',
    glow: '0 0 24px rgba(56, 189, 248, 0.16)',
    badgeBg: 'rgba(56, 189, 248, 0.16)',
    badgeBorder: 'rgba(56, 189, 248, 0.28)',
    badgeText: '#7dd3fc',
    icon: '✦',
    label: isRescheduled ? 'RESCHEDULED' : 'FLUID',
    textStyle: 'text-cyan-100 font-medium',
  }
}

function FourWayHandles() {
  const hidden = '!opacity-0 !w-2 !h-2 !border-0 !bg-transparent pointer-events-none'
  return (
    <>
      <Handle id="tgt-t" type="target" position={Position.Top} className={hidden} />
      <Handle id="tgt-r" type="target" position={Position.Right} className={hidden} />
      <Handle id="tgt-b" type="target" position={Position.Bottom} className={hidden} />
      <Handle id="tgt-l" type="target" position={Position.Left} className={hidden} />
      <Handle id="src-t" type="source" position={Position.Top} className={hidden} />
      <Handle id="src-r" type="source" position={Position.Right} className={hidden} />
      <Handle id="src-b" type="source" position={Position.Bottom} className={hidden} />
      <Handle id="src-l" type="source" position={Position.Left} className={hidden} />
    </>
  )
}

// ── Central Mind Map Core Hub Node ────────────────────────────────────────────
function CenterHubNode({ data }) {
  const { title, subtitle, count, totalHours, completedCount } = data
  return (
    <div
      className="relative w-[216px] px-5 py-4 rounded-[28px] text-center select-none cursor-grab active:cursor-grabbing backdrop-blur-2xl"
      style={{
        background: 'radial-gradient(circle at 50% 25%, rgba(88, 28, 135, 0.55), rgba(20, 18, 34, 0.96) 75%)',
        border: '1px solid rgba(192, 132, 252, 0.45)',
        boxShadow: '0 0 42px rgba(168, 85, 247, 0.28), 0 18px 40px rgba(0,0,0,0.7)',
      }}
    >
      <FourWayHandles />
      <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-purple-500/20 border border-purple-400/35 text-[9px] font-mono uppercase tracking-[0.18em] text-purple-200 mb-1.5">
        <span>◈</span>
        <span>Chrona Core</span>
      </div>
      <h3 className="text-sm font-bold tracking-wide text-white">{title}</h3>
      <p className="text-[11px] font-mono text-neutral-300 mt-0.5">{subtitle}</p>
      <div className="mt-2 pt-2 border-t border-white/10 flex items-center justify-center gap-2 text-[10px] font-mono">
        <span className="text-cyan-300">{count} {count === 1 ? 'task' : 'tasks'}</span>
        {totalHours > 0 && (
          <>
            <span className="text-neutral-500">·</span>
            <span className="text-amber-300">{totalHours}h</span>
          </>
        )}
        {completedCount > 0 && (
          <>
            <span className="text-neutral-500">·</span>
            <span className="text-emerald-400">✓ {completedCount}</span>
          </>
        )}
      </div>
    </div>
  )
}

// ── Ultra-Sleek Frosted Task Card Node ───────────────────────────────────────
function ScheduleTaskNode({ data }) {
  const { item, onComplete, onReschedule, onDelete, onExplain } = data
  const theme = getNodeTheme(item)

  const hasStartTime = !!item.start_time
  const startDay = hasStartTime ? dayjs(item.start_time) : null
  const rawEndDay = item.end_time ? dayjs(item.end_time) : null
  const durationMin = Number(item.duration_minutes || 60)
  const endDay =
    startDay && rawEndDay && rawEndDay.isAfter(startDay)
      ? rawEndDay
      : startDay
      ? startDay.add(durationMin, 'minute')
      : null

  return (
    <div
      className="relative px-3.5 py-3 w-[228px] rounded-2xl transition-all duration-200 hover:scale-[1.03] hover:z-30 group cursor-grab active:cursor-grabbing backdrop-blur-2xl"
      style={{
        background: theme.cardBg,
        border: `1px solid ${theme.border}`,
        boxShadow: `${theme.glow}, 0 14px 30px rgba(0,0,0,0.55)`,
      }}
    >
      <FourWayHandles />

      {/* Top Header Row: Status badge pill and delete action */}
      <div className="flex items-center justify-between gap-1.5 mb-1.5">
        <span
          className="text-[9px] font-mono font-bold tracking-wider px-2 py-0.5 rounded-full flex items-center gap-1 uppercase"
          style={{ 
            background: theme.badgeBg, 
            color: theme.badgeText, 
            border: `1px solid ${theme.badgeBorder}` 
          }}
        >
          <span className="text-[10px]">{theme.icon}</span>
          <span>{theme.label}</span>
        </span>

        <button
          onClick={(e) => {
            e.stopPropagation()
            if (onDelete) onDelete(item.id)
          }}
          className="opacity-0 group-hover:opacity-100 text-xs font-bold text-neutral-400 hover:text-rose-400 p-0.5 transition-opacity"
          title="Remove item"
        >
          ✕
        </button>
      </div>

      {/* Title with App Typography */}
      <h4 className={`text-[13px] font-sans font-semibold leading-snug line-clamp-2 ${theme.textStyle}`}>
        {item.title}
      </h4>

      {/* Date & Duration Info */}
      <div
        className="mt-2 pt-1.5 flex flex-col gap-1 text-[10px] font-mono"
        style={{ borderTop: '1px solid rgba(255,255,255,0.07)' }}
      >
        {hasStartTime ? (
          <div className="flex items-center justify-between text-neutral-300">
            <span className="font-medium tracking-tight">
              {startDay.format('h:mm A')} – {endDay ? endDay.format('h:mm A') : 'TBD'}
            </span>
            <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-white/5 border border-white/10 text-neutral-300">
              {durationMin}m
            </span>
          </div>
        ) : (
          <div className="flex items-center justify-between text-amber-300/90">
            <span>⏳ Flexible Window</span>
            <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/20">{durationMin}m</span>
          </div>
        )}

        {(item.completion_note || item.reschedule_reason) && (
          <div
            className="text-[9px] text-amber-200/85 font-mono truncate bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded-md mt-0.5"
            title={item.completion_note || item.reschedule_reason}
          >
            ⚡ {item.completion_note || item.reschedule_reason}
          </div>
        )}
      </div>

      {/* Action Buttons matching Today & Week views */}
      <div
        className="mt-2 pt-1.5 flex items-center gap-1.5"
        style={{ borderTop: '1px solid rgba(255,255,255,0.07)' }}
      >
        {item.status !== 'completed' && (
          <button
            onClick={(e) => {
              e.stopPropagation()
              if (onComplete) onComplete(item.id)
            }}
            className="flex-1 py-1 rounded-full text-[10px] font-medium text-emerald-300 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 transition-all active:scale-95"
          >
            ✓ Done
          </button>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation()
            if (onReschedule) onReschedule(item.id)
          }}
          className="py-1 px-2.5 rounded-full text-[10px] font-medium text-neutral-300 bg-white/5 hover:bg-white/10 border border-white/10 transition-all active:scale-95"
          title="Move slot"
        >
          ↻ Move
        </button>
        {onExplain && (
          <button
            onClick={(e) => {
              e.stopPropagation()
              onExplain(item)
            }}
            className="py-1 px-2 rounded-full text-[10px] font-medium text-neutral-300 bg-white/5 hover:bg-white/10 border border-white/10 transition-all active:scale-95"
            title="Reasoning"
          >
            💡
          </button>
        )}
      </div>
    </div>
  )
}

// ── Frosted Branch Spoke Header Node ───────────────────────────────────────────
function DateBranchNode({ data }) {
  const { dateLabel, dayName, count, totalDuration, accentColor: customAccent, icon } = data
  const accentColor = customAccent || '#fbbf24'

  return (
    <div
      className="relative px-4 py-2.5 rounded-2xl w-[186px] text-center select-none cursor-grab active:cursor-grabbing backdrop-blur-2xl"
      style={{
        background: 'linear-gradient(160deg, rgba(22, 24, 34, 0.9), rgba(12, 14, 20, 0.95))',
        border: `1px solid ${accentColor}40`,
        boxShadow: `0 0 22px ${accentColor}16, 0 12px 26px rgba(0,0,0,0.6)`,
      }}
    >
      <FourWayHandles />
      <div className="flex items-center justify-center gap-1.5">
        <span className="text-xs" style={{ color: accentColor }}>
          {icon || '◈'}
        </span>
        <span className="font-sans text-xs font-bold tracking-wide text-white truncate">
          {dayName}
        </span>
      </div>
      <div className="mt-1 flex items-center justify-center gap-1.5 text-[10px] font-mono">
        {dateLabel && <span className="text-neutral-400">{dateLabel}</span>}
        <span
          className="px-2 py-0.5 rounded-full text-[9px] font-semibold"
          style={{
            background: `${accentColor}18`,
            color: accentColor,
            border: `1px solid ${accentColor}30`,
          }}
        >
          {count} {count === 1 ? 'task' : 'tasks'}
          {totalDuration > 0 ? ` · ${Math.round((totalDuration / 60) * 10) / 10}h` : ''}
        </span>
      </div>
    </div>
  )
}

const nodeTypes = {
  centerHubNode: CenterHubNode,
  dateBranchNode: DateBranchNode,
  scheduleTaskNode: ScheduleTaskNode,
}

function pickRadialHandles(fromCenter, toCenter) {
  const dx = toCenter.x - fromCenter.x
  const dy = toCenter.y - fromCenter.y
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceHandle: 'src-r', targetHandle: 'tgt-l' }
      : { sourceHandle: 'src-l', targetHandle: 'tgt-r' }
  }
  return dy >= 0
    ? { sourceHandle: 'src-b', targetHandle: 'tgt-t' }
    : { sourceHandle: 'src-t', targetHandle: 'tgt-b' }
}

function classifyMindMapBranch(item) {
  const tt = String(item.task_type || '').toLowerCase()
  const title = String(item.title || '').toLowerCase()
  if (/wake|breakfast|dinner|sleep|wind-down|lunch|meal/.test(title) || ['routine', 'meal'].includes(tt)) {
    return { key: 'routines', label: 'Daily Routines', icon: '☀', accentColor: '#fbbf24' }
  }
  if (/college|class|lecture|programming|exam|lab/.test(title) || ['class', 'exam'].includes(tt)) {
    return { key: 'academics', label: 'Classes & Exams', icon: '◈', accentColor: '#f8fafc' }
  }
  if (/cybersecurity|study|assignment|revision|learning|prep|workshop|hackathon|ctf|presentation|review/.test(title) || ['study', 'work'].includes(tt)) {
    return { key: 'growth', label: 'Study & Projects', icon: '✦', accentColor: '#38bdf8' }
  }
  if (/gym|workout|run|walk|doctor|dental|vision|health|appointment/.test(title) || ['gym', 'workout', 'appointment'].includes(tt)) {
    return { key: 'health', label: 'Health & Fitness', icon: '⚡', accentColor: '#34d399' }
  }
  return { key: 'life', label: 'Life & Social', icon: '❖', accentColor: '#c084fc' }
}

function resolveNodeOverlaps(boxes, fixedIds = new Set()) {
  const padX = 28
  const padY = 24
  for (let iter = 0; iter < 24; iter++) {
    let moved = false
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]
        const b = boxes[j]
        const overlapX = (a.w + b.w) / 2 + padX - Math.abs(b.cx - a.cx)
        const overlapY = (a.h + b.h) / 2 + padY - Math.abs(b.cy - a.cy)
        if (overlapX > 0 && overlapY > 0) {
          moved = true
          const aFixed = fixedIds.has(a.id)
          const bFixed = fixedIds.has(b.id)
          let dx = b.cx - a.cx
          let dy = b.cy - a.cy
          if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
            dx = 1
            dy = 0.5
          }
          if (overlapX < overlapY) {
            const shift = overlapX + 2
            const dir = dx >= 0 ? 1 : -1
            if (!aFixed && !bFixed) {
              a.cx -= (dir * shift) / 2
              b.cx += (dir * shift) / 2
            } else if (aFixed && !bFixed) {
              b.cx += dir * shift
            } else if (!aFixed && bFixed) {
              a.cx -= dir * shift
            }
          } else {
            const shift = overlapY + 2
            const dir = dy >= 0 ? 1 : -1
            if (!aFixed && !bFixed) {
              a.cy -= (dir * shift) / 2
              b.cy += (dir * shift) / 2
            } else if (aFixed && !bFixed) {
              b.cy += dir * shift
            } else if (!aFixed && bFixed) {
              a.cy -= dir * shift
            }
          }
        }
      }
    }
    if (!moved) break
  }
}

// ── Center-Outward Radial Mind Map Layout Generator ───────────────────────────
function buildRadialMindMapLayout(
  items,
  filterMode,
  { onComplete, onReschedule, onDelete, onExplain }
) {
  const nodes = []
  const edges = []

  if (!items.length) return { nodes, edges }

  const sortedItems = items.slice().sort((a, b) => {
    const aTime = a.start_time || a.event_datetime
    const bTime = b.start_time || b.event_datetime
    if (!aTime) return 1
    if (!bTime) return -1
    return dayjs(aTime).diff(dayjs(bTime))
  })

  // Group by day spokes for multi-day views ('week' / 'all'), or by semantic category spokes for focused views
  const uniqueDayKeys = Array.from(
    new Set(sortedItems.map((i) => (i.start_time || i.event_datetime ? dayjs(i.start_time || i.event_datetime).format('YYYY-MM-DD') : 'pending')))
  )
  const useDayBranches = (filterMode === 'week' || filterMode === 'all') && uniqueDayKeys.length > 1

  const branchesMap = new Map()
  if (useDayBranches) {
    // Keep Mind Map clean by grouping up to 7 upcoming active day spokes smoothly
    const cappedKeys = uniqueDayKeys.slice(0, 7)
    const allowedSet = new Set(cappedKeys)
    sortedItems.forEach((item) => {
      const k = item.start_time || item.event_datetime ? dayjs(item.start_time || item.event_datetime).format('YYYY-MM-DD') : 'pending'
      if (!allowedSet.has(k)) return
      if (!branchesMap.has(k)) {
        const isPending = k === 'pending'
        const dObj = isPending ? null : dayjs(k)
        const isToday = dObj ? dObj.isSame(dayjs(), 'day') : false
        branchesMap.set(k, {
          key: k,
          dayName: isPending ? 'Pending' : isToday ? 'Today' : dObj.format('dddd'),
          dateLabel: isPending ? 'Flexible' : dObj.format('MMM D'),
          accentColor: isToday ? '#38bdf8' : isPending ? '#c084fc' : '#fbbf24',
          icon: isToday ? '✧' : isPending ? '⏳' : '◈',
          items: [],
        })
      }
      branchesMap.get(k).items.push(item)
    })
  } else {
    sortedItems.forEach((item) => {
      const cat = classifyMindMapBranch(item)
      if (!branchesMap.has(cat.key)) {
        branchesMap.set(cat.key, {
          key: cat.key,
          dayName: cat.label,
          dateLabel: null,
          accentColor: cat.accentColor,
          icon: cat.icon,
          items: [],
        })
      }
      branchesMap.get(cat.key).items.push(item)
    })
  }

  const branches = [...branchesMap.values()]
  const renderedItems = branches.flatMap((b) => b.items)
  const totalDurMin = renderedItems.reduce((acc, i) => acc + Number(i.duration_minutes || 60), 0)
  const completedCount = renderedItems.filter((i) => i.status === 'completed').length

  const hubTitleMap = {
    today: "Today's Focus",
    week: 'Weekly Map',
    pending: 'Flexible Queue',
    critical: 'Priority Focus',
    completed: 'Completed',
    all: 'Upcoming Horizon',
  }
  const todayLabel = filterMode === 'today'
    ? dayjs().format('ddd, MMM D')
    : `${branches.length} ${branches.length === 1 ? 'branch' : 'branches'}`

  const hubW = 216
  const hubH = 108
  const branchW = 186
  const branchH = 56
  const taskW = 228
  const taskH = 148

  const boxes = [
    { id: 'hub-center', type: 'center', cx: 0, cy: 0, w: hubW, h: hubH },
  ]
  const fixedIds = new Set(['hub-center'])

  const branchCount = Math.max(1, branches.length)
  // Slight angular offset makes 4-way & 6-way constellations spread cleanly across landscape viewports
  const startAngle = branchCount % 2 === 0 ? -Math.PI / 2 + Math.PI / branchCount : -Math.PI / 2
  const r1x = branchCount <= 3 ? 320 : 350
  const r1y = branchCount <= 3 ? 210 : 250

  branches.forEach((br, bIdx) => {
    const angle = startAngle + (bIdx * 2 * Math.PI) / branchCount
    const bx = Math.cos(angle) * r1x
    const by = Math.sin(angle) * r1y
    const branchId = `branch-${br.key}`
    br._nodeId = branchId
    br._center = { x: bx, y: by }

    boxes.push({ id: branchId, type: 'branch', cx: bx, cy: by, w: branchW, h: branchH, branch: br })

    // Fan leaf tasks cleanly outward from the branch inside its angular sector
    const leafCount = br.items.length
    const sectorSpan = Math.min((2 * Math.PI) / branchCount * 0.88, Math.max(0.45, leafCount * 0.34))
    br._leafPositions = []

    br.items.forEach((task, tIdx) => {
      const offsetFrac = leafCount === 1 ? 0 : tIdx / (leafCount - 1) - 0.5
      const leafAngle = angle + offsetFrac * sectorSpan
      // Stagger alternating distances & wrap onto outer arcs if branch holds >3 tasks
      const tier = Math.floor(tIdx / 4)
      const stagger = leafCount >= 3 && tIdx % 2 === 1 ? 85 : 0
      const rx = 680 + tier * 260 + stagger
      const ry = 460 + tier * 190 + stagger * 0.72
      const tx = Math.cos(leafAngle) * rx
      const ty = Math.sin(leafAngle) * ry
      const taskId = `task-${task.id || `${br.key}-${tIdx}`}`
      const hasNote = Boolean(task.completion_note || task.reschedule_reason)
      const h = taskH + (hasNote ? 24 : 0)

      boxes.push({ id: taskId, type: 'task', cx: tx, cy: ty, w: taskW, h, task, branch: br })
      br._leafPositions.push(taskId)
    })
  })

  // Guarantee zero visual overlaps across every branch & leaf card
  resolveNodeOverlaps(boxes, fixedIds)

  const boxById = new Map(boxes.map((b) => [b.id, b]))

  nodes.push({
    id: 'hub-center',
    type: 'centerHubNode',
    position: { x: -hubW / 2, y: -hubH / 2 },
    data: {
      title: hubTitleMap[filterMode] || 'Schedule Hub',
      subtitle: todayLabel,
      count: renderedItems.length,
      totalHours: Math.round((totalDurMin / 60) * 10) / 10,
      completedCount,
    },
    draggable: true,
    zIndex: 20,
  })

  branches.forEach((br) => {
    const bBox = boxById.get(br._nodeId)
    const bTotalDur = br.items.reduce((acc, i) => acc + Number(i.duration_minutes || 60), 0)

    nodes.push({
      id: br._nodeId,
      type: 'dateBranchNode',
      position: { x: bBox.cx - bBox.w / 2, y: bBox.cy - bBox.h / 2 },
      data: {
        dayName: br.dayName,
        dateLabel: br.dateLabel,
        count: br.items.length,
        totalDuration: bTotalDur,
        accentColor: br.accentColor,
        icon: br.icon,
      },
      draggable: true,
      zIndex: 12,
    })

    const hubToBranchHandles = pickRadialHandles({ x: 0, y: 0 }, { x: bBox.cx, y: bBox.cy })
    edges.push({
      id: `spoke-hub-${br._nodeId}`,
      source: 'hub-center',
      target: br._nodeId,
      sourceHandle: hubToBranchHandles.sourceHandle,
      targetHandle: hubToBranchHandles.targetHandle,
      type: 'default',
      style: {
        stroke: br.accentColor,
        strokeWidth: 2,
        opacity: 0.55,
      },
    })

    br._leafPositions.forEach((taskId) => {
      const tBox = boxById.get(taskId)
      nodes.push({
        id: taskId,
        type: 'scheduleTaskNode',
        position: { x: tBox.cx - tBox.w / 2, y: tBox.cy - tBox.h / 2 },
        data: {
          item: tBox.task,
          onComplete,
          onReschedule,
          onDelete,
          onExplain,
        },
        draggable: true,
        zIndex: 10,
      })

      const brToTaskHandles = pickRadialHandles({ x: bBox.cx, y: bBox.cy }, { x: tBox.cx, y: tBox.cy })
      edges.push({
        id: `spoke-${br._nodeId}-${taskId}`,
        source: br._nodeId,
        target: taskId,
        sourceHandle: brToTaskHandles.sourceHandle,
        targetHandle: brToTaskHandles.targetHandle,
        type: 'default',
        style: {
          stroke: br.accentColor,
          strokeWidth: 1.5,
          opacity: 0.45,
        },
      })
    })
  })

  // Explicit task dependency links
  renderedItems.forEach((task) => {
    const deps = task.dependencies || task.depends_on || []
    if (Array.isArray(deps)) {
      deps.forEach((depRef) => {
        const depMatch = renderedItems.find(
          (cand) =>
            String(cand.id) === String(depRef) ||
            String(cand.title || '').trim().toLowerCase() === String(depRef || '').trim().toLowerCase()
        )
        const depTaskId = depMatch ? `task-${depMatch.id}` : `task-${depRef}`
        const targetTaskId = `task-${task.id}`
        if (depTaskId !== targetTaskId && boxById.has(depTaskId) && boxById.has(targetTaskId)) {
          const edgeId = `dep-${depTaskId}-${targetTaskId}`
          if (!edges.some((e) => e.id === edgeId)) {
            const srcB = boxById.get(depTaskId)
            const tgtB = boxById.get(targetTaskId)
            const h = pickRadialHandles({ x: srcB.cx, y: srcB.cy }, { x: tgtB.cx, y: tgtB.cy })
            edges.push({
              id: edgeId,
              source: depTaskId,
              target: targetTaskId,
              sourceHandle: h.sourceHandle,
              targetHandle: h.targetHandle,
              animated: true,
              markerEnd: {
                type: MarkerType.ArrowClosed,
                color: '#38bdf8',
                width: 12,
                height: 12,
              },
              style: {
                stroke: '#38bdf8',
                strokeWidth: 1.8,
                strokeDasharray: '5 4',
              },
            })
          }
        }
      })
    }
  })

  return { nodes, edges }
}

// ── Inner Flow Canvas Component ───────────────────────────────────────────────
function MindmapFlow({ items, loadSchedule }) {
  const [filter, setFilter] = useState('today')
  const [search, setSearch] = useState('')
  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const rfInstance = useRef(null)
  const [explainData, setExplainData] = useState(null)
  const [toast, setToast] = useState(null)

  const showToast = useCallback((msg, type = 'info') => {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3500)
  }, [])

  const handleExplain = useCallback(async (item) => {
    try {
      const res = await api.explainSchedule(item.id)
      setExplainData({ item, ...res })
    } catch {
      setExplainData({
        item,
        explanation:
          item.completion_note ||
          'Scheduled using constraint satisfaction, cognitive buffer analysis, and available focus windows.',
        factors: [
          'Energy & exhaustion buffer',
          'Priority constraint matching',
          'Collision avoidance',
        ],
      })
    }
  }, [])

  const handleComplete = useCallback(
    async (taskId) => {
      try {
        await api.completeTask(taskId)
        showToast('Marked as completed ✓')
        loadSchedule()
      } catch (e) {
        showToast(`Error completing task: ${e.message}`, 'error')
      }
    },
    [loadSchedule, showToast]
  )

  const handleReschedule = useCallback(
    async (taskId) => {
      try {
        const res = await api.autoReschedule(taskId)
        showToast(res.message || 'Pin moved to next open slot ⚡')
        loadSchedule()
      } catch (e) {
        showToast(`Reschedule error: ${e.message}`, 'error')
      }
    },
    [loadSchedule, showToast]
  )

  const handleDelete = useCallback(
    async (taskId) => {
      if (!window.confirm('Remove this pin from your board?')) return
      try {
        await api.updateScheduleItem(taskId, { status: 'cancelled' })
        showToast('Pin removed')
        loadSchedule()
      } catch (e) {
        showToast(`Error: ${e.message}`, 'error')
      }
    },
    [loadSchedule, showToast]
  )

  const handleClearAllPins = useCallback(async () => {
    if (!items.length) return
    if (!window.confirm(`Remove all ${items.length} pins from your Mind Map?`)) return
    try {
      await api.scheduleClear()
      showToast('All pins cleared from board')
      loadSchedule()
    } catch (e) {
      showToast(`Clear error: ${e.message}`, 'error')
    }
  }, [items.length, loadSchedule, showToast])

  const filteredItems = useMemo(() => {
    let result = items
    if (filter === 'pending') {
      result = result.filter((i) => i.status === 'pending' || !i.start_time)
    } else if (filter === 'critical') {
      result = result.filter((i) => Number(i.priority) <= 2)
    } else if (filter === 'completed') {
      result = result.filter((i) => i.status === 'completed')
    } else if (filter === 'today') {
      const today = dayjs().format('YYYY-MM-DD')
      result = result.filter((i) => {
        const sTime = i.start_time || i.event_datetime
        return sTime && dayjs(sTime).format('YYYY-MM-DD') === today
      })
    } else if (filter === 'week') {
      const weekStart = dayjs().startOf('isoWeek')
      const weekEnd = weekStart.add(6, 'day').endOf('day')
      result = result.filter((i) => {
        const sTime = i.start_time || i.event_datetime
        if (!sTime) return false
        const d = dayjs(sTime)
        return (d.isSame(weekStart, 'day') || d.isAfter(weekStart)) && (d.isSame(weekEnd, 'day') || d.isBefore(weekEnd))
      })
    }

    if (search.trim()) {
      const q = search.toLowerCase()
      result = result.filter((i) => (i.title || '').toLowerCase().includes(q))
    }
    return result
  }, [items, filter, search])

  const stats = useMemo(
    () => ({
      total: items.length,
      completed: items.filter((i) => i.status === 'completed').length,
      pending: items.filter((i) => i.status === 'pending' || !i.start_time).length,
    }),
    [items]
  )

  const handleAutoAdjust = useCallback(() => {
    const { nodes: newNodes, edges: newEdges } = buildRadialMindMapLayout(filteredItems, filter, {
      onComplete: handleComplete,
      onReschedule: handleReschedule,
      onDelete: handleDelete,
      onExplain: handleExplain,
    })
    setNodes(newNodes)
    setEdges(newEdges)
    showToast('Mind Map centered & spread outward ✓')
    setTimeout(() => {
      rfInstance.current?.fitView({ padding: 0.14, maxZoom: 1.0, duration: 400 })
    }, 60)
  }, [
    filteredItems,
    filter,
    handleComplete,
    handleReschedule,
    handleDelete,
    handleExplain,
    setNodes,
    setEdges,
    showToast,
  ])

  useEffect(() => {
    const { nodes: newNodes, edges: newEdges } = buildRadialMindMapLayout(filteredItems, filter, {
      onComplete: handleComplete,
      onReschedule: handleReschedule,
      onDelete: handleDelete,
      onExplain: handleExplain,
    })
    setNodes(newNodes)
    setEdges(newEdges)

    setTimeout(() => {
      rfInstance.current?.fitView({ padding: 0.14, maxZoom: 1.0, duration: 350 })
    }, 150)
  }, [
    filteredItems,
    filter,
    handleComplete,
    handleReschedule,
    handleDelete,
    handleExplain,
    setNodes,
    setEdges,
  ])

  const onInit = useCallback((instance) => {
    rfInstance.current = instance
    setTimeout(() => instance.fitView({ padding: 0.16, maxZoom: 1.0, duration: 350 }), 200)
  }, [])

  return (
    <div className="flex-1 w-full h-full min-h-0 relative overflow-hidden bg-transparent">
      {/* ── Purple Gradient Atmosphere at Bottom ── */}
      <div 
        className="absolute -bottom-20 inset-x-0 h-96 bg-gradient-to-t from-purple-700/40 via-purple-950/25 to-transparent blur-3xl pointer-events-none z-10" 
      />
      <div 
        className="absolute -bottom-28 left-1/4 right-1/4 h-72 bg-radial from-fuchsia-600/30 via-purple-600/15 to-transparent blur-3xl pointer-events-none z-10" 
      />

      {/* Inline Toast Notification */}
      {toast && (
        <div
          className={`fixed top-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-full border text-xs font-mono shadow-2xl backdrop-blur-xl animate-fade-in ${
            toast.type === 'error'
              ? 'bg-rose-950/95 border-rose-500/40 text-rose-200'
              : 'bg-[#12141c]/95 border-purple-500/40 text-purple-200 shadow-[0_0_20px_rgba(168,85,247,0.3)]'
          }`}
        >
          {toast.msg}
        </div>
      )}

      {/* Floating Pin Board Summary Badge (Top Left) */}
      <div className="absolute top-4 left-4 sm:left-8 z-20 flex items-center gap-2 pointer-events-auto">
        <div className="flex items-center gap-2.5 bg-[#12141c]/80 px-3.5 py-1.5 rounded-full border border-white/10 backdrop-blur-xl shadow-lg">
          <span className="text-xs font-bold tracking-wide text-white flex items-center gap-1.5">
            <span className="text-purple-300">❖</span>
            <span>Mind Map</span>
          </span>
          <div className="h-3 w-px bg-white/15" />
          <div className="flex items-center gap-2 text-[10px] font-mono">
            <span className="text-cyan-300 font-medium">{filteredItems.length} shown</span>
            <span className="text-slate-500">·</span>
            <span className="text-slate-400">{stats.total} total</span>
            <span className="text-slate-500">·</span>
            <span className="text-emerald-400 font-medium">✓ {stats.completed}</span>
            {stats.pending > 0 && (
              <>
                <span className="text-slate-500">·</span>
                <span className="text-purple-300 font-medium">⏳ {stats.pending}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Floating Canvas Controls (Top Right) */}
      <div className="absolute top-4 right-4 sm:right-8 z-20 flex items-center gap-2 pointer-events-auto">
        <div className="flex items-center bg-[#12141c]/80 p-1.5 rounded-full border border-white/10 backdrop-blur-xl shadow-lg gap-1.5">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter pins..."
            className="hidden sm:block w-28 bg-white/[0.06] text-xs text-white placeholder-slate-400 px-3 py-1 rounded-full border border-white/10 focus:outline-none focus:border-purple-400/50"
          />

          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="bg-transparent text-xs text-slate-200 font-medium px-2 py-1 focus:outline-none cursor-pointer rounded-full"
          >
            <option value="today" className="bg-[#12141c] text-white">Today Only</option>
            <option value="week" className="bg-[#12141c] text-white">This Week</option>
            <option value="all" className="bg-[#12141c] text-white">All Pins ({items.length})</option>
            <option value="pending" className="bg-[#12141c] text-white">Pending</option>
            <option value="critical" className="bg-[#12141c] text-white">Urgent</option>
            <option value="completed" className="bg-[#12141c] text-white">Completed</option>
          </select>

          <div className="h-3 w-px bg-white/15" />

          <button
            onClick={() => rfInstance.current?.zoomIn({ duration: 250 })}
            className="w-7 h-7 rounded-full text-xs text-slate-300 hover:text-white hover:bg-white/10 flex items-center justify-center transition-all"
            title="Zoom In"
          >
            +
          </button>
          <button
            onClick={() => rfInstance.current?.zoomOut({ duration: 250 })}
            className="w-7 h-7 rounded-full text-xs text-slate-300 hover:text-white hover:bg-white/10 flex items-center justify-center transition-all"
            title="Zoom Out"
          >
            −
          </button>
          <button
            onClick={() => rfInstance.current?.fitView({ padding: 0.16, maxZoom: 1.0, duration: 350 })}
            className="px-3 py-1 rounded-full text-xs text-slate-200 hover:text-white bg-white/5 hover:bg-white/15 border border-white/10 transition-all flex items-center gap-1 font-medium"
            title="Reset zoom & fit board"
          >
            <span>⛶</span>
            <span className="hidden sm:inline">Fit</span>
          </button>

          <button
            onClick={handleAutoAdjust}
            className="px-3 py-1 rounded-full text-xs text-purple-200 hover:text-white bg-purple-600/20 hover:bg-purple-600/35 border border-purple-500/30 transition-all flex items-center gap-1 font-medium active:scale-95 shadow-xs"
            title="Auto adjust and reset layout back to organized grid"
          >
            <span>✨</span>
            <span>Auto adjust</span>
          </button>

          {items.length > 0 && (
            <>
              <div className="h-3 w-px bg-white/15" />
              <button
                onClick={handleClearAllPins}
                className="px-3 py-1 rounded-full text-xs font-medium text-rose-300 hover:text-rose-100 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 transition-all flex items-center gap-1"
                title="Remove all pins from the Mind Map"
              >
                <span>🗑️</span>
                <span className="hidden sm:inline">Clear</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Floating Color Pin Legend (Bottom Left) */}
      {items.length > 0 && (
        <div className="hidden sm:flex absolute bottom-5 left-8 z-20 items-center gap-3.5 bg-[#12141c]/80 px-4 py-2 rounded-full border border-white/10 backdrop-blur-xl text-[10px] font-mono text-slate-300 pointer-events-auto shadow-xl">
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-slate-100 shadow-[0_0_8px_#f8fafc]" />
            Anchor
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-amber-400 shadow-[0_0_8px_#fbbf24]" />
            Priority
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_#38bdf8]" />
            Fluid
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
            Done
          </span>
        </div>
      )}

      {/* Empty State */}
      {filteredItems.length === 0 && (
        <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
          <div className="pointer-events-auto rounded-3xl p-7 bg-[#141622]/90 border border-white/10 backdrop-blur-2xl shadow-2xl text-center max-w-sm">
            <div className="w-12 h-12 mx-auto rounded-full bg-purple-500/10 border border-purple-500/25 flex items-center justify-center text-xl text-purple-300 shadow-[0_0_20px_rgba(168,85,247,0.25)] mb-3">
              🗺️
            </div>
            <h3 className="text-base font-bold text-white tracking-tight">Mind Map is Empty</h3>
            <p className="text-xs text-neutral-400 mt-1.5 leading-relaxed">
              Add tasks or chat with Chrona AI to visualize your week's schedule nodes here.
            </p>
            <a
              href="/chat"
              className="inline-flex items-center gap-1.5 mt-4 text-xs font-semibold px-4 py-2 rounded-full text-white bg-purple-600/30 hover:bg-purple-600/45 border border-purple-500/40 shadow-sm transition-all active:scale-95"
            >
              <span>+</span>
              <span>Open Chrona AI</span>
            </a>
          </div>
        </div>
      )}

      {/* Full-Height Pin Board Canvas */}
      <div className="absolute inset-0 w-full h-full">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onInit={onInit}
          nodeTypes={nodeTypes}
          panOnDrag={true}
          zoomOnScroll={true}
          panOnScroll={false}
          zoomOnPinch={true}
          preventScrolling={true}
          minZoom={0.2}
          maxZoom={2.0}
          proOptions={{ hideAttribution: true }}
        >
          <Background color="rgba(192, 132, 252, 0.16)" gap={24} size={1.4} variant="dots" />
        </ReactFlow>
      </div>

      {/* Explanation Modal */}
      {explainData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-md animate-fade-in">
          <div
            className="border border-white/15 rounded-3xl p-6 max-w-md w-full shadow-2xl relative bg-[#141624]/90 backdrop-blur-2xl"
          >
            <button
              onClick={() => setExplainData(null)}
              className="absolute top-4 right-4 text-slate-400 hover:text-white text-base transition-colors"
            >
              ✕
            </button>
            <div className="flex items-center gap-2 mb-2 text-purple-400">
              <span className="text-lg">💡</span>
              <h3 className="font-bold text-xs tracking-wider uppercase font-mono">Chrona Decision Reasoning</h3>
            </div>
            <h4 className="text-base font-semibold text-white mb-2">{explainData.item?.title}</h4>
            <p className="text-xs text-slate-300 leading-relaxed mb-4 whitespace-pre-wrap">
              {explainData.explanation || explainData.item?.completion_note}
            </p>
            {explainData.factors && explainData.factors.length > 0 && (
              <div className="space-y-1.5 mb-5 bg-white/[0.03] p-3 rounded-2xl border border-white/5">
                <p className="text-[10px] uppercase font-bold text-purple-300 font-mono">Decision Factors:</p>
                {explainData.factors.map((f, i) => (
                  <div key={i} className="text-xs text-purple-100/90 flex items-center gap-2">
                    <span className="text-purple-400 text-[10px]">✦</span>
                    <span>{f}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-white/10">
              <button
                onClick={() => setExplainData(null)}
                className="px-4 py-1.5 rounded-full text-xs font-semibold bg-white/10 text-white hover:bg-white/20 transition-all"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Export Wrapped in ReactFlowProvider ───────────────────────────────────────
export default function CalendarMindmap() {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)

  const loadSchedule = useCallback(async () => {
    try {
      setLoading(true)
      const [resSched, resEvt] = await Promise.all([
        api.scheduleItems().catch(() => ({ items: [] })),
        api.events().catch(() => ({ events: [] })),
      ])

      const schedItems = resSched.items || []
      const evtItems = (resEvt.events || []).map((e) => ({
        id: e.id,
        title: e.title,
        task_type: e.task_type || e.category || 'task',
        priority: e.priority || 3,
        duration_minutes: e.duration_minutes || (e.prep_hours ? e.prep_hours * 60 : 60),
        start_time: e.event_datetime || e.fixed_start,
        end_time: e.fixed_end,
        deadline: e.deadline,
        status: e.status || 'scheduled',
      }))

      const combined = []
      const existingKeys = new Set()
      for (const it of [...schedItems, ...evtItems]) {
        const t = (it.title || '').trim().toLowerCase()
        if (!t || ['pending task', 'untitled', 'task', 'undefined', 'null'].includes(t)) continue
        if (it.status === 'cancelled') continue
        const key = it.id || `${t}-${it.start_time || ''}`
        if (!existingKeys.has(key)) {
          existingKeys.add(key)
          combined.push(it)
        }
      }

      setItems(combined)
    } catch (e) {
      console.error('Failed to load schedule items:', e)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadSchedule()
    const onUpdated = () => loadSchedule()
    window.addEventListener('chrona-schedule-updated', onUpdated)
    return () => window.removeEventListener('chrona-schedule-updated', onUpdated)
  }, [loadSchedule])

  if (loading && items.length === 0) {
    return (
      <div
        className="flex-1 flex items-center justify-center backdrop-blur-sm"
        style={{ background: '#0c0d10' }}
      >
        <div className="flex flex-col items-center gap-3">
          <div className="w-8 h-8 border-2 border-cyan-400 border-t-transparent rounded-full animate-spin" />
          <p className="text-xs text-cyan-300 font-mono">Loading pin board...</p>
        </div>
      </div>
    )
  }

  return (
    <ReactFlowProvider>
      <MindmapFlow items={items} loadSchedule={loadSchedule} />
    </ReactFlowProvider>
  )
}
