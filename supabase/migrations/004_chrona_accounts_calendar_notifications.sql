-- ============================================================
-- CHRONA SCHEMA MIGRATION v4.0
-- Accounts, Phone Verification, Calendar Sync, Notifications & Cronos Repair
-- ============================================================
-- Run in Supabase SQL Editor. Safe to re-run (idempotent).

-- 1. USER ACCOUNTS METADATA & PREFERENCES
CREATE TABLE IF NOT EXISTS user_accounts_meta (
    user_id               UUID PRIMARY KEY,
    email                 TEXT,
    full_name             TEXT,
    phone_number          TEXT,
    phone_verified        BOOLEAN DEFAULT FALSE,
    whatsapp_opt_in       BOOLEAN DEFAULT TRUE,
    sms_opt_in            BOOLEAN DEFAULT TRUE,
    notification_channel  TEXT DEFAULT 'whatsapp',  -- whatsapp | sms | in_app
    timezone              TEXT DEFAULT 'Asia/Kolkata',
    wake_time             TEXT DEFAULT '07:30',
    sleep_time            TEXT DEFAULT '23:00',
    ics_feed_token        TEXT UNIQUE,
    created_at            TIMESTAMPTZ DEFAULT NOW(),
    updated_at            TIMESTAMPTZ DEFAULT NOW()
);

-- 2. PHONE OTP VERIFICATIONS
CREATE TABLE IF NOT EXISTS phone_verifications (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL,
    phone_e164  TEXT NOT NULL,
    channel     TEXT DEFAULT 'sms',
    otp_hash    TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL,
    attempts    INT DEFAULT 0,
    verified    BOOLEAN DEFAULT FALSE,
    created_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_phone_verifications_user ON phone_verifications (user_id, created_at DESC);

-- 3. CALENDAR & APP INTEGRATIONS
CREATE TABLE IF NOT EXISTS calendar_integrations (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL,
    provider          TEXT NOT NULL, -- google_calendar | ics_feed | todoist | webhook | food_delivery | amazon_tracking
    display_name      TEXT,
    status            TEXT DEFAULT 'connected', -- connected | disconnected | error
    config_json       JSONB DEFAULT '{}',       -- non-secret config (calendar_id, feed_url, webhook_url, etc.)
    credentials_enc   TEXT,                     -- Fernet-encrypted OAuth/API credentials
    last_synced_at    TIMESTAMPTZ,
    created_at        TIMESTAMPTZ DEFAULT NOW(),
    updated_at        TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (user_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_calendar_integrations_user ON calendar_integrations (user_id);

-- 4. EXTERNAL EVENTS (DEDUPLICATED)
CREATE TABLE IF NOT EXISTS external_events (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL,
    provider          TEXT NOT NULL,
    external_event_id TEXT NOT NULL,
    schedule_item_id  UUID REFERENCES schedule_items(id) ON DELETE SET NULL,
    title             TEXT NOT NULL,
    start_time        TIMESTAMPTZ NOT NULL,
    end_time          TIMESTAMPTZ NOT NULL,
    location          TEXT,
    is_fixed          BOOLEAN DEFAULT TRUE,
    etag              TEXT,
    raw_payload       JSONB DEFAULT '{}',
    synced_at         TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (user_id, provider, external_event_id)
);
CREATE INDEX IF NOT EXISTS idx_external_events_user ON external_events (user_id, start_time);

-- 5. NOTIFICATION DELIVERY LOGS
CREATE TABLE IF NOT EXISTS notification_logs (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    channel             TEXT NOT NULL, -- whatsapp | sms | in_app | webhook
    recipient           TEXT,
    title               TEXT NOT NULL,
    body                TEXT NOT NULL,
    event_type          TEXT DEFAULT 'schedule_update',
    status              TEXT NOT NULL, -- sent | failed | skipped | read
    provider_message_id TEXT,
    error_detail        TEXT,
    metadata            JSONB DEFAULT '{}',
    read_at             TIMESTAMPTZ,
    created_at          TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notification_logs_user ON notification_logs (user_id, created_at DESC);

-- 6. CRONOS ADAPTIVE REPAIR AUDIT LOG
CREATE TABLE IF NOT EXISTS repair_logs (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL,
    disruption_title  TEXT NOT NULL,
    disruption_start  TIMESTAMPTZ,
    disruption_end    TIMESTAMPTZ,
    affected_tasks    JSONB NOT NULL,
    changes           JSONB NOT NULL,
    explanation       TEXT NOT NULL,
    notification_sent BOOLEAN DEFAULT FALSE,
    created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_repair_logs_user ON repair_logs (user_id, created_at DESC);

-- 7. ENABLE ROW-LEVEL SECURITY FOR USER ISOLATION
ALTER TABLE schedule_items ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_schedule_items_isolation" ON schedule_items
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE behavior_profiles ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_behavior_profiles_isolation" ON behavior_profiles
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE user_accounts_meta ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_user_accounts_meta_isolation" ON user_accounts_meta
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE calendar_integrations ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_calendar_integrations_isolation" ON calendar_integrations
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE external_events ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_external_events_isolation" ON external_events
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE notification_logs ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_notification_logs_isolation" ON notification_logs
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE repair_logs ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
    CREATE POLICY "chrona_repair_logs_isolation" ON repair_logs
        FOR ALL USING (auth.uid()::text = user_id::text)
        WITH CHECK (auth.uid()::text = user_id::text);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
