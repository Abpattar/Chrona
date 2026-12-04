"""
Chrona Real-World Calendar & Free App Integrations
===================================================
Integrates free real-world services cleanly without duplicates:
1. Google Calendar OAuth 2.0 (bidirectional sync when GOOGLE_CLIENT_ID/SECRET configured)
2. Universal ICS / iCal Sync (Google Calendar secret ICS link, Apple, Outlook, college timetables) + live .ics export feed
3. Todoist Free Personal API sync (when user supplies personal API token)
4. Free Webhook / n8n / IFTTT / ntfy.sh bridge
5. Context-aware free action connectors for Food Delivery (Swiggy/Zomato/UberEats/Blinkit),
   Amazon / Package Delivery window parsing & tracking links, Maps commute links, and Focus Timer.
"""
import os
import re
import uuid
import hashlib
import urllib.parse
import requests
from datetime import datetime, timedelta, timezone
from typing import Optional, List, Dict, Any

from db.local_store import (
    upsert_integration,
    get_integration,
    list_integrations,
    delete_integration,
    upsert_external_event,
    get_external_event,
    list_external_events,
    get_or_create_user_meta,
)

GOOGLE_CLIENT_ID = (os.getenv("GOOGLE_CLIENT_ID") or "").strip()
GOOGLE_CLIENT_SECRET = (os.getenv("GOOGLE_CLIENT_SECRET") or "").strip()
GOOGLE_REDIRECT_URI = (os.getenv("GOOGLE_REDIRECT_URI") or "http://localhost:8000/api/integrations/google/callback").strip()
GOOGLE_SCOPES = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly"


# ── Free Smart Action Connectors for Tasks ─────────────────────────────────

def get_task_action_links(task: dict) -> List[dict]:
    """
    Generate honest, free, actionable app integrations/deep-links for a task based on its domain.
    """
    title = (task.get("title") or "").strip()
    t_low = title.lower()
    t_type = (task.get("task_type") or "").lower()
    loc = (task.get("location") or task.get("venue") or "").strip()
    links = []

    # 1. Focus Timer (built-in Chrona Pomodoro/Focus Timer for study, assignments, work)
    if t_type in ("study", "assignment", "work", "project", "research") or any(
        k in t_low for k in ("study", "exam", "prep", "assignment", "code", "project", "homework", "read")
    ):
        links.append({
            "app": "chrona_timer",
            "label": "Start Focus Timer",
            "kind": "internal_timer",
            "duration_minutes": int(task.get("duration_minutes") or 60),
        })

    # 2. Food Delivery & Groceries (Swiggy / Zomato / Blinkit / UberEats free deep-links)
    if any(k in t_low for k in ("lunch", "dinner", "breakfast", "food", "order meal", "swiggy", "zomato", "ubereats", "doordash")):
        q = urllib.parse.quote_plus(title)
        links.append({"app": "swiggy", "label": "Order on Swiggy", "url": f"https://www.swiggy.com/search?query={q}", "kind": "external"})
        links.append({"app": "zomato", "label": "Order on Zomato", "url": f"https://www.zomato.com/search?q={q}", "kind": "external"})
    if any(k in t_low for k in ("grocer", "milk", "vegetables", "blinkit", "zepto", "instamart", "supermarket")):
        q = urllib.parse.quote_plus(title.replace("buy", "").strip() or "groceries")
        links.append({"app": "blinkit", "label": "Quick Groceries (Blinkit)", "url": f"https://blinkit.com/s/?q={q}", "kind": "external"})

    # 3. Amazon / Package Delivery Tracking
    if any(k in t_low for k in ("amazon", "package", "parcel", "delivery", "flipkart", "courier", "order")):
        links.append({"app": "amazon_orders", "label": "Track Amazon Orders", "url": "https://www.amazon.in/gp/css/order-history", "kind": "external"})

    # 4. Commute / Maps for external locations
    if loc and loc.lower() not in ("home", "unspecified", ""):
        q = urllib.parse.quote_plus(loc)
        links.append({"app": "google_maps", "label": f"Directions ({loc})", "url": f"https://www.google.com/maps/search/?api=1&query={q}", "kind": "external"})

    return links


# ── Amazon / Food Delivery Text & Alert Parser ─────────────────────────────

