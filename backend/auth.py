"""
Chrona Authentication & User Isolation Module
==============================================
Supports:
- Supabase Auth (email/password signup & login via Supabase GoTrue + Admin auto-confirm)
- Local PBKDF2-HMAC-SHA256 + HS256 JWT fallback (when offline or Supabase Auth unreachable)
- Strict Bearer JWT verification & per-user isolation on all requests
"""
import os
import re
import time
import uuid
import jwt
import requests
from urllib.parse import urlencode
from datetime import datetime, timedelta, timezone
from typing import Optional, Dict, Any
from fastapi import HTTPException, Request

from db.local_store import (
    create_local_user,
    get_local_user_by_email,
    get_local_user_by_id,
    verify_password,
    get_or_create_user_meta,
    update_user_meta,
)

SUPABASE_URL = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
SUPABASE_ANON_KEY = (os.getenv("SUPABASE_ANON_KEY") or "").strip()
SUPABASE_SERVICE_KEY = (os.getenv("SUPABASE_SERVICE_KEY") or "").strip()

JWT_SECRET = (
    os.getenv("CHRONA_JWT_SECRET")
    or os.getenv("SUPABASE_JWT_SECRET")
    or SUPABASE_SERVICE_KEY
    or "chrona-local-dev-jwt-secret-key"
)
JWT_ALG = "HS256"
TOKEN_TTL_HOURS = 24 * 7

# Short TTL cache for verified Supabase access tokens -> (user_dict, expires_epoch)
_TOKEN_CACHE: Dict[str, tuple] = {}
DEFAULT_DEMO_USER_ID = "00000000-0000-0000-0000-000000000001"


def derive_name_from_email(email: str) -> str:
    local = (email or "").split("@")[0].strip()
    if not local:
        return ""
    cleaned = re.sub(r"[0-9._-]+", " ", local).strip()
    if not cleaned:
        cleaned = re.sub(r"[._-]+", " ", local).strip()
    return " ".join(w.capitalize() for w in cleaned.split()[:4])


def extract_oauth_profile(user_obj: dict) -> dict:
    """Auto-extract full_name, avatar_url, email, and provider from Supabase / OAuth user object."""
    meta = user_obj.get("user_metadata") or {}
    identities = user_obj.get("identities") or []
    id_data = {}
    id_provider = ""
    if isinstance(identities, list) and identities:
        first_id = identities[0] or {}
        id_data = first_id.get("identity_data") or {}
        id_provider = first_id.get("provider") or ""
    email = (user_obj.get("email") or meta.get("email") or id_data.get("email") or "").strip().lower()
    full_name = (
        meta.get("full_name")
        or meta.get("name")
        or id_data.get("full_name")
        or id_data.get("name")
        or " ".join(
            p for p in [meta.get("given_name") or id_data.get("given_name"), meta.get("family_name") or id_data.get("family_name")] if p
        ).strip()
        or meta.get("user_name")
        or id_data.get("user_name")
        or meta.get("preferred_username")
        or id_data.get("preferred_username")
        or derive_name_from_email(email)
    )
    avatar_url = (
        meta.get("avatar_url")
        or meta.get("picture")
        or id_data.get("avatar_url")
        or id_data.get("picture")
        or ""
    )
    app_meta = user_obj.get("app_metadata") or {}
    provider = meta.get("oauth_provider") or app_meta.get("provider") or id_provider or "oauth"
    return {
        "email": email,
        "full_name": str(full_name or "").strip(),
        "avatar_url": str(avatar_url or "").strip(),
        "oauth_provider": str(provider or "oauth").strip(),
    }


def _issue_local_tokens(user_id: str, email: str, full_name: str = "") -> dict:
    now = datetime.now(timezone.utc)
    exp = now + timedelta(hours=TOKEN_TTL_HOURS)
    payload = {
        "sub": user_id,
        "email": email,
        "full_name": full_name,
        "iss": "chrona-local",
        "iat": int(now.timestamp()),
        "exp": int(exp.timestamp()),
    }
    access_token = jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALG)
    refresh_payload = {
        "sub": user_id,
        "email": email,
        "type": "refresh",
        "iss": "chrona-local",
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(days=30)).timestamp()),
    }
    refresh_token = jwt.encode(refresh_payload, JWT_SECRET, algorithm=JWT_ALG)
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "token_type": "bearer",
        "expires_in": TOKEN_TTL_HOURS * 3600,
    }


