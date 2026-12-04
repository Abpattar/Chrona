# Chrona — Adaptive AI Time-Management Copilot

Chrona is a full-stack AI personal scheduling and day-repair assistant designed for students and busy professionals. Speak or type naturally in **Chrona AI Chat**, upload a timetable screenshot or PDF syllabus, and let Chrona extract multi-task schedules, reason dynamic transition buffers, detect disruptions, automatically rebalance conflicts while preserving fixed commitments, and keep you updated with live productivity insights and phone alerts.

**Live Application:** [https://neuravex-two.vercel.app](https://neuravex-two.vercel.app)

---

## Core Capabilities

- **Voice-First & Conversational Scheduling (`/chat`)**
  - Create multiple tasks from a single natural-language or voice command (Web Speech API + `MediaRecorder` transcription via Groq Whisper / Gemini audio fallback).
  - Context-aware schedule edits, cancellations, bulk clears, repeated-task deduplication, and multimodal timetable/PDF extraction (`📎` drag-and-drop).
- **Cronos Adaptive Day Repair (Chat-Driven)**
  - Automatically detects unexpected conflicts (e.g. a sudden 5–6 PM meeting), preserves immovable anchors (college lectures, exams, appointments), recalculates priorities/urgencies, moves flexible tasks into open focus windows, explains every adjustment, and dispatches alerts.
- **Dynamic Sky-Horizon Dashboard, Mind Map & Week Grid**
  - **Today (`/dashboard`):** 3D interactive Card Deck & Grid view with time-of-day sky atmosphere, live digital counter, and Focus/Pomodoro timer modal.
  - **Mind Map (`/calendar`) & Week Grid (`/week`):** Spatial workflow graph and 7-day calendar timeline with conflict markers, drag-to-adjust cards, and quick AI actions.
- **Accounts, Profile & Auto-Tracked Productivity Status**
  - Isolated per-user workspaces backed by Supabase Auth & JWT verification, supporting **Google / Facebook OAuth** (auto-importing name and profile photo), **1-Click Instant Guest Workspace**, and **Email Sign-Up/Login**.
  - Accessible directly from the header **Profile menu** → **Settings** (`Status`, `Edit Profile`, `Phone & Alerts`, `Calendars & Apps`), computing live productivity score, completed tasks, reschedules, missed items, and rescheduled-to-completed wins.
- **Calendar Sync & Real-Time Phone Notifications**
  - 2-way Google Calendar OAuth & free universal `.ics` / iCal URL/file sync without duplicates, plus Todoist import and smart delivery/timer action links.
  - Automatic reminders for upcoming tasks and overdue completions plus schedule-repair notifications via In-App inbox, free **`ntfy.sh` push / webhooks**, and **Twilio WhatsApp / SMS** (or Meta WhatsApp Cloud API).

---

## Project Structure

```text
Chrona/
├── api/                              # Vercel Node.js Serverless API (10 endpoints)
│   ├── _lib/chrona.js                # Gemini/Groq failover, Supabase helpers, Cronos repair, stats & alerts
│   ├── v4.js                         # Consolidated Auth, OAuth, Stats, Reminders, Integrations & Fixed anchor router
│   ├── chat.js                       # POST /api/chat (conversational scheduling + inline Cronos repair)
│   ├── chat/upload.js                # POST /api/chat/upload (multimodal image/PDF extraction)
│   ├── context.js                    # GET  /api/context (today/week disjoint schedule snapshot)
│   ├── events.js                     # GET  /api/events
│   ├── health.js                     # GET  /api/health
│   ├── process-event.js              # POST /api/process-event
│   └── schedule/
│       ├── auto-reschedule.js        # POST /api/schedule/auto-reschedule
│       ├── clear.js                  # DELETE /api/schedule/clear
│       └── items.js                  # GET/POST /api/schedule/items
│
├── backend/                          # Python FastAPI Backend (local engine + test suite)
│   ├── server.py                     # FastAPI app, scheduling pipeline, auth, stats, reminders & endpoints
│   ├── auth.py                       # Supabase Auth + local PBKDF2/HS256 JWT + Google/Facebook OAuth
│   ├── ai_router.py                  # Multi-key Gemini + Groq LLM router with automatic fallback
│   ├── voice.py                      # Groq Whisper + Gemini audio transcription
│   ├── notifications.py              # OTP phone verification, Twilio WhatsApp/SMS, Meta WhatsApp & ntfy.sh
│   ├── integrations.py               # Google Calendar OAuth, ICS parser/feed, Todoist & delivery links
│   ├── scheduling/
│   │   ├── conflict.py               # Overlap & fixed-commitment conflict detection
│   │   ├── cronos_repair.py          # Adaptive day repair & priority/urgency recalculation
│   │   ├── edf.py                    # Deadline-aware scheduling engine
│   │   ├── repair_engine.py          # Strategy proposals & slot scoring
│   │   ├── transitions.py            # AI cognitive/travel recovery gap reasoning
│   │   └── validator.py              # Schedule integrity & constraint validator
│   ├── agents/                       # Parsing, ingestion, enrichment, repair & explanation modules
│   ├── behavior/                     # Behavioral profile & EMA habit predictor
│   ├── cache/redis_client.py         # Upstash Redis cache with in-memory fallback
│   └── db/                           # Supabase client & encrypted SQLite local store
│
├── src/                              # React 18 + Vite + Tailwind CSS Frontend
│   ├── App.jsx                       # Unified shell, 4-tab nav, alerts bell, Profile menu & Focus timer
│   ├── context/AuthContext.jsx       # JWT session, OAuth callback handler & user profile state
│   ├── lib/                          # API client & sky theme helpers
│   ├── components/
│   │   ├── SettingsModal.jsx         # Profile editor, Productivity Status, Phone/ntfy Alerts & Calendars
│   │   ├── CardStack.jsx             # 3D interactive schedule deck
│   │   ├── CalendarMindmap.jsx       # ReactFlow pin-board mind map
│   │   ├── CalendarView.jsx          # 7-day calendar timeline grid
│   │   ├── FocusTimerModal.jsx       # Live Pomodoro/focus session modal
│   │   ├── RepairPanel.jsx           # Contextual task repair drawer
│   │   ├── FlipCounter.jsx           # Digital active/completed counter
│   │   └── GreetingQuote.jsx         # Time-of-day greeting widget
│   └── pages/
│       ├── Auth.jsx                  # Google, Facebook, Instant Guest & Email authentication
│       ├── Dashboard.jsx             # Sky-horizon Card Deck & Grid overview
│       ├── Chat.jsx                  # Copilot daylight Hub & conversational/voice AI stream
│       └── Calendar.jsx              # Mind Map / Week Grid route wrapper
│
├── supabase/migrations/              # Postgres schemas & per-user RLS migrations
├── tests/                            # End-to-end, scheduling engine & acceptance pytest suites
├── vercel.json                       # Build config, SPA routing & /api/v4 rewrites
└── run_servers.py                    # Local FastAPI + Vite dev runner
```

---

## Local Setup & Environment Variables

### 1. Environment Variables (`.env`)

Copy `.env.example` to `.env` and configure:

- **Core (Required):** `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`, `VITE_API_URL=/api`
- **AI Fallback & Cache (Recommended):** `GROQ_API_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
- **Notifications (Optional):** `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM`, `TWILIO_SMS_FROM`, or `WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` (free **`ntfy.sh`** push webhooks require zero keys)
- **OAuth / Calendar (Optional):** Configure Google / Facebook in Supabase Auth Providers or set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET`

### 2. Run Locally

```bash
# Install frontend dependencies
npm install

# Install Python backend dependencies
python3 -m venv backend/venv
./backend/venv/bin/pip install -r backend/requirements.txt

# Start both backend (:8000) and frontend (:5173)
python3 run_servers.py
```

### 3. Run Verification Tests

```bash
PYTHONPATH=.:backend ./backend/venv/bin/pytest tests/ -v
npm run build
```
