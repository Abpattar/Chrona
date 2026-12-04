"""
Chrona Real Notification & Phone Verification Service
======================================================
Supports:
- Phone number normalization (E.164) & SHA-256 OTP verification
- Real SMS delivery via Twilio REST API
- Real WhatsApp delivery via Twilio WhatsApp OR Meta WhatsApp Cloud API
- Real Free Push Notifications via ntfy.sh / custom Webhook
- Honest delivery reporting: never claims SMS/WhatsApp succeeded unless provider API returns 2xx
- Always persists in-app notification logs in local_store for user notification inbox
"""
import os
import re
import hmac
import secrets
import hashlib
import requests
from datetime import datetime, timedelta, timezone
from typing import Optional, Dict, Any, List

from db.local_store import (
    get_or_create_user_meta,
    update_user_meta,
    save_phone_verification,
    get_latest_phone_verification,
    increment_verification_attempt,
    log_notification,
    list_notifications,
    mark_notification_read,
    get_integration,
)

OTP_EXPIRY_MINUTES = 10
OTP_MAX_ATTEMPTS = 5


def normalize_e164(phone: str, default_country_code: str = "+91") -> str:
    raw = (phone or "").strip()
    if not raw:
        raise ValueError("Phone number is required")
    cleaned = re.sub(r"[^\d+]", "", raw)
    if cleaned.startswith("00"):
        cleaned = "+" + cleaned[2:]
    if not cleaned.startswith("+"):
        digits = re.sub(r"\D", "", cleaned)
        if len(digits) == 10:
            cleaned = f"{default_country_code}{digits}"
        elif len(digits) >= 11:
            cleaned = f"+{digits}"
        else:
            raise ValueError("Enter a valid phone number with country code (e.g. +919876543210)")
    digits_only = re.sub(r"\D", "", cleaned)
    if not (8 <= len(digits_only) <= 15):
        raise ValueError("Phone number length must be between 8 and 15 digits in E.164 format")
    return f"+{digits_only}"


def _hash_otp(user_id: str, phone_e164: str, code: str) -> str:
    secret = os.getenv("CHRONA_JWT_SECRET") or os.getenv("SUPABASE_SERVICE_KEY") or "chrona-otp-salt"
    msg = f"{user_id}:{phone_e164}:{code}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def get_provider_capabilities() -> dict:
    twilio_sid = (os.getenv("TWILIO_ACCOUNT_SID") or "").strip()
    twilio_tok = (os.getenv("TWILIO_AUTH_TOKEN") or "").strip()
    twilio_sms_from = (os.getenv("TWILIO_SMS_FROM") or "").strip()
    twilio_wa_from = (os.getenv("TWILIO_WHATSAPP_FROM") or "").strip()

    meta_wa_token = (os.getenv("WHATSAPP_ACCESS_TOKEN") or "").strip()
    meta_wa_phone_id = (os.getenv("WHATSAPP_PHONE_NUMBER_ID") or "").strip()

    twilio_ready = bool(twilio_sid and twilio_tok)
    return {
        "sms_configured": bool(twilio_ready and twilio_sms_from),
        "whatsapp_configured": bool((twilio_ready and twilio_wa_from) or (meta_wa_token and meta_wa_phone_id)),
        "twilio_configured": twilio_ready,
        "meta_whatsapp_configured": bool(meta_wa_token and meta_wa_phone_id),
        "in_app_enabled": True,
    }


