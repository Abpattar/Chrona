"""
Chrona Persistent Local SQLite Store + Credential Encryption
=============================================================
Provides durable, ACID-compliant persistence for user accounts metadata,
phone OTP verifications, calendar integrations, deduplicated external events,
notification delivery logs, and Cronos repair audit logs.

Automatically uses SQLite at backend/chrona_local.db (and mirrors to Supabase
when optional v4 tables are present in the user's Supabase project).
Sensitive OAuth tokens / webhook secrets are encrypted at rest with Fernet.
"""
import os
import json
import uuid
import hmac
import base64
import hashlib
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Optional, List, Dict, Any
from cryptography.fernet import Fernet, InvalidToken

DB_PATH = os.getenv("CHRONA_LOCAL_DB_PATH") or os.path.join(
    os.path.dirname(os.path.dirname(__file__)), "chrona_local.db"
)
_LOCK = threading.RLock()


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _get_fernet() -> Fernet:
    raw = (
        os.getenv("CHRONA_ENCRYPTION_KEY")
        or os.getenv("CHRONA_JWT_SECRET")
        or os.getenv("SUPABASE_SERVICE_KEY")
        or os.getenv("SUPABASE_ANON_KEY")
        or "chrona-dev-secret-change-in-prod"
    )
    digest = hashlib.sha256(raw.encode("utf-8")).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_secret(plaintext: str) -> str:
    if not plaintext:
        return ""
    return _get_fernet().encrypt(plaintext.encode("utf-8")).decode("utf-8")