def parse_delivery_or_order_text(text: str, user_tz: timezone = timezone.utc) -> dict:
    """
    Parse a pasted Amazon / food delivery / courier SMS or email snippet into a structured Chrona task
    with a delivery time window and deep link.
    """
    raw = (text or "").strip()
    low = raw.lower()
    now_local = datetime.now(user_tz)

    is_amazon = "amazon" in low or "package" in low or "parcel" in low or "flipkart" in low or "awb" in low or "tracking" in low
    is_food = any(k in low for k in ("swiggy", "zomato", "ubereats", "doordash", "food", "dinner", "lunch", "grocer", "blinkit", "zepto"))

    target_date = now_local.date()
    if "tomorrow" in low:
        target_date = target_date + timedelta(days=1)

    hour, minute = (now_local.hour + 1) % 24, 0
    if hour < 8:
        hour = 10
    m = re.search(r'(\d{1,2})(?::(\d{2}))?\s*(am|pm)', low)
    if m:
        hour = int(m.group(1))
        minute = int(m.group(2) or 0)
        ap = m.group(3)
        if ap == "pm" and hour < 12:
            hour += 12
        elif ap == "am" and hour == 12:
            hour = 0

    start_utc = datetime(target_date.year, target_date.month, target_date.day, hour, minute, 0, tzinfo=user_tz).astimezone(timezone.utc)
    dur = 30 if is_amazon or is_food else 45
    end_utc = start_utc + timedelta(minutes=dur)

    if is_amazon:
        title = "Receive Amazon Package" if "amazon" in low else "Receive Package Delivery"
        task_type = "errand"
    elif is_food:
        title = "Food / Grocery Delivery"
        task_type = "meal"
    else:
        title = raw[:60]
        task_type = "errand"

    task = {
        "title": title,
        "task_type": task_type,
        "start_time": start_utc.isoformat(),
        "end_time": end_utc.isoformat(),
        "duration_minutes": dur,
        "priority": 2,
        "flexibility": False if (is_amazon or is_food) else True,
        "controllability": "external" if is_amazon else "personal",
        "location": "home",
        "completion_note": f"Imported from delivery alert: {raw[:120]}",
    }
    task["action_links"] = get_task_action_links(task)
    return task


# ── RFC 5545 ICS / iCalendar Parser & Generator ────────────────────────────