def _send_via_twilio(to_e164: str, body: str, channel: str = "sms") -> dict:
    sid = (os.getenv("TWILIO_ACCOUNT_SID") or "").strip()
    token = (os.getenv("TWILIO_AUTH_TOKEN") or "").strip()
    if not sid or not token:
        return {
            "delivered": False,
            "status": "unconfigured",
            "error": "TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are not configured in environment variables.",
        }

    if channel == "whatsapp":
        from_num = (os.getenv("TWILIO_WHATSAPP_FROM") or "").strip()
        if not from_num:
            return {
                "delivered": False,
                "status": "unconfigured",
                "error": "TWILIO_WHATSAPP_FROM is not configured (e.g. whatsapp:+14155238886).",
            }
        from_val = from_num if from_num.startswith("whatsapp:") else f"whatsapp:{from_num}"
        to_val = f"whatsapp:{to_e164}"
    else:
        from_num = (os.getenv("TWILIO_SMS_FROM") or "").strip()
        if not from_num:
            return {
                "delivered": False,
                "status": "unconfigured",
                "error": "TWILIO_SMS_FROM is not configured in environment variables.",
            }
        from_val = from_num
        to_val = to_e164

    url = f"https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json"
    try:
        resp = requests.post(
            url,
            auth=(sid, token),
            data={"From": from_val, "To": to_val, "Body": body[:1600]},
            timeout=10,
        )
        if 200 <= resp.status_code < 300:
            data = resp.json()
            return {
                "delivered": True,
                "status": "sent",
                "provider": f"twilio_{channel}",
                "provider_message_id": data.get("sid"),
            }
        err_msg = resp.text[:300]
        try:
            err_msg = resp.json().get("message") or err_msg
        except Exception:
            pass
        return {
            "delivered": False,
            "status": "failed",
            "provider": f"twilio_{channel}",
            "error": f"Twilio error ({resp.status_code}): {err_msg}",
        }
    except Exception as e:
        return {
            "delivered": False,
            "status": "failed",
            "provider": f"twilio_{channel}",
            "error": f"Twilio request failed: {e}",
        }


def _send_via_meta_whatsapp(to_e164: str, body: str) -> dict:
    token = (os.getenv("WHATSAPP_ACCESS_TOKEN") or "").strip()
    phone_id = (os.getenv("WHATSAPP_PHONE_NUMBER_ID") or "").strip()
    if not token or not phone_id:
        return {
            "delivered": False,
            "status": "unconfigured",
            "error": "WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID are not configured.",
        }

    to_digits = re.sub(r"\D", "", to_e164)
    url = f"https://graph.facebook.com/v20.0/{phone_id}/messages"
    try:
        resp = requests.post(
            url,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            json={
                "messaging_product": "whatsapp",
                "to": to_digits,
                "type": "text",
                "text": {"preview_url": False, "body": body[:4096]},
            },
            timeout=10,
        )
        if 200 <= resp.status_code < 300:
            data = resp.json()
            msg_id = (data.get("messages") or [{}])[0].get("id")
            return {
                "delivered": True,
                "status": "sent",
                "provider": "meta_whatsapp",
                "provider_message_id": msg_id,
            }
        return {
            "delivered": False,
            "status": "failed",
            "provider": "meta_whatsapp",
            "error": f"Meta WhatsApp error ({resp.status_code}): {resp.text[:300]}",
        }
    except Exception as e:
        return {
            "delivered": False,
            "status": "failed",
            "provider": "meta_whatsapp",
            "error": f"Meta WhatsApp request failed: {e}",
        }


def deliver_external_message(to_e164: str, body: str, channel: str = "whatsapp") -> dict:
    """Attempt real delivery via configured WhatsApp or SMS provider."""
    ch = (channel or "whatsapp").strip().lower()
    if ch == "whatsapp":
        # Prefer Meta WhatsApp if configured, else Twilio WhatsApp
        if (os.getenv("WHATSAPP_ACCESS_TOKEN") or "").strip() and (os.getenv("WHATSAPP_PHONE_NUMBER_ID") or "").strip():
            return _send_via_meta_whatsapp(to_e164, body)
        return _send_via_twilio(to_e164, body, channel="whatsapp")
    elif ch == "sms":
        return _send_via_twilio(to_e164, body, channel="sms")
    return {"delivered": False, "status": "unsupported", "error": f"Unsupported external channel: {ch}"}


