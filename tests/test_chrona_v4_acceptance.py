"""
Chrona v4 Comprehensive End-to-End & Mandatory Acceptance Tests
=================================================================
Tests:
1. Accounts, JWT Auth & Strict User-Level Data Isolation (Supabase + Local)
2. Voice-First Multi-Task Creation (4 separate tasks from 1 voice/text command)
3. Mandatory Real-World Acceptance Test (College 9-4, Gym 5-6, Free 6-7, Study 7-8 + Unexpected Meeting 5-6)
4. Google Calendar / ICS Sync Without Duplicates + Free App Connectors
5. Phone Verification (OTP) & Real WhatsApp/SMS Delivery + Honest Unconfigured Status
"""
import os
import re
import uuid
import requests
import pytest
from unittest.mock import patch, MagicMock
from datetime import datetime, timedelta, timezone
from fastapi.testclient import TestClient

from backend.server import app, _in_memory_db, _mem_cache, _parse_dt, SUPABASE_URL, SUPABASE_SERVICE_KEY
from backend.notifications import send_user_notification, start_phone_verification, confirm_phone_verification
from backend.integrations import sync_external_events_to_chrona


IST = timezone(timedelta(hours=5, minutes=30))
HEADERS_TZ = {"X-Timezone": "Asia/Kolkata", "X-Timezone-Offset": "330"}


def _cleanup_supabase_user(user_id: str):
    if not SUPABASE_URL or not SUPABASE_SERVICE_KEY:
        return
    h = {"apikey": SUPABASE_SERVICE_KEY, "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}"}
    for tbl in ("behavior_events", "schedule_items", "behavior_profiles", "onboarding_responses"):
        try:
            requests.delete(f"{SUPABASE_URL}/rest/v1/{tbl}?user_id=eq.{user_id}", headers=h, timeout=5)
        except Exception:
            pass
    try:
        requests.delete(f"{SUPABASE_URL}/auth/v1/admin/users/{user_id}", headers=h, timeout=5)
    except Exception:
        pass