def _parse_ics_dt(val: str, default_tz: timezone = timezone.utc) -> Optional[datetime]:
    v = (val or "").strip()
    if not v:
        return None
    # Strip VALUE=DATE or TZID=... prefix handled by caller
    try:
        if v.endswith("Z"):
            return datetime.strptime(v, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        if "T" in v:
            dt = datetime.strptime(v[:15], "%Y%m%dT%H%M%S")
            return dt.replace(tzinfo=default_tz).astimezone(timezone.utc)
        if len(v) == 8 and v.isdigit():
            dt = datetime.strptime(v, "%Y%m%d")
            return dt.replace(hour=9, minute=0, tzinfo=default_tz).astimezone(timezone.utc)
    except Exception:
        pass
    return None


def parse_ics_content(ics_text: str, default_tz: timezone = timezone.utc) -> List[dict]:
    """Parse VEVENT blocks from an ICS calendar string cleanly (handles folded lines)."""
    if not ics_text or "BEGIN:VEVENT" not in ics_text:
        return []

    # Unfold RFC 5545 lines (CRLF + space/tab)
    unfolded = re.sub(r"\r?\n[ \t]", "", ics_text)
    events = []
    in_event = False
    cur: Dict[str, str] = {}

    for line in unfolded.splitlines():
        line = line.strip()
        if line == "BEGIN:VEVENT":
            in_event = True
            cur = {}
            continue
        if line == "END:VEVENT":
            if in_event and cur.get("SUMMARY") and cur.get("DTSTART"):
                s_dt = _parse_ics_dt(cur.get("DTSTART", ""), default_tz)
                e_dt = _parse_ics_dt(cur.get("DTEND", ""), default_tz)
                if s_dt:
                    if not e_dt or e_dt <= s_dt:
                        e_dt = s_dt + timedelta(minutes=60)
                    uid = cur.get("UID") or hashlib.sha256(f"{cur['SUMMARY']}:{s_dt.isoformat()}".encode()).hexdigest()[:24]
                    events.append({
                        "external_event_id": uid,
                        "title": cur["SUMMARY"].replace("\\,", ",").replace("\\n", " ").strip(),
                        "start_time": s_dt.isoformat(),
                        "end_time": e_dt.isoformat(),
                        "duration_minutes": max(15, int((e_dt - s_dt).total_seconds() / 60)),
                        "location": cur.get("LOCATION", "").replace("\\,", ",").strip(),
                        "description": cur.get("DESCRIPTION", "").replace("\\n", " ").strip(),
                    })
            in_event = False
            cur = {}
            continue
        if in_event and ":" in line:
            key_part, val = line.split(":", 1)
            prop_name = key_part.split(";", 1)[0].upper()
            cur[prop_name] = val

    return events


def generate_user_ics_feed(user_id: str, schedule_items: List[dict]) -> str:
    """Export user's Chrona schedule items as a standard RFC 5545 .ics calendar feed."""
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Chrona AI//Adaptive Schedule//EN",
        "CALSCALE:GREGORIAN",
        "X-WR-CALNAME:Chrona Schedule",
    ]
    now_stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    for it in schedule_items:
        if it.get("status") == "cancelled" or not it.get("start_time"):
            continue
        try:
            s_dt = datetime.fromisoformat(str(it["start_time"]).replace("Z", "+00:00")).astimezone(timezone.utc)
            e_dt = (
                datetime.fromisoformat(str(it["end_time"]).replace("Z", "+00:00")).astimezone(timezone.utc)
                if it.get("end_time")
                else s_dt + timedelta(minutes=int(it.get("duration_minutes") or 60))
            )
        except Exception:
            continue
        uid = it.get("external_event_id") or f"chrona-{it.get('id', uuid.uuid4())}@chrona.ai"
        summary = (it.get("title") or "Chrona Task").replace("\n", " ").replace(",", "\\,")
        desc = (it.get("completion_note") or f"Chrona priority P{it.get('priority', 3)}").replace("\n", "\\n").replace(",", "\\,")
        lines.extend([
            "BEGIN:VEVENT",
            f"UID:{uid}",
            f"DTSTAMP:{now_stamp}",
            f"DTSTART:{s_dt.strftime('%Y%m%dT%H%M%SZ')}",
            f"DTEND:{e_dt.strftime('%Y%m%dT%H%M%SZ')}",
            f"SUMMARY:{summary}",
            f"DESCRIPTION:{desc}",
            "END:VEVENT",
        ])
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


# ── Google Calendar OAuth 2.0 & API Sync ───────────────────────────────────

def get_google_oauth_status() -> dict:
    return {
        "oauth_configured": bool(GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET),
        "redirect_uri": GOOGLE_REDIRECT_URI,
    }


def build_google_auth_url(user_id: str) -> str:
    if not GOOGLE_CLIENT_ID or not GOOGLE_CLIENT_SECRET:
        raise ValueError("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured in .env for OAuth sync (or use free Google Calendar Secret ICS URL).")
    params = {
        "client_id": GOOGLE_CLIENT_ID,
        "redirect_uri": GOOGLE_REDIRECT_URI,
        "response_type": "code",
        "scope": GOOGLE_SCOPES,
        "access_type": "offline",
        "prompt": "consent",
        "state": user_id,
    }
    return f"https://accounts.google.com/o/oauth2/v2/auth?{urllib.parse.urlencode(params)}"


def exchange_google_code(user_id: str, code: str) -> dict:
    if not GOOGLE_CLIENT_ID or not GOOGLE_CLIENT_SECRET:
        raise ValueError("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET not configured")
    resp = requests.post(
        "https://oauth2.googleapis.com/token",
        data={
            "code": code,
            "client_id": GOOGLE_CLIENT_ID,
            "client_secret": GOOGLE_CLIENT_SECRET,
            "redirect_uri": GOOGLE_REDIRECT_URI,
            "grant_type": "authorization_code",
        },
        timeout=10,
    )
    if not resp.ok:
        raise RuntimeError(f"Google token exchange failed: {resp.text[:250]}")
    tok = resp.json()
    return upsert_integration(
        user_id=user_id,
        provider="google_calendar",
        display_name="Google Calendar",
        status="connected",
        config={"calendar_id": "primary"},
        credentials={
            "access_token": tok.get("access_token"),
            "refresh_token": tok.get("refresh_token"),
            "expires_at": (datetime.now(timezone.utc) + timedelta(seconds=int(tok.get("expires_in", 3600)))).isoformat(),
        },
    )


