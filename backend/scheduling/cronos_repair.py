"""
Cronos Adaptive Day Repair Engine
==================================
Detects unexpected schedule disruptions, identifies affected commitments,
checks remaining free slots on the day, recalculates task priorities,
urgencies and deadlines, finds conflict-free alternative slots while
preserving fixed commitments, updates the database, explains what changed
and why, and sends the user a disruption notification.
"""
from datetime import datetime, timedelta, timezone
from typing import Optional, List, Dict, Any, Callable

from scheduling.edf import EDFScheduler, Task, TimeSlot
from scheduling.validator import validate_plan
from db.local_store import save_repair_log


def _ensure_utc(dt: datetime, default_tz: timezone = timezone.utc) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=default_tz)
    return dt.astimezone(timezone.utc)


def _parse_iso(val: Any, default_tz: timezone = timezone.utc) -> Optional[datetime]:
    if not val:
        return None
    if isinstance(val, datetime):
        return _ensure_utc(val, default_tz)
    try:
        s = str(val).strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return _ensure_utc(datetime.fromisoformat(s), default_tz)
    except Exception:
        return None


def is_fixed_commitment(item: dict) -> bool:
    if not item:
        return False
    if item.get("controllability") == "external":
        return True
    if item.get("flexibility") is False:
        return True
    if item.get("movability") == "immovable":
        return True
    tt = (item.get("task_type") or "").strip().lower()
    if tt in ("fixed", "exam", "class", "lecture", "meeting", "appointment", "family", "movie", "external_calendar"):
        return True
    title_l = (item.get("title") or "").strip().lower()
    if any(k in title_l for k in ("college", "lecture", "class", "exam", "midterm", "final", "meeting", "doctor", "dentist", "interview", "wedding")):
        if not any(sk in title_l for sk in ("study", "prep", "prepare", "revision", "homework")):
            return True
    return False


def compute_day_free_slots(
    day_date,
    occupied_items: List[dict],
    wake_time: str = "07:30",
    sleep_time: str = "23:00",
    user_tz: timezone = timezone.utc,
    min_minutes: int = 15,
) -> List[dict]:
    wh, wm = [int(x) for x in wake_time.split(":")]
    sh, sm = [int(x) for x in sleep_time.split(":")]

    day_start = datetime(day_date.year, day_date.month, day_date.day, wh, wm, 0, tzinfo=user_tz).astimezone(timezone.utc)
    day_end = datetime(day_date.year, day_date.month, day_date.day, sh, sm, 0, tzinfo=user_tz).astimezone(timezone.utc)

    busy = []
    for it in occupied_items:
        s = _parse_iso(it.get("start_time"), user_tz)
        e = _parse_iso(it.get("end_time"), user_tz)
        if s and e and e > day_start and s < day_end:
            busy.append((max(s, day_start), min(e, day_end)))

    busy.sort(key=lambda x: x[0])
    merged = []
    for bs, be in busy:
        if merged and bs <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], be))
        else:
            merged.append([bs, be])

    free_slots = []
    cursor = day_start
    for bs, be in merged:
        if bs > cursor:
            mins = int((bs - cursor).total_seconds() / 60)
            if mins >= min_minutes:
                free_slots.append({"start": cursor, "end": bs, "minutes": mins})
        cursor = max(cursor, be)

    if day_end > cursor:
        mins = int((day_end - cursor).total_seconds() / 60)
        if mins >= min_minutes:
            free_slots.append({"start": cursor, "end": day_end, "minutes": mins})

    return free_slots