def start_phone_verification(user_id: str, phone: str, channel: str = "sms") -> dict:
    phone_e164 = normalize_e164(phone)
    ch = (channel or "sms").strip().lower()
    if ch not in ("sms", "whatsapp"):
        ch = "sms"

    code = f"{secrets.randbelow(1000000):06d}"
    expires_at = (datetime.now(timezone.utc) + timedelta(minutes=OTP_EXPIRY_MINUTES)).isoformat()
    otp_hash = _hash_otp(user_id, phone_e164, code)

    # Store pending number (unverified until OTP confirmed)
    update_user_meta(user_id, {"phone_number": phone_e164, "phone_verified": False, "notification_channel": ch})
    vid = save_phone_verification(user_id, phone_e164, ch, otp_hash, expires_at)

    msg_body = f"Your Chrona verification code is {code}. It expires in {OTP_EXPIRY_MINUTES} minutes."
    delivery = deliver_external_message(phone_e164, msg_body, channel=ch)

    log_notification(
        user_id=user_id,
        channel=ch,
        recipient=phone_e164,
        title="Phone Verification Code",
        body="Verification OTP requested." if not delivery["delivered"] else f"Verification OTP sent via {ch.upper()}.",
        status=delivery["status"],
        event_type="phone_verification",
        provider_message_id=delivery.get("provider_message_id"),
        error_detail=delivery.get("error"),
    )

    return {
        "verification_id": vid,
        "phone_e164": phone_e164,
        "channel": ch,
        "otp_sent": delivery["delivered"],
        "status": delivery["status"],
        "provider_message_id": delivery.get("provider_message_id"),
        "error": delivery.get("error"),
        "expires_at": expires_at,
        "capabilities": get_provider_capabilities(),
    }


def confirm_phone_verification(user_id: str, code: str, phone: Optional[str] = None) -> dict:
    clean_code = re.sub(r"\s+", "", (code or "").strip())
    if not clean_code or len(clean_code) != 6:
        raise ValueError("A 6-digit verification code is required")

    phone_e164 = normalize_e164(phone) if phone else None
    record = get_latest_phone_verification(user_id, phone_e164=phone_e164)
    if not record:
        raise ValueError("No pending verification request found. Request a new code first.")

    if record.get("verified"):
        return {"verified": True, "phone_e164": record["phone_e164"]}

    if int(record.get("attempts") or 0) >= OTP_MAX_ATTEMPTS:
        raise ValueError("Too many failed verification attempts. Please request a new code.")

    exp_dt = datetime.fromisoformat(record["expires_at"])
    if datetime.now(timezone.utc) > exp_dt:
        raise ValueError("Verification code expired. Please request a new code.")

    expected_hash = _hash_otp(user_id, record["phone_e164"], clean_code)
    is_valid = hmac.compare_digest(expected_hash, record["otp_hash"])
    increment_verification_attempt(record["id"], verified=is_valid)

    if not is_valid:
        raise ValueError("Invalid verification code")

    meta = update_user_meta(
        user_id,
        {
            "phone_number": record["phone_e164"],
            "phone_verified": True,
            "notification_channel": record.get("channel") or "whatsapp",
        },
    )
    return {
        "verified": True,
        "phone_e164": meta["phone_number"],
        "channel": meta.get("notification_channel", "whatsapp"),
    }