def _get_google_access_token(user_id: str) -> str:
    integ = get_integration(user_id, "google_calendar", include_secrets=True)
    if not integ or integ.get("status") != "connected":
        raise ValueError("Google Calendar is not connected for this user.")
    creds = integ.get("credentials") or {}
    access_token = creds.get("access_token")
    refresh_token = creds.get("refresh_token")
    exp_str = creds.get("expires_at")

    needs_refresh = False
    if exp_str:
        try:
            if datetime.now(timezone.utc) >= datetime.fromisoformat(exp_str) - timedelta(minutes=2):
                needs_refresh = True
        except Exception:
            pass

    if (not access_token or needs_refresh) and refresh_token and GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET:
        r = requests.post(
            "https://oauth2.googleapis.com/token",
            data={
                "client_id": GOOGLE_CLIENT_ID,
                "client_secret": GOOGLE_CLIENT_SECRET,
                "refresh_token": refresh_token,
                "grant_type": "refresh_token",
            },
            timeout=10,
        )
        if r.ok:
            td = r.json()
            access_token = td.get("access_token")
            creds["access_token"] = access_token
            creds["expires_at"] = (datetime.now(timezone.utc) + timedelta(seconds=int(td.get("expires_in", 3600)))).isoformat()
            upsert_integration(user_id, "google_calendar", credentials=creds)

    if not access_token:
        raise ValueError("Google Calendar access token missing or expired. Please reconnect.")
    return access_token


def fetch_google_calendar_events(user_id: str, days_ahead: int = 14) -> List[dict]:
    token = _get_google_access_token(user_id)
    now = datetime.now(timezone.utc)
    params = {
        "timeMin": (now - timedelta(days=1)).isoformat(),
        "timeMax": (now + timedelta(days=days_ahead)).isoformat(),
        "singleEvents": "true",
        "orderBy": "startTime",
        "maxResults": 250,
    }
    resp = requests.get(
        "https://www.googleapis.com/calendar/v3/calendars/primary/events",
        headers={"Authorization": f"Bearer {token}"},
        params=params,
        timeout=10,
    )
    if not resp.ok:
        raise RuntimeError(f"Google Calendar fetch failed ({resp.status_code}): {resp.text[:250]}")

    items = resp.json().get("items") or []
    parsed = []
    for ev in items:
        if ev.get("status") == "cancelled":
            continue
        start_raw = (ev.get("start") or {}).get("dateTime") or (ev.get("start") or {}).get("date")
        end_raw = (ev.get("end") or {}).get("dateTime") or (ev.get("end") or {}).get("date")
        if not start_raw:
            continue
        if len(start_raw) == 10:
            start_raw = f"{start_raw}T09:00:00Z"
        if not end_raw:
            end_raw = start_raw
        elif len(end_raw) == 10:
            end_raw = f"{end_raw}T10:00:00Z"
        parsed.append({
            "external_event_id": ev["id"],
            "title": ev.get("summary") or "Calendar Event",
            "start_time": start_raw,
            "end_time": end_raw,
            "location": ev.get("location") or "",
            "etag": ev.get("etag") or "",
            "is_chrona_origin": bool(((ev.get("extendedProperties") or {}).get("private") or {}).get("chrona_id")),
        })
    return parsed