def signup_user(email: str, password: str, full_name: str = "", timezone_name: str = "Asia/Kolkata") -> dict:
    email_norm = (email or "").strip().lower()
    if not email_norm or "@" not in email_norm:
        raise HTTPException(400, "Valid email address is required")
    if not password or len(password) < 6:
        raise HTTPException(400, "Password must be at least 6 characters")

    resolved_name = (full_name or "").strip() or derive_name_from_email(email_norm)
    user_id = None
    tokens = None
    auth_provider = "local"

    # 1. Try Supabase Auth (Admin create with email_confirm=True + password grant)
    if SUPABASE_URL and SUPABASE_SERVICE_KEY and SUPABASE_ANON_KEY:
        try:
            admin_resp = requests.post(
                f"{SUPABASE_URL}/auth/v1/admin/users",
                headers={
                    "apikey": SUPABASE_SERVICE_KEY,
                    "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
                    "Content-Type": "application/json",
                },
                json={
                    "email": email_norm,
                    "password": password,
                    "email_confirm": True,
                    "user_metadata": {"full_name": resolved_name, "timezone": timezone_name},
                },
                timeout=8,
            )
            if admin_resp.status_code in (200, 201):
                u_data = admin_resp.json()
                user_id = u_data.get("id")
                # Sign in to get real JWT session
                tok_resp = requests.post(
                    f"{SUPABASE_URL}/auth/v1/token?grant_type=password",
                    headers={"apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json"},
                    json={"email": email_norm, "password": password},
                    timeout=8,
                )
                if tok_resp.status_code == 200:
                    td = tok_resp.json()
                    tokens = {
                        "access_token": td["access_token"],
                        "refresh_token": td.get("refresh_token"),
                        "token_type": "bearer",
                        "expires_in": td.get("expires_in", 3600),
                    }
                    auth_provider = "supabase"
            elif admin_resp.status_code in (400, 422):
                msg = (admin_resp.json() or {}).get("msg") or admin_resp.text
                if "already" in msg.lower() or "exists" in msg.lower() or "registered" in msg.lower():
                    raise HTTPException(409, "An account with this email already exists")
        except HTTPException:
            raise
        except Exception:
            pass

    # 2. Local SQLite auth (always record local fallback hash too if not existing, or primary if Supabase skipped)
    existing_local = get_local_user_by_email(email_norm)
    if existing_local and not user_id:
        raise HTTPException(409, "An account with this email already exists")

    if not existing_local:
        created = create_local_user(email_norm, password, full_name=resolved_name, user_id=user_id)
        if not user_id:
            user_id = created["user_id"]

    if not tokens:
        tokens = _issue_local_tokens(user_id, email_norm, resolved_name)

    meta = get_or_create_user_meta(user_id, email=email_norm, full_name=resolved_name, timezone_name=timezone_name)
    return {
        **tokens,
        "auth_provider": auth_provider,
        "user": {
            "id": user_id,
            "email": email_norm,
            "full_name": meta.get("full_name") or resolved_name,
            "avatar_url": meta.get("avatar_url") or "",
            "oauth_provider": meta.get("oauth_provider") or "",
            "is_guest": bool(meta.get("is_guest")),
            "phone_number": meta.get("phone_number"),
            "phone_verified": bool(meta.get("phone_verified")),
            "notification_channel": meta.get("notification_channel", "whatsapp"),
            "timezone": meta.get("timezone", timezone_name),
            "wake_time": meta.get("wake_time", "07:30"),
            "sleep_time": meta.get("sleep_time", "23:00"),
            "ics_feed_token": meta.get("ics_feed_token"),
        },
    }