def decrypt_secret(ciphertext: str) -> str:
    if not ciphertext:
        return ""
    try:
        return _get_fernet().decrypt(ciphertext.encode("utf-8")).decode("utf-8")
    except (InvalidToken, Exception):
        return ""


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_local_db() -> None:
    with _LOCK:
        conn = _connect()
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS local_users (
                    user_id TEXT PRIMARY KEY,
                    email TEXT UNIQUE NOT NULL,
                    password_hash TEXT NOT NULL,
                    full_name TEXT DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS user_accounts_meta (
                    user_id TEXT PRIMARY KEY,
                    email TEXT,
                    full_name TEXT DEFAULT '',
                    avatar_url TEXT DEFAULT '',
                    oauth_provider TEXT DEFAULT '',
                    is_guest INTEGER DEFAULT 0,
                    phone_number TEXT,
                    phone_verified INTEGER DEFAULT 0,
                    whatsapp_opt_in INTEGER DEFAULT 1,
                    sms_opt_in INTEGER DEFAULT 1,
                    notification_channel TEXT DEFAULT 'whatsapp',
                    timezone TEXT DEFAULT 'Asia/Kolkata',
                    wake_time TEXT DEFAULT '07:30',
                    sleep_time TEXT DEFAULT '23:00',
                    ics_feed_token TEXT UNIQUE,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS phone_verifications (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    phone_e164 TEXT NOT NULL,
                    channel TEXT DEFAULT 'sms',
                    otp_hash TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    attempts INTEGER DEFAULT 0,
                    verified INTEGER DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS calendar_integrations (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    display_name TEXT DEFAULT '',
                    status TEXT DEFAULT 'connected',
                    config_json TEXT DEFAULT '{}',
                    credentials_enc TEXT DEFAULT '',
                    last_synced_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE (user_id, provider)
                );

                CREATE TABLE IF NOT EXISTS external_events (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    external_event_id TEXT NOT NULL,
                    schedule_item_id TEXT,
                    title TEXT NOT NULL,
                    start_time TEXT NOT NULL,
                    end_time TEXT NOT NULL,
                    location TEXT DEFAULT '',
                    is_fixed INTEGER DEFAULT 1,
                    etag TEXT DEFAULT '',
                    raw_payload TEXT DEFAULT '{}',
                    synced_at TEXT NOT NULL,
                    UNIQUE (user_id, provider, external_event_id)
                );

                CREATE TABLE IF NOT EXISTS notification_logs (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    channel TEXT NOT NULL,
                    recipient TEXT DEFAULT '',
                    title TEXT NOT NULL,
                    body TEXT NOT NULL,
                    event_type TEXT DEFAULT 'schedule_update',
                    status TEXT NOT NULL,
                    provider_message_id TEXT,
                    error_detail TEXT,
                    metadata_json TEXT DEFAULT '{}',
                    read_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS repair_logs (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    disruption_title TEXT NOT NULL,
                    disruption_start TEXT,
                    disruption_end TEXT,
                    affected_tasks_json TEXT NOT NULL,
                    changes_json TEXT NOT NULL,
                    explanation TEXT NOT NULL,
                    notification_sent INTEGER DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS local_schedule_items (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    task_type TEXT DEFAULT 'task',
                    start_time TEXT,
                    end_time TEXT,
                    deadline TEXT,
                    priority INTEGER DEFAULT 3,
                    flexibility INTEGER DEFAULT 1,
                    controllability TEXT DEFAULT 'personal',
                    movability TEXT DEFAULT 'fluid',
                    effort_level TEXT DEFAULT 'medium',
                    life_significance TEXT DEFAULT 'normal',
                    location TEXT DEFAULT 'home',
                    duration_minutes INTEGER DEFAULT 60,
                    status TEXT DEFAULT 'scheduled',
                    auto_rescheduled INTEGER DEFAULT 0,
                    strict_time INTEGER DEFAULT 0,
                    skip_recovery_buffer INTEGER DEFAULT 0,
                    completion_note TEXT,
                    transition_reason TEXT,
                    external_source TEXT,
                    external_event_id TEXT,
                    action_links_json TEXT DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                """
            )
            for col, col_def in (
                ("avatar_url", "TEXT DEFAULT ''"),
                ("oauth_provider", "TEXT DEFAULT ''"),
                ("is_guest", "INTEGER DEFAULT 0"),
            ):
                try:
                    conn.execute(f"ALTER TABLE user_accounts_meta ADD COLUMN {col} {col_def}")
                except sqlite3.OperationalError:
                    pass
            conn.commit()
        finally:
            conn.close()


init_local_db()


# ── Local Auth Users (Fallback when Supabase Auth unavailable) ─────────────

def hash_password(password: str, salt: Optional[str] = None) -> str:
    salt = salt or base64.b64encode(os.urandom(16)).decode("ascii")
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"pbkdf2_sha256$120000${salt}${base64.b64encode(dk).decode('ascii')}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iters_s, salt, expected_b64 = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt.encode("utf-8"), int(iters_s)
        )
        return hmac.compare_digest(base64.b64encode(dk).decode("ascii"), expected_b64)
    except Exception:
        return False


def create_local_user(email: str, password: str, full_name: str = "", user_id: Optional[str] = None) -> dict:
    uid = user_id or str(uuid.uuid4())
    now = _utc_iso()
    email_norm = email.strip().lower()
    pw_hash = hash_password(password)
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                "INSERT INTO local_users (user_id, email, password_hash, full_name, created_at) VALUES (?, ?, ?, ?, ?)",
                (uid, email_norm, pw_hash, full_name.strip(), now),
            )
            conn.commit()
        finally:
            conn.close()
    return {"user_id": uid, "email": email_norm, "full_name": full_name.strip(), "created_at": now}


def get_local_user_by_email(email: str) -> Optional[dict]:
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute(
                "SELECT * FROM local_users WHERE email = ?", (email.strip().lower(),)
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()


def get_local_user_by_id(user_id: str) -> Optional[dict]:
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute("SELECT * FROM local_users WHERE user_id = ?", (user_id,)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()


# ── User Account Metadata & Preferences ────────────────────────────────────

def get_or_create_user_meta(user_id: str, email: str = "", full_name: str = "", timezone_name: str = "Asia/Kolkata") -> dict:
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute("SELECT * FROM user_accounts_meta WHERE user_id = ?", (user_id,)).fetchone()
            if row:
                d = dict(row)
                d["phone_verified"] = bool(d.get("phone_verified"))
                d["whatsapp_opt_in"] = bool(d.get("whatsapp_opt_in"))
                d["sms_opt_in"] = bool(d.get("sms_opt_in"))
                d["is_guest"] = bool(d.get("is_guest"))
                return d
            now = _utc_iso()
            token = base64.urlsafe_b64encode(os.urandom(18)).decode("ascii").rstrip("=")
            conn.execute(
                """
                INSERT INTO user_accounts_meta
                (user_id, email, full_name, timezone, ics_feed_token, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (user_id, email.strip().lower() if email else None, full_name.strip(), timezone_name, token, now, now),
            )
            conn.commit()
            return get_or_create_user_meta(user_id, email, full_name, timezone_name)
        finally:
            conn.close()


def _ensure_meta_columns(conn: sqlite3.Connection) -> None:
    for col, col_def in (
        ("avatar_url", "TEXT DEFAULT ''"),
        ("oauth_provider", "TEXT DEFAULT ''"),
        ("is_guest", "INTEGER DEFAULT 0"),
    ):
        try:
            conn.execute(f"ALTER TABLE user_accounts_meta ADD COLUMN {col} {col_def}")
        except sqlite3.OperationalError:
            pass


def update_user_meta(user_id: str, updates: dict) -> dict:
    meta = get_or_create_user_meta(user_id)
    allowed = {
        "email", "full_name", "avatar_url", "oauth_provider", "is_guest",
        "phone_number", "phone_verified",
        "whatsapp_opt_in", "sms_opt_in", "notification_channel",
        "timezone", "wake_time", "sleep_time",
    }
    clean = {}
    for k, v in updates.items():
        if k in allowed and v is not None:
            if k in ("phone_verified", "whatsapp_opt_in", "sms_opt_in", "is_guest"):
                clean[k] = 1 if v else 0
            else:
                clean[k] = v
    if not clean:
        return meta
    clean["updated_at"] = _utc_iso()
    sets = ", ".join(f"{k} = ?" for k in clean)
    vals = list(clean.values()) + [user_id]
    with _LOCK:
        conn = _connect()
        try:
            _ensure_meta_columns(conn)
            conn.execute(f"UPDATE user_accounts_meta SET {sets} WHERE user_id = ?", vals)
            conn.commit()
        finally:
            conn.close()
    return get_or_create_user_meta(user_id)


def get_user_by_ics_token(token: str) -> Optional[dict]:
    if not token:
        return None
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute("SELECT * FROM user_accounts_meta WHERE ics_feed_token = ?", (token,)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()


# ── Phone Verifications ────────────────────────────────────────────────────

def save_phone_verification(user_id: str, phone_e164: str, channel: str, otp_hash: str, expires_at: str) -> str:
    vid = str(uuid.uuid4())
    now = _utc_iso()
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                """
                INSERT INTO phone_verifications (id, user_id, phone_e164, channel, otp_hash, expires_at, attempts, verified, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)
                """,
                (vid, user_id, phone_e164, channel, otp_hash, expires_at, now),
            )
            conn.commit()
        finally:
            conn.close()
    return vid


def get_latest_phone_verification(user_id: str, phone_e164: Optional[str] = None) -> Optional[dict]:
    with _LOCK:
        conn = _connect()
        try:
            if phone_e164:
                row = conn.execute(
                    "SELECT * FROM phone_verifications WHERE user_id = ? AND phone_e164 = ? ORDER BY created_at DESC LIMIT 1",
                    (user_id, phone_e164),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT * FROM phone_verifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
                    (user_id,),
                ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()


def increment_verification_attempt(vid: str, verified: bool = False) -> None:
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                "UPDATE phone_verifications SET attempts = attempts + 1, verified = ? WHERE id = ?",
                (1 if verified else 0, vid),
            )
            conn.commit()
        finally:
            conn.close()


# ── Calendar & App Integrations ────────────────────────────────────────────

def upsert_integration(
    user_id: str,
    provider: str,
    display_name: str = "",
    status: str = "connected",
    config: Optional[dict] = None,
    credentials: Optional[dict] = None,
    last_synced_at: Optional[str] = None,
) -> dict:
    now = _utc_iso()
    cfg_str = json.dumps(config or {})
    cred_enc = encrypt_secret(json.dumps(credentials)) if credentials is not None else None

    with _LOCK:
        conn = _connect()
        try:
            existing = conn.execute(
                "SELECT * FROM calendar_integrations WHERE user_id = ? AND provider = ?",
                (user_id, provider),
            ).fetchone()
            if existing:
                ex = dict(existing)
                new_cred = cred_enc if cred_enc is not None else ex.get("credentials_enc", "")
                new_cfg = cfg_str if config is not None else ex.get("config_json", "{}")
                new_sync = last_synced_at if last_synced_at is not None else ex.get("last_synced_at")
                conn.execute(
                    """
                    UPDATE calendar_integrations
                    SET display_name = ?, status = ?, config_json = ?, credentials_enc = ?, last_synced_at = ?, updated_at = ?
                    WHERE user_id = ? AND provider = ?
                    """,
                    (
                        display_name or ex.get("display_name", provider),
                        status,
                        new_cfg,
                        new_cred,
                        new_sync,
                        now,
                        user_id,
                        provider,
                    ),
                )
            else:
                iid = str(uuid.uuid4())
                conn.execute(
                    """
                    INSERT INTO calendar_integrations
                    (id, user_id, provider, display_name, status, config_json, credentials_enc, last_synced_at, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (iid, user_id, provider, display_name or provider, status, cfg_str, cred_enc or "", last_synced_at, now, now),
                )
            conn.commit()
        finally:
            conn.close()
    return get_integration(user_id, provider) or {}


def get_integration(user_id: str, provider: str, include_secrets: bool = False) -> Optional[dict]:
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute(
                "SELECT * FROM calendar_integrations WHERE user_id = ? AND provider = ?",
                (user_id, provider),
            ).fetchone()
            if not row:
                return None
            return _format_integration_row(dict(row), include_secrets=include_secrets)
        finally:
            conn.close()


def list_integrations(user_id: str) -> List[dict]:
    with _LOCK:
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT * FROM calendar_integrations WHERE user_id = ? ORDER BY updated_at DESC",
                (user_id,),
            ).fetchall()
            return [_format_integration_row(dict(r), include_secrets=False) for r in rows]
        finally:
            conn.close()


def delete_integration(user_id: str, provider: str) -> bool:
    with _LOCK:
        conn = _connect()
        try:
            cur = conn.execute(
                "DELETE FROM calendar_integrations WHERE user_id = ? AND provider = ?",
                (user_id, provider),
            )
            conn.execute(
                "DELETE FROM external_events WHERE user_id = ? AND provider = ?",
                (user_id, provider),
            )
            conn.commit()
            return cur.rowcount > 0
        finally:
            conn.close()


def _format_integration_row(row: dict, include_secrets: bool = False) -> dict:
    cfg = {}
    try:
        cfg = json.loads(row.get("config_json") or "{}")
    except Exception:
        cfg = {}
    out = {
        "id": row["id"],
        "user_id": row["user_id"],
        "provider": row["provider"],
        "display_name": row.get("display_name") or row["provider"],
        "status": row.get("status", "connected"),
        "config": cfg,
        "has_credentials": bool(row.get("credentials_enc")),
        "last_synced_at": row.get("last_synced_at"),
        "updated_at": row.get("updated_at"),
    }
    if include_secrets and row.get("credentials_enc"):
        try:
            out["credentials"] = json.loads(decrypt_secret(row["credentials_enc"]) or "{}")
        except Exception:
            out["credentials"] = {}
    return out


# ── Deduplicated External Events ───────────────────────────────────────────

def upsert_external_event(
    user_id: str,
    provider: str,
    external_event_id: str,
    title: str,
    start_time: str,
    end_time: str,
    schedule_item_id: Optional[str] = None,
    location: str = "",
    is_fixed: bool = True,
    etag: str = "",
    raw_payload: Optional[dict] = None,
) -> dict:
    now = _utc_iso()
    payload_str = json.dumps(raw_payload or {})
    with _LOCK:
        conn = _connect()
        try:
            existing = conn.execute(
                "SELECT * FROM external_events WHERE user_id = ? AND provider = ? AND external_event_id = ?",
                (user_id, provider, external_event_id),
            ).fetchone()
            if existing:
                ex = dict(existing)
                sched_id = schedule_item_id or ex.get("schedule_item_id")
                conn.execute(
                    """
                    UPDATE external_events
                    SET title = ?, start_time = ?, end_time = ?, location = ?, is_fixed = ?,
                        etag = ?, raw_payload = ?, schedule_item_id = ?, synced_at = ?
                    WHERE id = ?
                    """,
                    (title, start_time, end_time, location, 1 if is_fixed else 0, etag, payload_str, sched_id, now, ex["id"]),
                )
                conn.commit()
                row = conn.execute("SELECT * FROM external_events WHERE id = ?", (ex["id"],)).fetchone()
                return dict(row)
            eid = str(uuid.uuid4())
            conn.execute(
                """
                INSERT INTO external_events
                (id, user_id, provider, external_event_id, schedule_item_id, title, start_time, end_time, location, is_fixed, etag, raw_payload, synced_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (eid, user_id, provider, external_event_id, schedule_item_id, title, start_time, end_time, location, 1 if is_fixed else 0, etag, payload_str, now),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM external_events WHERE id = ?", (eid,)).fetchone()
            return dict(row)
        finally:
            conn.close()


def get_external_event(user_id: str, provider: str, external_event_id: str) -> Optional[dict]:
    with _LOCK:
        conn = _connect()
        try:
            row = conn.execute(
                "SELECT * FROM external_events WHERE user_id = ? AND provider = ? AND external_event_id = ?",
                (user_id, provider, external_event_id),
            ).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()


def list_external_events(user_id: str, provider: Optional[str] = None) -> List[dict]:
    with _LOCK:
        conn = _connect()
        try:
            if provider:
                rows = conn.execute(
                    "SELECT * FROM external_events WHERE user_id = ? AND provider = ? ORDER BY start_time ASC",
                    (user_id, provider),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM external_events WHERE user_id = ? ORDER BY start_time ASC",
                    (user_id,),
                ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()


# ── Notification Logs & In-App Inbox ───────────────────────────────────────

def log_notification(
    user_id: str,
    channel: str,
    recipient: str,
    title: str,
    body: str,
    status: str,
    event_type: str = "schedule_update",
    provider_message_id: Optional[str] = None,
    error_detail: Optional[str] = None,
    metadata: Optional[dict] = None,
) -> dict:
    nid = str(uuid.uuid4())
    now = _utc_iso()
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                """
                INSERT INTO notification_logs
                (id, user_id, channel, recipient, title, body, event_type, status, provider_message_id, error_detail, metadata_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    nid, user_id, channel, recipient or "", title, body, event_type,
                    status, provider_message_id, error_detail, json.dumps(metadata or {}), now
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM notification_logs WHERE id = ?", (nid,)).fetchone()
            return _format_notif_row(dict(row))
        finally:
            conn.close()


def list_notifications(user_id: str, limit: int = 30) -> List[dict]:
    with _LOCK:
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT * FROM notification_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
                (user_id, limit),
            ).fetchall()
            return [_format_notif_row(dict(r)) for r in rows]
        finally:
            conn.close()


def mark_notification_read(user_id: str, notification_id: Optional[str] = None) -> int:
    now = _utc_iso()
    with _LOCK:
        conn = _connect()
        try:
            if notification_id:
                cur = conn.execute(
                    "UPDATE notification_logs SET read_at = ? WHERE id = ? AND user_id = ?",
                    (now, notification_id, user_id),
                )
            else:
                cur = conn.execute(
                    "UPDATE notification_logs SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
                    (now, user_id),
                )
            conn.commit()
            return cur.rowcount
        finally:
            conn.close()


def _format_notif_row(row: dict) -> dict:
    try:
        meta = json.loads(row.get("metadata_json") or "{}")
    except Exception:
        meta = {}
    row["metadata"] = meta
    row.pop("metadata_json", None)
    return row


# ── Cronos Repair Audit Logs ───────────────────────────────────────────────

def save_repair_log(
    user_id: str,
    disruption_title: str,
    disruption_start: Optional[str],
    disruption_end: Optional[str],
    affected_tasks: List[dict],
    changes: List[dict],
    explanation: str,
    notification_sent: bool = False,
) -> dict:
    rid = str(uuid.uuid4())
    now = _utc_iso()
    with _LOCK:
        conn = _connect()
        try:
            conn.execute(
                """
                INSERT INTO repair_logs
                (id, user_id, disruption_title, disruption_start, disruption_end, affected_tasks_json, changes_json, explanation, notification_sent, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    rid, user_id, disruption_title, disruption_start, disruption_end,
                    json.dumps(affected_tasks), json.dumps(changes), explanation,
                    1 if notification_sent else 0, now
                ),
            )
            conn.commit()
            return {
                "id": rid,
                "user_id": user_id,
                "disruption_title": disruption_title,
                "disruption_start": disruption_start,
                "disruption_end": disruption_end,
                "affected_tasks": affected_tasks,
                "changes": changes,
                "explanation": explanation,
                "notification_sent": notification_sent,
                "created_at": now,
            }
        finally:
            conn.close()


def list_repair_logs(user_id: str, limit: int = 20) -> List[dict]:
    with _LOCK:
        conn = _connect()
        try:
            rows = conn.execute(
                "SELECT * FROM repair_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
                (user_id, limit),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["affected_tasks"] = json.loads(d.pop("affected_tasks_json", "[]"))
                d["changes"] = json.loads(d.pop("changes_json", "[]"))
                d["notification_sent"] = bool(d.get("notification_sent"))
                out.append(d)
            return out
        finally:
            conn.close()