def push_item_to_google_calendar(user_id: str, item: dict) -> Optional[dict]:
    """Push or update a Chrona schedule item in Google Calendar idempotently (no duplicates)."""
    integ = get_integration(user_id, "google_calendar", include_secrets=True)
    if not integ or integ.get("status") != "connected":
        return None
    if item.get("external_source") == "google_calendar":
        return None  # Don't echo Google-originated events back as duplicates
    token = _get_google_access_token(user_id)

    ext_id = f"chrona-{item.get('id')}"
    existing_ext = get_external_event(user_id, "google_calendar_push", ext_id)
    body = {
        "summary": item.get("title", "Chrona Task"),
        "description": item.get("completion_note") or f"Scheduled by Chrona (Priority {item.get('priority', 3)})",
        "start": {"dateTime": item["start_time"]},
        "end": {"dateTime": item["end_time"]},
        "extendedProperties": {"private": {"chrona_id": str(item.get("id"))}},
    }
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}

    if existing_ext and existing_ext.get("raw_payload"):
        import json
        g_id = json.loads(existing_ext["raw_payload"]).get("google_event_id")
        if g_id:
            r = requests.patch(
                f"https://www.googleapis.com/calendar/v3/calendars/primary/events/{g_id}",
                headers=headers,
                json=body,
                timeout=10,
            )
            if r.ok:
                return r.json()

    r = requests.post(
        "https://www.googleapis.com/calendar/v3/calendars/primary/events",
        headers=headers,
        json=body,
        timeout=10,
    )
    if r.ok:
        ev = r.json()
        upsert_external_event(
            user_id=user_id,
            provider="google_calendar_push",
            external_event_id=ext_id,
            schedule_item_id=item.get("id"),
            title=item.get("title", ""),
            start_time=item["start_time"],
            end_time=item["end_time"],
            raw_payload={"google_event_id": ev.get("id")},
        )
        return ev
    return None


# ── Deduplicated Calendar Sync into Chrona Schedule ────────────────────────

def sync_external_events_to_chrona(
    user_id: str,
    provider: str,
    raw_events: List[dict],
    existing_schedule: List[dict],
    save_fn,
    patch_fn,
    repair_fn=None,
    user_tz: timezone = timezone.utc,
) -> dict:
    """
    Sync external calendar events into Chrona's schedule_items WITHOUT duplicates.
    Updates changed events in place, ignores unchanged ones, and triggers Cronos Repair
    if a newly synced external commitment conflicts with a personal flexible task!
    """
    imported = 0
    updated = 0
    skipped = 0
    repairs = []

    for ev in raw_events:
        if ev.get("is_chrona_origin"):
            skipped += 1
            continue
        ext_id = ev["external_event_id"]
        existing_ext = get_external_event(user_id, provider, ext_id)

        s_dt = datetime.fromisoformat(str(ev["start_time"]).replace("Z", "+00:00")).astimezone(timezone.utc)
        e_dt = datetime.fromisoformat(str(ev["end_time"]).replace("Z", "+00:00")).astimezone(timezone.utc)
        dur = max(15, int((e_dt - s_dt).total_seconds() / 60))

        # Check if already linked to a schedule item
        linked_item = None
        if existing_ext and existing_ext.get("schedule_item_id"):
            linked_item = next((it for it in existing_schedule if it.get("id") == existing_ext["schedule_item_id"]), None)

        if not linked_item:
            # Fuzzy title+time match to avoid duplicating manually entered events
            t_low = (ev.get("title") or "").strip().lower()
            for it in existing_schedule:
                if it.get("status") == "cancelled":
                    continue
                if (it.get("title") or "").strip().lower() == t_low and it.get("start_time"):
                    it_s = datetime.fromisoformat(str(it["start_time"]).replace("Z", "+00:00")).astimezone(timezone.utc)
                    if abs((it_s - s_dt).total_seconds()) <= 1800:
                        linked_item = it
                        break

        if linked_item:
            same_time = (
                linked_item.get("start_time")
                and abs((datetime.fromisoformat(str(linked_item["start_time"]).replace("Z", "+00:00")).astimezone(timezone.utc) - s_dt).total_seconds()) < 60
                and (linked_item.get("title") or "").strip() == ev["title"].strip()
            )
            if same_time:
                upsert_external_event(
                    user_id, provider, ext_id, ev["title"], s_dt.isoformat(), e_dt.isoformat(),
                    schedule_item_id=linked_item["id"], location=ev.get("location", ""), etag=ev.get("etag", "")
                )
                skipped += 1
                continue

            patch_fn(linked_item["id"], {
                "title": ev["title"],
                "start_time": s_dt.isoformat(),
                "end_time": e_dt.isoformat(),
                "duration_minutes": dur,
                "completion_note": f"Synced from {provider}",
            })
            upsert_external_event(
                user_id, provider, ext_id, ev["title"], s_dt.isoformat(), e_dt.isoformat(),
                schedule_item_id=linked_item["id"], location=ev.get("location", ""), etag=ev.get("etag", "")
            )
            updated += 1
        else:
            new_item = {
                "user_id": user_id,
                "title": ev["title"],
                "task_type": "meeting",
                "start_time": s_dt.isoformat(),
                "end_time": e_dt.isoformat(),
                "duration_minutes": dur,
                "priority": 1,
                "flexibility": False,
                "controllability": "external",
                "movability": "immovable",
                "location": ev.get("location") or "external_venue",
                "status": "scheduled",
                "external_source": provider,
                "external_event_id": ext_id,
                "completion_note": f"Synced from {provider}",
            }
            saved = save_fn(new_item)
            if saved and saved.get("id"):
                existing_schedule.append(saved)
                upsert_external_event(
                    user_id, provider, ext_id, ev["title"], s_dt.isoformat(), e_dt.isoformat(),
                    schedule_item_id=saved["id"], location=ev.get("location", ""), etag=ev.get("etag", "")
                )
                imported += 1
                if repair_fn:
                    rep = repair_fn(saved)
                    if rep and rep.get("repaired"):
                        repairs.append(rep)

    upsert_integration(user_id, provider, last_synced_at=datetime.now(timezone.utc).isoformat())
    return {
        "provider": provider,
        "imported": imported,
        "updated": updated,
        "skipped_duplicates": skipped,
        "repairs_triggered": repairs,
    }