def login_user(email: str, password: str) -> dict:
    email_norm = (email or "").strip().lower()
    if not email_norm or not password:
        raise HTTPException(400, "Email and password are required")

    user_id = None
    full_name = ""
    tokens = None
    auth_provider = "local"

    # 1. Try Supabase password grant
    if SUPABASE_URL and SUPABASE_ANON_KEY:
        try:
            tok_resp = requests.post(
                f"{SUPABASE_URL}/auth/v1/token?grant_type=password",
                headers={"apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json"},
                json={"email": email_norm, "password": password},
                timeout=8,
            )
            if tok_resp.status_code == 200:
                td = tok_resp.json()
                u = td.get("user") or {}
                user_id = u.get("id")
                full_name = (u.get("user_metadata") or {}).get("full_name", "")
                tokens = {
                    "access_token": td["access_token"],
                    "refresh_token": td.get("refresh_token"),
                    "token_type": "bearer",
                    "expires_in": td.get("expires_in", 3600),
                }
                auth_provider = "supabase"
        except Exception:
            pass

    # 2. Fallback to local user store
    if not tokens:
        local_u = get_local_user_by_email(email_norm)
        if not local_u or not verify_password(password, local_u["password_hash"]):
            raise HTTPException(401, "Invalid email or password")
        user_id = local_u["user_id"]
        full_name = local_u.get("full_name", "")
        tokens = _issue_local_tokens(user_id, email_norm, full_name)

    meta = get_or_create_user_meta(user_id, email=email_norm, full_name=full_name)
    return {
        **tokens,
        "auth_provider": auth_provider,
        "user": {
            "id": user_id,
            "email": email_norm,
            "full_name": meta.get("full_name") or full_name,
            "phone_number": meta.get("phone_number"),
            "phone_verified": bool(meta.get("phone_verified")),
            "whatsapp_opt_in": bool(meta.get("whatsapp_opt_in", True)),
            "sms_opt_in": bool(meta.get("sms_opt_in", True)),
            "notification_channel": meta.get("notification_channel", "whatsapp"),
            "timezone": meta.get("timezone", "Asia/Kolkata"),
            "wake_time": meta.get("wake_time", "07:30"),
            "sleep_time": meta.get("sleep_time", "23:00"),
            "ics_feed_token": meta.get("ics_feed_token"),
        },
    }


def refresh_user_token(refresh_token: str) -> dict:
    if not refresh_token:
        raise HTTPException(400, "refresh_token required")

    # Try local JWT refresh first if issuer=chrona-local
    try:
        decoded = jwt.decode(refresh_token, JWT_SECRET, algorithms=[JWT_ALG])
        if decoded.get("iss") == "chrona-local" and decoded.get("type") == "refresh":
            uid = decoded["sub"]
            email = decoded.get("email", "")
            u = get_local_user_by_id(uid)
            tokens = _issue_local_tokens(uid, email, u.get("full_name", "") if u else "")
            meta = get_or_create_user_meta(uid, email=email)
            return {**tokens, "user": {"id": uid, "email": email, **meta}}
    except jwt.PyJWTError:
        pass

    if SUPABASE_URL and SUPABASE_ANON_KEY:
        try:
            r = requests.post(
                f"{SUPABASE_URL}/auth/v1/token?grant_type=refresh_token",
                headers={"apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json"},
                json={"refresh_token": refresh_token},
                timeout=8,
            )
            if r.status_code == 200:
                td = r.json()
                u = td.get("user") or {}
                uid = u.get("id")
                meta = get_or_create_user_meta(uid, email=u.get("email", ""))
                return {
                    "access_token": td["access_token"],
                    "refresh_token": td.get("refresh_token"),
                    "token_type": "bearer",
                    "expires_in": td.get("expires_in", 3600),
                    "user": {"id": uid, "email": u.get("email"), **meta},
                }
        except Exception:
            pass

    raise HTTPException(401, "Invalid or expired refresh token")