def recalculate_task_metrics(item: dict, ref_time: datetime, default_deadline: datetime) -> dict:
    dur = int(item.get("duration_minutes") or 60)
    deadline = _parse_iso(item.get("deadline")) or default_deadline
    if deadline <= ref_time:
        deadline = ref_time + timedelta(hours=max(2, dur // 30))

    base_prio = int(item.get("priority") or 3)
    tt = (item.get("task_type") or "").lower()
    title_l = (item.get("title") or "").lower()

    # Elevate study/assignment priority when deadline is same-day or exam prep
    recalc_prio = base_prio
    hours_to_deadline = max(0.25, (deadline - ref_time).total_seconds() / 3600.0)
    if tt in ("study", "assignment") or any(k in title_l for k in ("study", "exam", "assignment", "lab")):
        if hours_to_deadline <= 12:
            recalc_prio = min(recalc_prio, 2)

    t_obj = Task(
        id=str(item.get("id") or "tmp"),
        title=item.get("title", "Task"),
        duration_minutes=dur,
        deadline=deadline,
        priority=recalc_prio,
        flexibility=not is_fixed_commitment(item),
    )
    urgency = round(t_obj.urgency_score(from_time=ref_time), 3)

    return {
        "task_id": item.get("id"),
        "title": item.get("title"),
        "original_priority": base_prio,
        "recalculated_priority": recalc_prio,
        "urgency_score": urgency,
        "deadline": deadline.isoformat(),
        "duration_minutes": dur,
        "fixed": is_fixed_commitment(item),
    }


def _place_in_day_slot(
    task: dict,
    day_slots: List[dict],
    prefer_time: Optional[datetime] = None,
    deadline_utc: Optional[datetime] = None,
) -> Optional[tuple]:
    dur = int(task.get("duration_minutes") or 60)
    valid = []
    for s in day_slots:
        if s["minutes"] < dur:
            continue
        if deadline_utc and (s["start"] + timedelta(minutes=dur)) > deadline_utc:
            continue
        valid.append(s)
    if not valid:
        return None
    if prefer_time:
        valid.sort(
            key=lambda s: (
                abs((s["start"] - prefer_time).total_seconds()),
                0 if s["start"] >= prefer_time else 1,
            )
        )
    chosen = valid[0]
    new_s = chosen["start"]
    new_e = new_s + timedelta(minutes=dur)
    return new_s, new_e


def detect_fixed_conflicts(fixed_items: List[dict], user_tz: timezone = timezone.utc) -> List[dict]:
    normalized = []
    for f in fixed_items:
        s = _parse_iso(f.get("start_time"), user_tz)
        e = _parse_iso(f.get("end_time"), user_tz)
        if s and e and e > s:
            normalized.append((s, e, f))
    normalized.sort(key=lambda x: x[0])
    conflicts = []
    for i in range(len(normalized)):
        s1, e1, a = normalized[i]
        for j in range(i + 1, len(normalized)):
            s2, e2, b = normalized[j]
            if s1 < e2 and e1 > s2:
                overlap_min = int((min(e1, e2) - max(s1, s2)).total_seconds() / 60)
                conflicts.append({
                    "a_id": a.get("id") or a.get("title"),
                    "a_title": a.get("title") or "Fixed commitment",
                    "b_id": b.get("id") or b.get("title"),
                    "b_title": b.get("title") or "Fixed commitment",
                    "overlap_minutes": overlap_min,
                    "message": f"Fixed commitments overlap: '{a.get('title')}' and '{b.get('title')}' ({overlap_min}m conflict).",
                })
    return conflicts


def run_cronos_day_repair(
    user_id: str,
    all_items: List[dict],
    disruption_item: Optional[dict] = None,
    wake_time: str = "07:30",
    sleep_time: str = "23:00",
    user_tz: timezone = timezone.utc,
    patch_fn: Optional[Callable] = None,
    notify_fn: Optional[Callable] = None,
    auto_apply: bool = True,
) -> dict:
    """
    Full Cronos Adaptive Day Repair pipeline:
    1. Identify disruption (or detect existing overlaps on the target day).
    2. Separate fixed commitments (including the disruption if external/meeting) from flexible tasks.
    3. Identify directly affected tasks.
    4. Compute remaining free slots on the day.
    5. Recalculate task priorities, urgencies, and deadlines.
    6. Place affected tasks into conflict-free alternative slots (falling back to multi-task EDF re-pack or next day if full).
    7. Validate entire day plan with independent validator.
    8. Persist changes, write audit log, generate explanation, and notify user.
    """
    active = [
        it for it in all_items
        if isinstance(it, dict)
        and it.get("status") != "cancelled"
        and _parse_iso(it.get("start_time"), user_tz) is not None
        and _parse_iso(it.get("end_time"), user_tz) is not None
    ]
    if disruption_item and isinstance(disruption_item, dict) and _parse_iso(disruption_item.get("start_time"), user_tz):
        if not any(it.get("id") == disruption_item.get("id") for it in active if disruption_item.get("id")):
            active.append(disruption_item)

    # Determine target day from disruption_item or first conflicting pair
    target_dt = None
    if disruption_item:
        target_dt = _parse_iso(disruption_item.get("start_time"), user_tz)

    if not target_dt:
        # Scan active items for any overlap
        sorted_items = sorted(active, key=lambda x: _parse_iso(x["start_time"], user_tz))
        for i in range(len(sorted_items)):
            s1 = _parse_iso(sorted_items[i]["start_time"], user_tz)
            e1 = _parse_iso(sorted_items[i]["end_time"], user_tz)
            for j in range(i + 1, len(sorted_items)):
                s2 = _parse_iso(sorted_items[j]["start_time"], user_tz)
                e2 = _parse_iso(sorted_items[j]["end_time"], user_tz)
                if s1 < e2 and e1 > s2:
                    target_dt = s2
                    # Anchor is the fixed/higher-priority item
                    if is_fixed_commitment(sorted_items[j]) and not is_fixed_commitment(sorted_items[i]):
                        disruption_item = sorted_items[j]
                    elif is_fixed_commitment(sorted_items[i]):
                        disruption_item = sorted_items[i]
                    else:
                        disruption_item = sorted_items[j]
                    break
            if target_dt:
                break

    if not target_dt:
        return {
            "repaired": False,
            "conflicts_detected": 0,
            "affected_tasks": [],
            "preserved_commitments": [],
            "changes": [],
            "explanation": "No schedule conflicts or disruptions detected for your day.",
            "notification": None,
        }

    target_date = target_dt.astimezone(user_tz).date()
    day_items = [
        it for it in active
        if _parse_iso(it["start_time"], user_tz).astimezone(user_tz).date() == target_date
    ]

    # Separate preserved fixed commitments vs flexible tasks
    preserved = []
    flexible = []
    for it in day_items:
        if (disruption_item and it.get("id") == disruption_item.get("id")) or is_fixed_commitment(it):
            preserved.append(it)
        else:
            flexible.append(it)

    # Identify affected tasks (conflicting with any preserved/disruption commitment or with another higher-priority task)
    affected = []
    unaffected_flex = []
    for ft in flexible:
        fs = _parse_iso(ft["start_time"], user_tz)
        fe = _parse_iso(ft["end_time"], user_tz)
        clashes = []
        for p in preserved:
            ps = _parse_iso(p["start_time"], user_tz)
            pe = _parse_iso(p["end_time"], user_tz)
            if fs < pe and fe > ps:
                clashes.append(p)
        if clashes:
            affected.append((ft, clashes))
        else:
            unaffected_flex.append(ft)

    # Also check flex-vs-flex overlaps among unaffected_flex
    unaffected_flex.sort(key=lambda x: (int(x.get("priority") or 3), _parse_iso(x["start_time"], user_tz)))
    clean_flex = []
    for ft in unaffected_flex:
        fs = _parse_iso(ft["start_time"], user_tz)
        fe = _parse_iso(ft["end_time"], user_tz)
        clashes = [cf for cf in clean_flex if fs < _parse_iso(cf["end_time"], user_tz) and fe > _parse_iso(cf["start_time"], user_tz)]
        if clashes:
            affected.append((ft, clashes))
        else:
            clean_flex.append(ft)

    if not affected:
        return {
            "repaired": False,
            "conflicts_detected": 0,
            "affected_tasks": [],
            "preserved_commitments": [
                {"id": p.get("id"), "title": p.get("title"), "start_time": p.get("start_time"), "end_time": p.get("end_time")}
                for p in preserved
            ],
            "changes": [],
            "explanation": f"Detected '{disruption_item.get('title') if disruption_item else 'new event'}' with no overlapping personal tasks.",
            "notification": None,
        }

    # Remaining available time BEFORE placing affected tasks (preserved + non-conflicting flexible tasks)
    occupied_initial = preserved + clean_flex
    free_slots_initial = compute_day_free_slots(target_date, occupied_initial, wake_time=wake_time, sleep_time=sleep_time, user_tz=user_tz)

    sh, sm = [int(x) for x in sleep_time.split(":")]
    end_of_day_utc = datetime(target_date.year, target_date.month, target_date.day, sh, sm, 0, tzinfo=user_tz).astimezone(timezone.utc)
    ref_time = _parse_iso(disruption_item.get("start_time"), user_tz) if disruption_item else datetime.now(timezone.utc)

    # Recalculate priorities, urgencies, and deadlines for all flexible tasks
    recalculated_metrics = [recalculate_task_metrics(ft, ref_time, end_of_day_utc) for ft in flexible]
    metrics_by_id = {m["task_id"]: m for m in recalculated_metrics}

    # Sort affected tasks by recalculated priority (asc) then earliest deadline
    affected.sort(key=lambda pair: (
        metrics_by_id.get(pair[0].get("id"), {}).get("recalculated_priority", 3),
        metrics_by_id.get(pair[0].get("id"), {}).get("deadline", end_of_day_utc.isoformat()),
    ))

    changes = []
    unschedulable_tasks = []
    planned_patches = []
    expected_durations = {}
    occupied_running = list(occupied_initial)
    other_days_items = [
        it for it in active
        if _parse_iso(it["start_time"], user_tz).astimezone(user_tz).date() != target_date
    ]

    for task, clashes in affected:
        orig_s = _parse_iso(task["start_time"], user_tz)
        orig_e = _parse_iso(task["end_time"], user_tz)
        dur = int(task.get("duration_minutes") or max(15, int((orig_e - orig_s).total_seconds() / 60)))
        dl_utc = _parse_iso(task.get("deadline"), user_tz)
        expected_durations[str(task.get("id") or task.get("title"))] = dur

        # Search waking-hour slots across a 7-day horizon without breaking sleep hours or deadlines
        placed = None
        for day_offset in range(7):
            cand_date = target_date + timedelta(days=day_offset)
            day_occ = [
                it for it in (occupied_running + other_days_items)
                if _parse_iso(it["start_time"], user_tz).astimezone(user_tz).date() == cand_date
            ]
            free_slots = compute_day_free_slots(cand_date, day_occ, wake_time=wake_time, sleep_time=sleep_time, user_tz=user_tz)
            pref = orig_s + timedelta(days=day_offset)
            placed = _place_in_day_slot(task, free_slots, prefer_time=pref, deadline_utc=dl_utc)
            if placed:
                break

        if not placed:
            unschedulable_tasks.append({
                "task_id": task.get("id"),
                "title": task.get("title"),
                "required_minutes": dur,
                "deadline": dl_utc.isoformat() if dl_utc else None,
                "reason": (
                    f"Could not place '{task.get('title')}' ({dur}m) before deadline ({dl_utc.isoformat()}) within waking hours ({wake_time}–{sleep_time})."
                    if dl_utc
                    else f"No conflict-free {dur}m slot available within 7-day waking horizon ({wake_time}–{sleep_time})."
                ),
            })
            continue

        new_s, new_e = placed
        clash_names = ", ".join(c.get("title", "commitment") for c in clashes)
        s_old_disp = orig_s.astimezone(user_tz).strftime("%I:%M %p").lstrip("0")
        e_old_disp = orig_e.astimezone(user_tz).strftime("%I:%M %p").lstrip("0")
        s_new_disp = new_s.astimezone(user_tz).strftime("%I:%M %p").lstrip("0")
        e_new_disp = new_e.astimezone(user_tz).strftime("%I:%M %p").lstrip("0")
        new_day_disp = new_s.astimezone(user_tz).strftime("%a, %b %d")

        m_info = metrics_by_id.get(task.get("id"), {})
        reason = (
            f"Moved '{task.get('title')}' from {s_old_disp}–{e_old_disp} to {new_day_disp} {s_new_disp}–{e_new_disp} "
            f"due to conflict with fixed commitment '{clash_names}'. "
            f"Recalculated priority P{m_info.get('recalculated_priority', task.get('priority', 3))} "
            f"(urgency={m_info.get('urgency_score', 0.2)})."
        )

        updated_task = {
            **task,
            "start_time": new_s.isoformat(),
            "end_time": new_e.isoformat(),
            "status": "rescheduled",
            "auto_rescheduled": True,
            "priority": m_info.get("recalculated_priority", task.get("priority", 3)),
            "completion_note": reason,
        }
        occupied_running.append(updated_task)

        if task.get("id"):
            planned_patches.append((
                task["id"],
                {
                    "start_time": orig_s.isoformat(),
                    "end_time": orig_e.isoformat(),
                    "status": task.get("status", "scheduled"),
                    "priority": task.get("priority", 3),
                    "completion_note": task.get("completion_note"),
                },
                {
                    "start_time": new_s.isoformat(),
                    "end_time": new_e.isoformat(),
                    "status": "rescheduled",
                    "auto_rescheduled": True,
                    "priority": updated_task["priority"],
                    "completion_note": reason,
                },
            ))

        changes.append({
            "task_id": task.get("id"),
            "title": task.get("title"),
            "conflicted_with": [c.get("title") for c in clashes],
            "old_start": orig_s.isoformat(),
            "old_end": orig_e.isoformat(),
            "new_start": new_s.isoformat(),
            "new_end": new_e.isoformat(),
            "old_display": f"{s_old_disp}–{e_old_disp}",
            "new_display": f"{s_new_disp}–{e_new_disp}",
            "priority": updated_task["priority"],
            "urgency_score": m_info.get("urgency_score"),
            "reason": reason,
        })

    # Validate final plan with REAL fixed anchors, REAL working windows, and duration preservation
    wh, wm = [int(x) for x in wake_time.split(":")]
    sh, sm = [int(x) for x in sleep_time.split(":")]
    working_windows = []
    for day_offset in range(7):
        d = target_date + timedelta(days=day_offset)
        w_s = datetime(d.year, d.month, d.day, wh, wm, 0, tzinfo=user_tz).astimezone(timezone.utc)
        w_e = datetime(d.year, d.month, d.day, sh, sm, 0, tzinfo=user_tz).astimezone(timezone.utc)
        if w_e <= w_s:
            w_e += timedelta(days=1)
        working_windows.append({"start": w_s.isoformat(), "end": w_e.isoformat()})

    fixed_anchors = [
        {
            "id": p.get("id") or p.get("title"),
            "start": _parse_iso(p["start_time"], user_tz).isoformat(),
            "end": _parse_iso(p["end_time"], user_tz).isoformat(),
        }
        for p in preserved
    ]
    flex_plan = [
        {
            "task_id": it.get("id") or it.get("title"),
            "start": _parse_iso(it["start_time"], user_tz).isoformat(),
            "end": _parse_iso(it["end_time"], user_tz).isoformat(),
            "deadline": _parse_iso(it["deadline"], user_tz).isoformat() if it.get("deadline") else None,
        }
        for it in (occupied_running + other_days_items)
        if not is_fixed_commitment(it) and not (disruption_item and it.get("id") == disruption_item.get("id"))
    ]
    fixed_conflicts = detect_fixed_conflicts(preserved, user_tz=user_tz)
    validation = validate_plan(
        flex_plan,
        fixed_anchors,
        working_windows,
        expected_durations=expected_durations,
        check_fixed_internal=True,
    )
    validation["fixed_conflicts"] = fixed_conflicts

    # Atomic mutation with rollback only if flexible plan passed validation
    if auto_apply and patch_fn and planned_patches and validation.get("flex_valid", validation["valid"]):
        applied_originals = []
        try:
            for tid, orig_payload, new_payload in planned_patches:
                patch_fn(tid, new_payload)
                applied_originals.append((tid, orig_payload))
        except Exception:
            for tid, orig_payload in reversed(applied_originals):
                try:
                    patch_fn(tid, orig_payload)
                except Exception:
                    pass
            raise

    preserved_summary = [
        {
            "id": p.get("id"),
            "title": p.get("title"),
            "start_time": p.get("start_time"),
            "end_time": p.get("end_time"),
            "display": f"{_parse_iso(p['start_time'], user_tz).astimezone(user_tz).strftime('%I:%M %p').lstrip('0')}–{_parse_iso(p['end_time'], user_tz).astimezone(user_tz).strftime('%I:%M %p').lstrip('0')}",
        }
        for p in sorted(preserved, key=lambda x: _parse_iso(x["start_time"], user_tz))
    ]
    free_summary = [
        {
            "start": s["start"].isoformat(),
            "end": s["end"].isoformat(),
            "minutes": s["minutes"],
            "display": f"{s['start'].astimezone(user_tz).strftime('%I:%M %p').lstrip('0')}–{s['end'].astimezone(user_tz).strftime('%I:%M %p').lstrip('0')} ({s['minutes']}m)",
        }
        for s in free_slots_initial
    ]

    disruption_title = disruption_item.get("title") if disruption_item else "Unexpected schedule change"
    preserved_str = ", ".join(f"{p['title']} ({p['display']})" for p in preserved_summary)
    changes_str = " ".join(
        f"Moved '{c['title']}' from {c['old_display']} to {c['new_display']} (conflict with {', '.join(c['conflicted_with'])})."
        for c in changes
    )
    explanation = (
        f"Cronos Adaptive Day Repair: Detected '{disruption_title}'. "
        f"Preserved fixed commitments: {preserved_str}. "
        f"Checked available free slots ({', '.join(f['display'] for f in free_summary) or 'next day'}) and recalculated priorities/urgencies. "
        f"{changes_str}"
    )

    notif_res = None
    if auto_apply and notify_fn:
        notif_title = f"Schedule Repaired: {disruption_title}"
        notif_body = f"{changes_str} Fixed commitments ({preserved_str}) were preserved."
        notif_res = notify_fn(
            user_id=user_id,
            title=notif_title,
            body=notif_body,
            event_type="cronos_repair",
            metadata={"changes": changes, "preserved": preserved_summary},
        )

    if auto_apply:
        save_repair_log(
            user_id=user_id,
            disruption_title=disruption_title,
            disruption_start=disruption_item.get("start_time") if disruption_item else None,
            disruption_end=disruption_item.get("end_time") if disruption_item else None,
            affected_tasks=[m for m in recalculated_metrics],
            changes=changes,
            explanation=explanation,
            notification_sent=bool(notif_res and (notif_res.get("external_delivered") or notif_res.get("in_app_saved"))),
        )

    return {
        "repaired": len(changes) > 0,
        "conflicts_detected": len(changes) + len(unschedulable_tasks) + len(fixed_conflicts),
        "disruption": {
            "id": disruption_item.get("id") if disruption_item else None,
            "title": disruption_title,
            "start_time": disruption_item.get("start_time") if disruption_item else None,
            "end_time": disruption_item.get("end_time") if disruption_item else None,
        },
        "preserved_commitments": preserved_summary,
        "fixed_conflicts": fixed_conflicts,
        "available_slots_found": free_summary,
        "recalculated_tasks": recalculated_metrics,
        "affected_tasks": [c["title"] for c in changes],
        "unschedulable_tasks": unschedulable_tasks,
        "changes": changes,
        "validation": validation,
        "explanation": explanation,
        "notification": notif_res,
    }