# ── Todoist Free Personal API Sync ─────────────────────────────────────────

def sync_todoist_tasks(user_id: str, existing_schedule: List[dict], save_fn) -> dict:
    integ = get_integration(user_id, "todoist", include_secrets=True)
    if not integ or integ.get("status") != "connected":
        raise ValueError("Todoist is not connected")
    token = (integ.get("credentials") or {}).get("api_token", "").strip()
    if not token:
        raise ValueError("Todoist API token missing")

    resp = requests.get(
        "https://api.todoist.com/rest/v2/tasks",
        headers={"Authorization": f"Bearer {token}"},
        timeout=10,
    )
    if not resp.ok:
        raise RuntimeError(f"Todoist API error ({resp.status_code}): {resp.text[:200]}")

    tasks = resp.json() or []
    imported = 0
    skipped = 0
    now_utc = datetime.now(timezone.utc)
    for t in tasks[:30]:
        tid = str(t["id"])
        if get_external_event(user_id, "todoist", tid):
            skipped += 1
            continue
        due = t.get("due") or {}
        due_dt_str = due.get("datetime") or (f"{due['date']}T18:00:00Z" if due.get("date") else None)
        s_dt = (
            datetime.fromisoformat(due_dt_str.replace("Z", "+00:00")).astimezone(timezone.utc)
            if due_dt_str
            else (now_utc + timedelta(hours=2)).replace(minute=0, second=0, microsecond=0)
        )
        e_dt = s_dt + timedelta(minutes=60)
        todoist_prio = int(t.get("priority") or 1)
        chrona_prio = max(1, min(4, 5 - todoist_prio))  # Todoist 4=urgent -> Chrona 1=critical
        saved = save_fn({
            "user_id": user_id,
            "title": t.get("content", "Todoist Task"),
            "task_type": "task",
            "start_time": s_dt.isoformat(),
            "end_time": e_dt.isoformat(),
            "deadline": due_dt_str,
            "duration_minutes": 60,
            "priority": chrona_prio,
            "flexibility": True,
            "controllability": "personal",
            "status": "scheduled",
            "external_source": "todoist",
            "external_event_id": tid,
            "completion_note": "Imported from Todoist",
        })
        if saved and saved.get("id"):
            upsert_external_event(
                user_id, "todoist", tid, t.get("content", ""), s_dt.isoformat(), e_dt.isoformat(),
                schedule_item_id=saved["id"], is_fixed=False
            )
            imported += 1

    upsert_integration(user_id, "todoist", last_synced_at=now_utc.isoformat())
    return {"provider": "todoist", "imported": imported, "skipped_duplicates": skipped}