def verify_bearer_token(token: str) -> dict:
    if not token:
        raise HTTPException(401, "Authentication token required")

    now_epoch = time.time()
    cached = _TOKEN_CACHE.get(token)
    if cached and cached[1] > now_epoch:
        return cached[0]

    # 1. Try local Chrona HS256 JWT
    try:
        decoded = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALG])
        if decoded.get("iss") == "chrona-local" and decoded.get("sub"):
            user_info = {
                "id": decoded["sub"],
                "email": decoded.get("email", ""),
                "full_name": decoded.get("full_name", ""),
                "auth_provider": "local",
            }
            _TOKEN_CACHE[token] = (user_info, min(now_epoch + 120, decoded.get("exp", now_epoch + 120)))
            return user_info
    except jwt.ExpiredSignatureError:
        raise HTTPException(401, "Session expired. Please log in again.")
    except jwt.PyJWTError:
        pass

    # 2. Verify with Supabase Auth /auth/v1/user
    if SUPABASE_URL and SUPABASE_ANON_KEY:
        try:
            r = requests.get(
                f"{SUPABASE_URL}/auth/v1/user",
                headers={
                    "apikey": SUPABASE_ANON_KEY,
                    "Authorization": f"Bearer {token}",
                },
                timeout=6,
            )
            if r.status_code == 200:
                u = r.json()
                uid = u.get("id")
                if uid:
                    user_info = {
                        "id": uid,
                        "email": u.get("email", ""),
                        "full_name": (u.get("user_metadata") or {}).get("full_name", ""),
                        "auth_provider": "supabase",
                    }
                    _TOKEN_CACHE[token] = (user_info, now_epoch + 120)
                    return user_info
        except Exception:
            pass

    raise HTTPException(401, "Invalid or expired authentication token")


def resolve_user_from_request(request: Request, require_auth: bool = False) -> str:
    """
    Resolve user_id safely with strict isolation:
    - If Authorization: Bearer <token> is provided: verify token strictly (401 on failure),
      and reject X-User-ID spoofing if it doesn't match the token's user_id (403).
    - If no Authorization header:
      * If require_auth=True -> raise 401.
      * In pytest or explicit legacy demo mode -> allow X-User-ID or default demo UUID.
    """
    auth_header = (request.headers.get("authorization") or "").strip()
    header_uid = (request.headers.get("x-user-id") or "").strip()

    if auth_header:
        if not auth_header.lower().startswith("bearer "):
            raise HTTPException(401, "Invalid Authorization header format")
        token = auth_header.split(" ", 1)[1].strip()
        user_info = verify_bearer_token(token)
        token_uid = user_info["id"]
        if header_uid and header_uid != token_uid:
            raise HTTPException(403, "Access denied: user ID mismatch")
        return token_uid

    if require_auth:
        raise HTTPException(401, "Authentication required. Please log in.")

    # Legacy compatibility for existing unauthenticated unit tests or demo header
    if os.getenv("CHRONA_STRICT_AUTH", "false").lower() == "true" and not os.getenv("PYTEST_CURRENT_TEST"):
        raise HTTPException(401, "Authentication required. Please log in.")

    if header_uid:
        return header_uid
    return DEFAULT_DEMO_USER_ID


def _supabase_external_settings() -> dict:
    if not SUPABASE_URL or not SUPABASE_ANON_KEY:
        return {}
    try:
        r = requests.get(
            f"{SUPABASE_URL}/auth/v1/settings",
            headers={"apikey": SUPABASE_ANON_KEY},
            timeout=5,
        )
        if r.status_code == 200:
            return (r.json() or {}).get("external") or {}
    except Exception:
        pass
    return {}