class TestChronaV4Acceptance:

    def test_01_accounts_login_and_strict_user_isolation(self):
        client = TestClient(app)
        tag = uuid.uuid4().hex[:8]
        email_a = f"chrona_a_{tag}@example.com"
        email_b = f"chrona_b_{tag}@example.com"
        pw = "ChronaPass!2026"

        uid_a = None
        uid_b = None
        try:
            # 1. Signup User A and User B
            r_a = client.post("/api/auth/signup", json={"email": email_a, "password": pw, "full_name": "Alice Chrona"})
            assert r_a.status_code == 200, r_a.text
            data_a = r_a.json()
            assert data_a["access_token"]
            uid_a = data_a["user"]["id"]

            r_b = client.post("/api/auth/signup", json={"email": email_b, "password": pw, "full_name": "Bob Chrona"})
            assert r_b.status_code == 200, r_b.text
            data_b = r_b.json()
            uid_b = data_b["user"]["id"]
            assert uid_a != uid_b

            # 2. Login User A
            l_a = client.post("/api/auth/login", json={"email": email_a, "password": pw})
            assert l_a.status_code == 200
            tok_a = l_a.json()["access_token"]
            tok_b = data_b["access_token"]

            # 3. Verify /api/auth/me requires valid token
            assert client.get("/api/auth/me").status_code == 401
            assert client.get("/api/auth/me", headers={"Authorization": "Bearer invalid.jwt.token"}).status_code == 401
            me_a = client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok_a}"})
            assert me_a.status_code == 200
            assert me_a.json()["user"]["id"] == uid_a

            # 4. Cross-user header/body tampering must be rejected with 403
            spoof = client.get(
                "/api/schedule/items",
                headers={"Authorization": f"Bearer {tok_a}", "X-User-ID": uid_b},
            )
            assert spoof.status_code == 403

            # 5. Create task for User A only, verify User B cannot see it
            t_start = (datetime.now(IST) + timedelta(days=1)).replace(hour=10, minute=0, second=0, microsecond=0)
            c_a = client.post(
                "/api/schedule/fixed",
                json={
                    "title": "Alice Private Thesis Review",
                    "start_time": t_start.isoformat(),
                    "end_time": (t_start + timedelta(hours=1)).isoformat(),
                },
                headers={"Authorization": f"Bearer {tok_a}", **HEADERS_TZ},
            )
            assert c_a.status_code == 200

            items_a = client.get("/api/schedule/items", headers={"Authorization": f"Bearer {tok_a}"}).json()["items"]
            items_b = client.get("/api/schedule/items", headers={"Authorization": f"Bearer {tok_b}"}).json()["items"]
            assert any("Alice Private Thesis Review" in it["title"] for it in items_a)
            assert not any("Alice Private Thesis Review" in it["title"] for it in items_b)
        finally:
            if uid_a:
                _cleanup_supabase_user(uid_a)
            if uid_b:
                _cleanup_supabase_user(uid_b)

    def test_02_voice_command_multiple_tasks_from_one_sentence(self):
        client = TestClient(app)
        tag = uuid.uuid4().hex[:8]
        uid = None
        try:
            su = client.post("/api/auth/signup", json={"email": f"voice_{tag}@example.com", "password": "Password123!"})
            assert su.status_code == 200
            uid = su.json()["user"]["id"]
            tok = su.json()["access_token"]
            headers = {"Authorization": f"Bearer {tok}", **HEADERS_TZ}

            spoken_text = "Tomorrow I have an assignment, need to buy groceries, prepare for my lab exam and go to the gym"

            with patch("backend.server.transcribe_audio_bytes", return_value={"transcript": spoken_text, "provider": "groq-whisper"}):
                resp = client.post(
                    "/api/voice/command",
                    files={"file": ("voice.webm", b"RIFF....fake-audio", "audio/webm")},
                    data={"session_id": f"voice-sess-{tag}"},
                    headers=headers,
                )
            assert resp.status_code == 200, resp.text
            body = resp.json()
            assert body["transcript"] == spoken_text
            saved = body["tasks_saved"]
            assert len(saved) == 4, f"Expected 4 separate tasks, got {len(saved)}: {[t.get('title') for t in saved]}"

            titles_joined = " | ".join(t["title"].lower() for t in saved)
            assert "assignment" in titles_joined
            assert "grocer" in titles_joined
            assert "lab exam" in titles_joined or "prepare" in titles_joined
            assert "gym" in titles_joined

            # All 4 tasks must be in the database and have non-overlapping start/end times
            db_items = client.get("/api/schedule/items", headers=headers).json()["items"]
            assert len(db_items) == 4
            intervals = sorted((_parse_dt(it["start_time"]), _parse_dt(it["end_time"])) for it in db_items)
            for idx in range(len(intervals) - 1):
                assert intervals[idx][1] <= intervals[idx + 1][0], f"Overlap detected between voice-created tasks: {intervals}"

            # Check free app action links attached (Focus Timer on assignment/study, Blinkit on groceries)
            all_apps = [al["app"] for it in db_items for al in (it.get("action_links") or [])]
            assert "chrona_timer" in all_apps
            assert "blinkit" in all_apps
        finally:
            if uid:
                _cleanup_supabase_user(uid)

    def test_03_mandatory_real_world_acceptance_scenario(self, monkeypatch):
        """
        Mandatory Real-World Acceptance Test:
        - 9 AM–4 PM: College (fixed commitment)
        - 5 PM–6 PM: Gym
        - 6 PM–7 PM: Available time
        - 7 PM–8 PM: Study session
        - Unexpected meeting added from 5 PM–6 PM.
        Verifies all 8 required outcomes end-to-end against database + Cronos Repair + Notifications!
        """
        client = TestClient(app)
        tag = uuid.uuid4().hex[:8]
        uid = None
        try:
            su = client.post("/api/auth/signup", json={"email": f"cronos_{tag}@example.com", "password": "Password123!"})
            assert su.status_code == 200
            uid = su.json()["user"]["id"]
            tok = su.json()["access_token"]
            headers = {"Authorization": f"Bearer {tok}", **HEADERS_TZ}

            # Verify phone for user with mocked Twilio SMS/WhatsApp delivery
            monkeypatch.setenv("TWILIO_ACCOUNT_SID", "ACtest123456")
            monkeypatch.setenv("TWILIO_AUTH_TOKEN", "test_auth_tok")
            monkeypatch.setenv("TWILIO_WHATSAPP_FROM", "whatsapp:+14155238886")
            monkeypatch.setenv("TWILIO_SMS_FROM", "+15005550006")

            captured_twilio_calls = []
            real_requests_post = requests.post

            def fake_twilio_post(url, **kwargs):
                if "api.twilio.com" not in str(url):
                    return real_requests_post(url, **kwargs)
                captured_twilio_calls.append({"url": url, "data": kwargs.get("data")})
                m = MagicMock()
                m.status_code = 201
                m.json.return_value = {"sid": f"SM{uuid.uuid4().hex[:12]}"}
                m.text = "{}"
                return m

            with patch("backend.notifications.requests.post", side_effect=fake_twilio_post):
                with patch("backend.notifications.secrets.randbelow", return_value=424242):
                    st_res = client.post(
                        "/api/notifications/phone/start",
                        json={"phone_number": "+919876543210", "channel": "whatsapp"},
                        headers=headers,
                    )
                    assert st_res.status_code == 200
                    assert st_res.json()["otp_sent"] is True

                vf_res = client.post(
                    "/api/notifications/phone/verify",
                    json={"code": "424242", "phone_number": "+919876543210"},
                    headers=headers,
                )
                assert vf_res.status_code == 200
                assert vf_res.json()["verified"] is True

            # Build tomorrow's exact schedule in IST
            day = (datetime.now(IST) + timedelta(days=1)).date()
            def ist_iso(hr, mn=0):
                return datetime(day.year, day.month, day.day, hr, mn, 0, tzinfo=IST).isoformat()

            # Seed: College (9-16), Gym (17-18), Study session (19-20). 18-19 is available!
            for payload in [
                {"title": "College", "start_time": ist_iso(9), "end_time": ist_iso(16)},
                {"title": "Gym", "start_time": ist_iso(17), "end_time": ist_iso(18)},
                {"title": "Study session", "start_time": ist_iso(19), "end_time": ist_iso(20)},
            ]:
                r = client.post("/api/schedule/fixed", json=payload, headers=headers)
                assert r.status_code == 200, r.text

            # Add Unexpected Meeting 5 PM - 6 PM via Cronos Adaptive Repair
            with patch("backend.notifications.requests.post", side_effect=fake_twilio_post):
                rep_resp = client.post(
                    "/api/repair/cronos",
                    json={
                        "disruption_title": "Unexpected meeting",
                        "disruption_start": ist_iso(17),
                        "disruption_end": ist_iso(18),
                        "task_type": "meeting",
                        "auto_apply": True,
                        "notify": True,
                    },
                    headers=headers,
                )
            assert rep_resp.status_code == 200, rep_resp.text
            rep = rep_resp.json()

            # 1 & 2: Detect newly added meeting & conflict with Gym
            assert rep["repaired"] is True
            assert rep["disruption"]["title"] == "Unexpected meeting"
            assert "Gym" in rep["affected_tasks"]

            # 3: Preserve College (9-4) and Unexpected meeting (5-6)
            preserved_titles = [p["title"] for p in rep["preserved_commitments"]]
            assert "College" in preserved_titles
            assert "Unexpected meeting" in preserved_titles

            # 4: Available time 6 PM - 7 PM checked
            assert any("6:00 PM–7:00 PM" in s["display"] for s in rep["available_slots_found"]), rep["available_slots_found"]

            # 5: Recalculated priorities, urgency, deadlines
            assert len(rep["recalculated_tasks"]) >= 2
            for rt in rep["recalculated_tasks"]:
                assert "urgency_score" in rt and "recalculated_priority" in rt and "deadline" in rt

            # 6: Suitable alternative slot for Gym without creating another conflict (6 PM - 7 PM)
            gym_change = next(c for c in rep["changes"] if c["title"] == "Gym")
            gym_new_s = _parse_dt(gym_change["new_start"]).astimezone(IST)
            gym_new_e = _parse_dt(gym_change["new_end"]).astimezone(IST)
            assert gym_new_s.hour == 18 and gym_new_s.minute == 0
            assert gym_new_e.hour == 19 and gym_new_e.minute == 0
            assert rep["validation"]["valid"] is True

            # 7: Verify database schedule_items & repair_logs updated + explanation present
            db_items = client.get("/api/schedule/items", headers=headers).json()["items"]
            by_title = {it["title"]: it for it in db_items}
            assert _parse_dt(by_title["College"]["start_time"]).astimezone(IST).hour == 9
            assert _parse_dt(by_title["College"]["end_time"]).astimezone(IST).hour == 16
            assert _parse_dt(by_title["Unexpected meeting"]["start_time"]).astimezone(IST).hour == 17
            assert _parse_dt(by_title["Unexpected meeting"]["end_time"]).astimezone(IST).hour == 18
            assert _parse_dt(by_title["Gym"]["start_time"]).astimezone(IST).hour == 18
            assert _parse_dt(by_title["Gym"]["end_time"]).astimezone(IST).hour == 19
            assert _parse_dt(by_title["Study session"]["start_time"]).astimezone(IST).hour == 19
            assert _parse_dt(by_title["Study session"]["end_time"]).astimezone(IST).hour == 20

            assert "Unexpected meeting" in rep["explanation"]
            assert "Gym" in rep["explanation"]
            logs = client.get("/api/repair/logs", headers=headers).json()["logs"]
            assert len(logs) >= 1

            # 8: Notification sent (Twilio WhatsApp call + in-app notification log)
            assert rep["notification"]["external_delivered"] is True
            assert len(captured_twilio_calls) >= 2  # OTP + disruption alert
            last_msg = captured_twilio_calls[-1]["data"]["Body"]
            assert "Unexpected meeting" in last_msg and "Gym" in last_msg
            notifs = client.get("/api/notifications", headers=headers).json()["notifications"]
            assert any(n["event_type"] == "cronos_repair" for n in notifs)
        finally:
            if uid:
                _cleanup_supabase_user(uid)

    def test_04_calendar_sync_dedup_ics_and_delivery_app(self):
        client = TestClient(app)
        tag = uuid.uuid4().hex[:8]
        uid = None
        try:
            su = client.post("/api/auth/signup", json={"email": f"cal_{tag}@example.com", "password": "Password123!"})
            assert su.status_code == 200
            uid = su.json()["user"]["id"]
            tok = su.json()["access_token"]
            headers = {"Authorization": f"Bearer {tok}", **HEADERS_TZ}

            day_str = (datetime.now(timezone.utc) + timedelta(days=2)).strftime("%Y%m%d")
            ics_sample = (
                "BEGIN:VCALENDAR\r\n"
                "VERSION:2.0\r\n"
                "BEGIN:VEVENT\r\n"
                f"UID:ext-sync-{tag}\r\n"
                f"DTSTART:{day_str}T100000Z\r\n"
                f"DTEND:{day_str}T110000Z\r\n"
                "SUMMARY:Google Calendar Synced Standup\r\n"
                "LOCATION:Google Meet\r\n"
                "END:VEVENT\r\n"
                "END:VCALENDAR\r\n"
            )

            # First upload imports 1 event
            r1 = client.post(
                "/api/integrations/ics/upload",
                data={"ics_text": ics_sample},
                headers=headers,
            )
            assert r1.status_code == 200, r1.text
            assert r1.json()["imported"] == 1

            # Second upload of exact same event skips duplicate cleanly
            r2 = client.post(
                "/api/integrations/ics/upload",
                data={"ics_text": ics_sample},
                headers=headers,
            )
            assert r2.status_code == 200
            assert r2.json()["imported"] == 0
            assert r2.json()["skipped_duplicates"] == 1

            # Export .ics feed contains event
            exp = client.get("/api/integrations/ics/export", headers=headers)
            assert exp.status_code == 200
            assert "Google Calendar Synced Standup" in exp.text

            # Amazon delivery parser
            dlv = client.post(
                "/api/integrations/delivery/parse",
                json={"text": "Your Amazon package will be delivered tomorrow at 4:00 PM", "auto_save": True},
                headers=headers,
            )
            assert dlv.status_code == 200
            assert "Amazon" in dlv.json()["saved_item"]["title"]
        finally:
            if uid:
                _cleanup_supabase_user(uid)

    def test_05_honest_unconfigured_notification_status(self, monkeypatch):
        """Ensure notifications NEVER pretend external SMS/WhatsApp succeeded when credentials are absent."""
        monkeypatch.delenv("TWILIO_ACCOUNT_SID", raising=False)
        monkeypatch.delenv("TWILIO_AUTH_TOKEN", raising=False)
        monkeypatch.delenv("TWILIO_SMS_FROM", raising=False)
        monkeypatch.delenv("TWILIO_WHATSAPP_FROM", raising=False)
        monkeypatch.delenv("WHATSAPP_ACCESS_TOKEN", raising=False)
        monkeypatch.delenv("WHATSAPP_PHONE_NUMBER_ID", raising=False)

        uid = str(uuid.uuid4())
        res = start_phone_verification(uid, "+919876543210", channel="whatsapp")
        assert res["otp_sent"] is False
        assert res["status"] == "unconfigured"
        assert res["error"]

    def test_06_social_providers_guest_and_auto_name(self):
        """Verify /api/auth/providers, 1-click guest signup, OAuth metadata extraction, and email name inference."""
        from backend.auth import extract_oauth_profile, derive_name_from_email

        assert derive_name_from_email("alex.rivera24@gmail.com") == "Alex Rivera"
        prof = extract_oauth_profile({
            "email": "octocat@github.com",
            "user_metadata": {"name": "The Octocat", "avatar_url": "https://avatars.githubusercontent.com/u/583231"},
            "app_metadata": {"provider": "github"},
        })
        assert prof["full_name"] == "The Octocat"
        assert prof["avatar_url"].startswith("https://avatars.githubusercontent.com/")
        assert prof["oauth_provider"] == "github"

        client = TestClient(app)
        p_res = client.get("/api/auth/providers")
        assert p_res.status_code == 200
        p_data = p_res.json()
        ids = {p["id"] for p in p_data["providers"]}
        assert {"google", "github", "facebook"}.issubset(ids)
        assert p_data["guest_enabled"] is True

        # 1-Click Instant Guest Workspace
        g_uid = None
        try:
            g_res = client.post("/api/auth/guest", json={"display_name": "", "timezone": "Asia/Kolkata"})
            assert g_res.status_code == 200, g_res.text
            gd = g_res.json()
            assert gd["access_token"]
            g_uid = gd["user"]["id"]
            assert gd["user"]["is_guest"] is True
            assert gd["user"]["full_name"].startswith("Chrona Guest")

            me_res = client.get("/api/auth/me", headers={"Authorization": f"Bearer {gd['access_token']}"})
            assert me_res.status_code == 200
            assert me_res.json()["user"]["id"] == g_uid

            st_res = client.get("/api/auth/stats", headers={"Authorization": f"Bearer {gd['access_token']}"})
            assert st_res.status_code == 200
            st_data = st_res.json()
            assert "productivity_score" in st_data
            assert "rescheduled_completed_count" in st_data
            assert "missed_tasks" in st_data
        finally:
            if g_uid:
                _cleanup_supabase_user(g_uid)