def send_user_notification(
    user_id: str,
    title: str,
    body: str,
    event_type: str = "schedule_update",
    preferred_channel: Optional[str] = None,
    metadata: Optional[dict] = None,
) -> dict:
    """
    Send a schedule/repair notification to the user:
    1. Always writes an in-app notification record so the UI Notification Center shows it.
    2. If user has a verified phone number and opted into WhatsApp/SMS, attempts REAL delivery
       via Twilio or Meta WhatsApp Cloud API (trying preferred channel, then fallback channel if opted in).
    3. If user connected a free ntfy.sh / Webhook integration, dispatches that too.
    Returns honest delivery results per channel.
    """
    meta = get_or_create_user_meta(user_id)
    results: List[dict] = []

    # 1. In-app notification inbox (always persisted)
    in_app_entry = log_notification(
        user_id=user_id,
        channel="in_app",
        recipient=user_id,
        title=title,
        body=body,
        status="sent",
        event_type=event_type,
        metadata=metadata,
    )
    results.append({"channel": "in_app", "delivered": True, "status": "sent", "id": in_app_entry["id"]})

    # 2. WhatsApp / SMS if phone verified
    phone = meta.get("phone_number")
    phone_verified = bool(meta.get("phone_verified"))
    if phone and phone_verified:
        primary_ch = (preferred_channel or meta.get("notification_channel") or "whatsapp").lower()
        channels_to_try = []
        if primary_ch == "whatsapp":
            if meta.get("whatsapp_opt_in", True):
                channels_to_try.append("whatsapp")
            if meta.get("sms_opt_in", True):
                channels_to_try.append("sms")
        else:
            if meta.get("sms_opt_in", True):
                channels_to_try.append("sms")
            if meta.get("whatsapp_opt_in", True):
                channels_to_try.append("whatsapp")

        full_text = f"Chrona — {title}\n{body}"
        for ch in channels_to_try:
            res = deliver_external_message(phone, full_text, channel=ch)
            log_notification(
                user_id=user_id,
                channel=ch,
                recipient=phone,
                title=title,
                body=body,
                status=res["status"],
                event_type=event_type,
                provider_message_id=res.get("provider_message_id"),
                error_detail=res.get("error"),
                metadata=metadata,
            )
            results.append({"channel": ch, "recipient": phone, **res})
            if res.get("delivered"):
                break
    elif phone and not phone_verified:
        results.append({
            "channel": meta.get("notification_channel", "whatsapp"),
            "delivered": False,
            "status": "skipped",
            "error": "Phone number is not verified yet.",
        })

    # 3. Free ntfy.sh / custom webhook push if configured by user
    webhook_int = get_integration(user_id, "webhook", include_secrets=True)
    if webhook_int and webhook_int.get("status") == "connected":
        wh_url = (webhook_int.get("config") or {}).get("webhook_url", "").strip()
        if wh_url:
            try:
                if "ntfy.sh/" in wh_url:
                    ascii_title = re.sub(r"[^\x20-\x7E]+", "", title or "Chrona Alert").strip() or "Chrona Alert"
                    r = requests.post(
                        wh_url,
                        data=body.encode("utf-8"),
                        headers={"Title": ascii_title[:100]},
                        timeout=6,
                    )
                else:
                    r = requests.post(
                        wh_url,
                        json={
                            "source": "chrona",
                            "event_type": event_type,
                            "title": title,
                            "body": body,
                            "metadata": metadata or {},
                        },
                        timeout=6,
                    )
                ok = 200 <= r.status_code < 300
                log_notification(
                    user_id=user_id,
                    channel="webhook",
                    recipient=wh_url,
                    title=title,
                    body=body,
                    status="sent" if ok else "failed",
                    event_type=event_type,
                    error_detail=None if ok else f"HTTP {r.status_code}",
                )
                results.append({"channel": "webhook", "delivered": ok, "status": "sent" if ok else "failed"})
            except Exception as e:
                log_notification(
                    user_id=user_id,
                    channel="webhook",
                    recipient=wh_url,
                    title=title,
                    body=body,
                    status="failed",
                    event_type=event_type,
                    error_detail=str(e),
                )
                results.append({"channel": "webhook", "delivered": False, "status": "failed", "error": str(e)})

    external_delivered = any(r.get("delivered") and r.get("channel") in ("whatsapp", "sms", "webhook") for r in results)
    return {
        "in_app_saved": True,
        "external_delivered": external_delivered,
        "results": results,
    }