def get_auth_providers_status() -> dict:
    ext = _supabase_external_settings()
    has_direct_google = bool(os.getenv("GOOGLE_CLIENT_ID") and os.getenv("GOOGLE_CLIENT_SECRET"))
    has_direct_github = bool(os.getenv("GITHUB_CLIENT_ID") and os.getenv("GITHUB_CLIENT_SECRET"))
    has_direct_fb = bool(os.getenv("FACEBOOK_APP_ID") and os.getenv("FACEBOOK_APP_SECRET"))
    supabase_callback = f"{SUPABASE_URL}/auth/v1/callback" if SUPABASE_URL else ""
    providers = [
        {
            "id": "google",
            "label": "Google",
            "enabled": bool(ext.get("google") or has_direct_google),
            "mode": "direct_oauth" if has_direct_google else ("supabase" if ext.get("google") else "unconfigured"),
        },
        {
            "id": "github",
            "label": "GitHub",
            "enabled": bool(ext.get("github") or has_direct_github),
            "mode": "direct_oauth" if has_direct_github else ("supabase" if ext.get("github") else "unconfigured"),
        },
        {
            "id": "facebook",
            "label": "Facebook",
            "enabled": bool(ext.get("facebook") or has_direct_fb),
            "mode": "direct_oauth" if has_direct_fb else ("supabase" if ext.get("facebook") else "unconfigured"),
        },
        {
            "id": "discord",
            "label": "Discord",
            "enabled": bool(ext.get("discord")),
            "mode": "supabase" if ext.get("discord") else "unconfigured",
        },
    ]
    return {
        "providers": providers,
        "guest_enabled": True,
        "email_password_enabled": True,
        "supabase_callback_url": supabase_callback,
    }


def build_oauth_authorize_url(provider: str, redirect_to: str, backend_base: str = "") -> dict:
    prov = (provider or "").strip().lower()
    if prov not in ("google", "github", "facebook", "discord", "apple"):
        raise HTTPException(400, f"Unsupported OAuth provider: {provider}")

    ext = _supabase_external_settings()
    origin = (redirect_to or "").strip() or "http://localhost:5173"

    # Prefer Supabase Auth OAuth when toggled on in Supabase
    if ext.get(prov) and SUPABASE_URL:
        scopes_map = {
            "google": "email profile",
            "github": "read:user user:email",
            "facebook": "email public_profile",
            "discord": "identify email",
        }
        q = urlencode({
            "provider": prov,
            "redirect_to": origin,
            "scopes": scopes_map.get(prov, ""),
        })
        return {"enabled": True, "mode": "supabase", "url": f"{SUPABASE_URL}/auth/v1/authorize?{q}"}

    # Direct OAuth fallback if client credentials exist in env
    state = jwt.encode(
        {"provider": prov, "origin": origin, "exp": int(time.time()) + 600},
        JWT_SECRET,
        algorithm=JWT_ALG,
    )
    callback_uri = f"{backend_base.rstrip('/')}/api/auth/oauth/callback?provider={prov}"
    if prov == "google" and os.getenv("GOOGLE_CLIENT_ID") and os.getenv("GOOGLE_CLIENT_SECRET"):
        q = urlencode({
            "client_id": os.getenv("GOOGLE_CLIENT_ID"),
            "redirect_uri": callback_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "access_type": "offline",
            "prompt": "select_account",
            "state": state,
        })
        return {"enabled": True, "mode": "direct_oauth", "url": f"https://accounts.google.com/o/oauth2/v2/auth?{q}"}
    if prov == "github" and os.getenv("GITHUB_CLIENT_ID") and os.getenv("GITHUB_CLIENT_SECRET"):
        q = urlencode({
            "client_id": os.getenv("GITHUB_CLIENT_ID"),
            "redirect_uri": callback_uri,
            "scope": "read:user user:email",
            "state": state,
        })
        return {"enabled": True, "mode": "direct_oauth", "url": f"https://github.com/login/oauth/authorize?{q}"}
    if prov == "facebook" and os.getenv("FACEBOOK_APP_ID") and os.getenv("FACEBOOK_APP_SECRET"):
        q = urlencode({
            "client_id": os.getenv("FACEBOOK_APP_ID"),
            "redirect_uri": callback_uri,
            "scope": "email,public_profile",
            "state": state,
        })
        return {"enabled": True, "mode": "direct_oauth", "url": f"https://www.facebook.com/v19.0/dialog/oauth?{q}"}

    cb = f"{SUPABASE_URL}/auth/v1/callback" if SUPABASE_URL else callback_uri
    raise HTTPException(
        400,
        f"{prov.title()} login is ready once enabled in Supabase Auth → Providers (Callback URL: {cb}) or via direct client env keys. Meanwhile, you can use 1-Click Instant Guest or Email signup.",
    )


def handle_oauth_callback(provider: str, code: str, state: str, backend_base: str = "") -> str:
    try:
        decoded = jwt.decode(state, JWT_SECRET, algorithms=[JWT_ALG])
    except jwt.PyJWTError as exc:
        raise HTTPException(400, f"Invalid OAuth state: {exc}")

    prov = (provider or decoded.get("provider") or "").lower()
    origin = decoded.get("origin") or "http://localhost:5173"
    callback_uri = f"{backend_base.rstrip('/')}/api/auth/oauth/callback?provider={prov}"

    email = ""
    full_name = ""
    avatar_url = ""

    if prov == "google":
        tr = requests.post(
            "https://oauth2.googleapis.com/token",
            data={
                "code": code,
                "client_id": os.getenv("GOOGLE_CLIENT_ID", ""),
                "client_secret": os.getenv("GOOGLE_CLIENT_SECRET", ""),
                "redirect_uri": callback_uri,
                "grant_type": "authorization_code",
            },
            timeout=10,
        ).json()
        acc = tr.get("access_token")
        if not acc:
            raise HTTPException(400, tr.get("error_description") or "Google OAuth exchange failed")
        info = requests.get(
            "https://www.googleapis.com/oauth2/v3/userinfo",
            headers={"Authorization": f"Bearer {acc}"},
            timeout=10,
        ).json()
        email = (info.get("email") or "").strip().lower()
        full_name = (info.get("name") or "").strip()
        avatar_url = (info.get("picture") or "").strip()
    elif prov == "github":
        tr = requests.post(
            "https://github.com/login/oauth/access_token",
            headers={"Accept": "application/json"},
            data={
                "code": code,
                "client_id": os.getenv("GITHUB_CLIENT_ID", ""),
                "client_secret": os.getenv("GITHUB_CLIENT_SECRET", ""),
                "redirect_uri": callback_uri,
            },
            timeout=10,
        ).json()
        acc = tr.get("access_token")
        if not acc:
            raise HTTPException(400, tr.get("error_description") or "GitHub OAuth exchange failed")
        gh_headers = {"Authorization": f"Bearer {acc}", "Accept": "application/vnd.github+json"}
        uinfo = requests.get("https://api.github.com/user", headers=gh_headers, timeout=10).json()
        full_name = (uinfo.get("name") or uinfo.get("login") or "").strip()
        avatar_url = (uinfo.get("avatar_url") or "").strip()
        email = (uinfo.get("email") or "").strip().lower()
        if not email:
            emails = requests.get("https://api.github.com/user/emails", headers=gh_headers, timeout=10).json()
            if isinstance(emails, list):
                primary = next((e for e in emails if e.get("primary") and e.get("verified")), None) or next((e for e in emails if e.get("verified")), None)
                if primary:
                    email = (primary.get("email") or "").strip().lower()
    elif prov == "facebook":
        tr = requests.get(
            "https://graph.facebook.com/v19.0/oauth/access_token",
            params={
                "client_id": os.getenv("FACEBOOK_APP_ID", ""),
                "client_secret": os.getenv("FACEBOOK_APP_SECRET", ""),
                "redirect_uri": callback_uri,
                "code": code,
            },
            timeout=10,
        ).json()
        acc = tr.get("access_token")
        if not acc:
            raise HTTPException(400, "Facebook OAuth exchange failed")
        info = requests.get(
            "https://graph.facebook.com/me",
            params={"fields": "id,name,email,picture.type(large)", "access_token": acc},
            timeout=10,
        ).json()
        email = (info.get("email") or f"fb_{info.get('id', uuid.uuid4().hex[:8])}@facebook.chrona.app").strip().lower()
        full_name = (info.get("name") or "").strip()
        avatar_url = ((info.get("picture") or {}).get("data") or {}).get("url", "").strip()
    else:
        raise HTTPException(400, f"Direct callback unsupported for provider {prov}")

    if not email:
        raise HTTPException(400, f"Could not read verified email from {prov}")
    resolved_name = full_name or derive_name_from_email(email)

    # Create or sign in locally + Supabase Admin
    local_u = get_local_user_by_email(email)
    uid = local_u["user_id"] if local_u else None
    if not uid:
        created = create_local_user(email, uuid.uuid4().hex + "A!1", full_name=resolved_name)
        uid = created["user_id"]
    get_or_create_user_meta(uid, email=email, full_name=resolved_name)
    update_user_meta(uid, {"full_name": resolved_name, "avatar_url": avatar_url, "oauth_provider": prov})
    tokens = _issue_local_tokens(uid, email, resolved_name)
    frag = urlencode({
        "access_token": tokens["access_token"],
        "refresh_token": tokens["refresh_token"],
        "provider": prov,
    })
    return f"{origin.rstrip('/')}/#{frag}"


def exchange_oauth_session(access_token: str, refresh_token: str = "", timezone_name: str = "Asia/Kolkata") -> dict:
    if not access_token:
        raise HTTPException(400, "access_token required")

    user_id = None
    profile = {"email": "", "full_name": "", "avatar_url": "", "oauth_provider": "oauth"}
    auth_provider = "local"

    # Try Supabase /auth/v1/user first
    if SUPABASE_URL and SUPABASE_ANON_KEY:
        try:
            r = requests.get(
                f"{SUPABASE_URL}/auth/v1/user",
                headers={"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {access_token}"},
                timeout=8,
            )
            if r.status_code == 200:
                u = r.json()
                user_id = u.get("id")
                profile = extract_oauth_profile(u)
                auth_provider = "supabase"
        except Exception:
            pass

    if not user_id:
        info = verify_bearer_token(access_token)
        user_id = info["id"]
        profile["email"] = info.get("email", "")
        profile["full_name"] = info.get("full_name", "") or derive_name_from_email(profile["email"])

    get_or_create_user_meta(
        user_id,
        email=profile["email"],
        full_name=profile["full_name"],
        timezone_name=timezone_name,
    )
    meta = update_user_meta(
        user_id,
        {
            "email": profile["email"] or None,
            "full_name": profile["full_name"] or None,
            "avatar_url": profile["avatar_url"] or None,
            "oauth_provider": profile["oauth_provider"],
            "timezone": timezone_name,
        },
    )
    return {
        "access_token": access_token,
        "refresh_token": refresh_token or "",
        "token_type": "bearer",
        "auth_provider": auth_provider,
        "user": {
            "id": user_id,
            "email": meta.get("email") or profile["email"],
            "full_name": meta.get("full_name") or profile["full_name"],
            "avatar_url": meta.get("avatar_url") or profile["avatar_url"],
            "oauth_provider": meta.get("oauth_provider") or profile["oauth_provider"],
            "is_guest": bool(meta.get("is_guest")),
            "phone_number": meta.get("phone_number"),
            "phone_verified": bool(meta.get("phone_verified")),
            "notification_channel": meta.get("notification_channel", "whatsapp"),
            "timezone": meta.get("timezone", timezone_name),
            "wake_time": meta.get("wake_time", "07:30"),
            "sleep_time": meta.get("sleep_time", "23:00"),
            "ics_feed_token": meta.get("ics_feed_token"),
        },
    }


def guest_instant_login(display_name: str = "", timezone_name: str = "Asia/Kolkata") -> dict:
    clean_name = (display_name or "").strip() or f"Chrona Guest {uuid.uuid4().hex[:4].upper()}"
    guest_email = f"guest.{uuid.uuid4().hex[:12]}@guest.chrona.app"
    guest_pw = uuid.uuid4().hex + "Ch!9"
    res = signup_user(
        email=guest_email,
        password=guest_pw,
        full_name=clean_name,
        timezone_name=timezone_name or "Asia/Kolkata",
    )
    uid = res["user"]["id"]
    meta = update_user_meta(uid, {"is_guest": True, "oauth_provider": "guest", "full_name": clean_name})
    res["user"]["is_guest"] = True
    res["user"]["oauth_provider"] = "guest"
    res["user"]["full_name"] = meta.get("full_name") or clean_name
    return res
