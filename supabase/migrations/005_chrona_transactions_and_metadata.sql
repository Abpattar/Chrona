-- ============================================================
-- CHRONA SCHEMA MIGRATION v5.0
-- Atomic PostgreSQL Schedule Transactions, Distributed Locks,
-- Idempotency Keys, and Scheduling-Critical Metadata Persistence
-- ============================================================
-- Run in Supabase SQL Editor or via `supabase db push`.
-- Safe to re-run (idempotent).
-- ============================================================

-- 1. EXTEND schedule_items WITH SCHEDULING-CRITICAL METADATA
--    AND ALLOW RECOVERABLE UNSCHEDULABLE ROWS (NULL start/end)
ALTER TABLE public.schedule_items ALTER COLUMN start_time DROP NOT NULL;
ALTER TABLE public.schedule_items ALTER COLUMN end_time DROP NOT NULL;

ALTER TABLE public.schedule_items DROP CONSTRAINT IF EXISTS no_zero_duration;
ALTER TABLE public.schedule_items
  ADD CONSTRAINT no_zero_duration CHECK (
    (start_time IS NULL AND end_time IS NULL)
    OR (start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time)
  );

ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS duration_minutes INT DEFAULT 60;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS original_duration_minutes INT;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS remaining_duration_minutes INT;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS splittable BOOLEAN;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS depends_on JSONB DEFAULT '[]'::jsonb;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS preferred_period TEXT;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS split_group_id TEXT;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS parent_task_id TEXT;
ALTER TABLE public.schedule_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_schedule_items_active_user
  ON public.schedule_items (user_id, start_time)
  WHERE status <> 'cancelled';

-- 2. DISTRIBUTED LOCKS TABLE FOR MULTI-INSTANCE VERCEL CONCURRENCY
CREATE TABLE IF NOT EXISTS public.schedule_locks (
  lock_key    TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_schedule_locks_expires
  ON public.schedule_locks (expires_at);

ALTER TABLE public.schedule_locks ENABLE ROW LEVEL SECURITY;

-- 3. DISTRIBUTED IDEMPOTENCY STORE
CREATE TABLE IF NOT EXISTS public.schedule_idempotency (
  user_id         UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  result_json     JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_schedule_idempotency_expires
  ON public.schedule_idempotency (expires_at);

ALTER TABLE public.schedule_idempotency ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "chrona_schedule_idempotency_isolation"
    ON public.schedule_idempotency
    FOR ALL
    TO authenticated
    USING ((select auth.uid()) = user_id)
    WITH CHECK ((select auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 4. DISTRIBUTED LOCK RPCs
CREATE OR REPLACE FUNCTION public.chrona_acquire_distributed_lock(
  p_lock_key TEXT,
  p_owner_id TEXT,
  p_ttl_seconds INT DEFAULT 30
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner TEXT;
  v_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_uid TEXT := COALESCE((SELECT auth.uid())::text, '');
BEGIN
  IF v_role <> 'service_role' AND (v_uid = '' OR p_lock_key <> ('user:' || v_uid)) THEN
    RAISE EXCEPTION 'Unauthorized lock acquisition';
  END IF;

  INSERT INTO public.schedule_locks (lock_key, owner_id, acquired_at, expires_at)
  VALUES (p_lock_key, p_owner_id, NOW(), NOW() + make_interval(secs => GREATEST(5, p_ttl_seconds)))
  ON CONFLICT (lock_key) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        acquired_at = NOW(),
        expires_at = EXCLUDED.expires_at
    WHERE public.schedule_locks.expires_at < NOW()
       OR public.schedule_locks.owner_id = EXCLUDED.owner_id
  RETURNING owner_id INTO v_owner;

  RETURN v_owner = p_owner_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.chrona_release_distributed_lock(
  p_lock_key TEXT,
  p_owner_id TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INT;
  v_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_uid TEXT := COALESCE((SELECT auth.uid())::text, '');
BEGIN
  IF v_role <> 'service_role' AND (v_uid = '' OR p_lock_key <> ('user:' || v_uid)) THEN
    RAISE EXCEPTION 'Unauthorized lock release';
  END IF;

  DELETE FROM public.schedule_locks
  WHERE lock_key = p_lock_key AND owner_id = p_owner_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.chrona_get_idempotency(
  p_user_id UUID,
  p_idempotency_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.schedule_idempotency%ROWTYPE;
  v_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
BEGIN
  IF v_role <> 'service_role' AND (SELECT auth.uid()) IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Unauthorized idempotency lookup';
  END IF;

  DELETE FROM public.schedule_idempotency WHERE expires_at < NOW();

  SELECT * INTO v_row
  FROM public.schedule_idempotency
  WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;

  IF NOT FOUND OR v_row.expires_at < NOW() THEN
    RETURN jsonb_build_object('hit', false);
  END IF;

  RETURN jsonb_build_object('hit', true, 'result', v_row.result_json);
END;
$$;

CREATE OR REPLACE FUNCTION public.chrona_set_idempotency(
  p_user_id UUID,
  p_idempotency_key TEXT,
  p_result JSONB,
  p_ttl_seconds INT DEFAULT 300
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
BEGIN
  IF v_role <> 'service_role' AND (SELECT auth.uid()) IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Unauthorized idempotency store';
  END IF;

  INSERT INTO public.schedule_idempotency (user_id, idempotency_key, result_json, created_at, expires_at)
  VALUES (
    p_user_id,
    p_idempotency_key,
    p_result,
    NOW(),
    NOW() + make_interval(secs => GREATEST(10, p_ttl_seconds))
  )
  ON CONFLICT (user_id, idempotency_key) DO UPDATE
    SET result_json = EXCLUDED.result_json,
        expires_at = EXCLUDED.expires_at;

  RETURN TRUE;
END;
$$;

-- 5. GENUINE ATOMIC POSTGRES TRANSACTION FOR ALL SCHEDULE MUTATIONS
CREATE OR REPLACE FUNCTION public.chrona_apply_schedule_mutations(
  p_user_id UUID,
  p_inserts JSONB DEFAULT '[]'::jsonb,
  p_updates JSONB DEFAULT '[]'::jsonb,
  p_deletes UUID[] DEFAULT '{}'::uuid[],
  p_lock_key TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_idempotency_ttl_seconds INT DEFAULT 300
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_existing_idem JSONB;
  v_del_ids UUID[] := '{}'::uuid[];
  v_upd JSONB;
  v_upd_id UUID;
  v_patch JSONB;
  v_upd_row public.schedule_items%ROWTYPE;
  v_upd_out JSONB := '[]'::jsonb;
  v_ins JSONB;
  v_ins_row public.schedule_items%ROWTYPE;
  v_ins_out JSONB := '[]'::jsonb;
  v_result JSONB;
BEGIN
  IF v_role <> 'service_role' AND (SELECT auth.uid()) IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Unauthorized schedule mutation attempt';
  END IF;

  -- Serialize concurrent transactions per user/lock inside PostgreSQL
  PERFORM pg_advisory_xact_lock(hashtext('chrona:' || COALESCE(p_lock_key, p_user_id::text)));

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    DELETE FROM public.schedule_idempotency WHERE expires_at < NOW();
    SELECT result_json INTO v_existing_idem
    FROM public.schedule_idempotency
    WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key AND expires_at >= NOW();
    IF v_existing_idem IS NOT NULL THEN
      RETURN v_existing_idem || jsonb_build_object('idempotent_replay', true);
    END IF;
  END IF;

  -- 1. Deletes
  IF p_deletes IS NOT NULL AND array_length(p_deletes, 1) > 0 THEN
    WITH deleted AS (
      DELETE FROM public.schedule_items
      WHERE user_id = p_user_id AND id = ANY(p_deletes)
      RETURNING id
    )
    SELECT COALESCE(array_agg(id), '{}'::uuid[]) INTO v_del_ids FROM deleted;
  END IF;

  -- 2. Updates (respecting explicit NULL values via JSON key checks `?`)
  FOR v_upd IN SELECT * FROM jsonb_array_elements(COALESCE(p_updates, '[]'::jsonb))
  LOOP
    v_upd_id := (v_upd->>'id')::uuid;
    v_patch := COALESCE(v_upd->'patch', '{}'::jsonb);

    UPDATE public.schedule_items
    SET
      title = CASE WHEN v_patch ? 'title' THEN v_patch->>'title' ELSE title END,
      task_type = CASE WHEN v_patch ? 'task_type' THEN v_patch->>'task_type' ELSE task_type END,
      start_time = CASE WHEN v_patch ? 'start_time' THEN NULLIF(v_patch->>'start_time', '')::timestamptz ELSE start_time END,
      end_time = CASE WHEN v_patch ? 'end_time' THEN NULLIF(v_patch->>'end_time', '')::timestamptz ELSE end_time END,
      deadline = CASE WHEN v_patch ? 'deadline' THEN NULLIF(v_patch->>'deadline', '')::timestamptz ELSE deadline END,
      priority = CASE WHEN v_patch ? 'priority' THEN (v_patch->>'priority')::int ELSE priority END,
      flexibility = CASE WHEN v_patch ? 'flexibility' THEN (v_patch->>'flexibility')::boolean ELSE flexibility END,
      status = CASE WHEN v_patch ? 'status' THEN v_patch->>'status' ELSE status END,
      completion_note = CASE WHEN v_patch ? 'completion_note' THEN v_patch->>'completion_note' ELSE completion_note END,
      actual_start = CASE WHEN v_patch ? 'actual_start' THEN NULLIF(v_patch->>'actual_start', '')::timestamptz ELSE actual_start END,
      actual_end = CASE WHEN v_patch ? 'actual_end' THEN NULLIF(v_patch->>'actual_end', '')::timestamptz ELSE actual_end END,
      duration_minutes = CASE WHEN v_patch ? 'duration_minutes' THEN (v_patch->>'duration_minutes')::int ELSE duration_minutes END,
      original_duration_minutes = CASE WHEN v_patch ? 'original_duration_minutes' THEN (v_patch->>'original_duration_minutes')::int ELSE original_duration_minutes END,
      remaining_duration_minutes = CASE WHEN v_patch ? 'remaining_duration_minutes' THEN (v_patch->>'remaining_duration_minutes')::int ELSE remaining_duration_minutes END,
      splittable = CASE WHEN v_patch ? 'splittable' THEN (v_patch->>'splittable')::boolean ELSE splittable END,
      depends_on = CASE WHEN v_patch ? 'depends_on' THEN COALESCE(v_patch->'depends_on', '[]'::jsonb) ELSE depends_on END,
      preferred_period = CASE WHEN v_patch ? 'preferred_period' THEN v_patch->>'preferred_period' ELSE preferred_period END,
      split_group_id = CASE WHEN v_patch ? 'split_group_id' THEN v_patch->>'split_group_id' ELSE split_group_id END,
      parent_task_id = CASE WHEN v_patch ? 'parent_task_id' THEN v_patch->>'parent_task_id' ELSE parent_task_id END,
      updated_at = NOW()
    WHERE id = v_upd_id AND user_id = p_user_id
    RETURNING * INTO v_upd_row;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Schedule item % not found or not owned by user %', v_upd_id, p_user_id;
    END IF;

    v_upd_out := v_upd_out || jsonb_build_array(to_jsonb(v_upd_row));
  END LOOP;

  -- 3. Inserts
  FOR v_ins IN SELECT * FROM jsonb_array_elements(COALESCE(p_inserts, '[]'::jsonb))
  LOOP
    INSERT INTO public.schedule_items (
      user_id,
      title,
      task_type,
      start_time,
      end_time,
      deadline,
      priority,
      flexibility,
      status,
      completion_note,
      actual_start,
      actual_end,
      duration_minutes,
      original_duration_minutes,
      remaining_duration_minutes,
      splittable,
      depends_on,
      preferred_period,
      split_group_id,
      parent_task_id,
      updated_at
    )
    VALUES (
      p_user_id,
      COALESCE(v_ins->>'title', 'Untitled Task'),
      COALESCE(v_ins->>'task_type', 'task'),
      NULLIF(v_ins->>'start_time', '')::timestamptz,
      NULLIF(v_ins->>'end_time', '')::timestamptz,
      NULLIF(v_ins->>'deadline', '')::timestamptz,
      COALESCE((v_ins->>'priority')::int, 3),
      COALESCE((v_ins->>'flexibility')::boolean, true),
      COALESCE(v_ins->>'status', 'scheduled'),
      v_ins->>'completion_note',
      NULLIF(v_ins->>'actual_start', '')::timestamptz,
      NULLIF(v_ins->>'actual_end', '')::timestamptz,
      (v_ins->>'duration_minutes')::int,
      (v_ins->>'original_duration_minutes')::int,
      (v_ins->>'remaining_duration_minutes')::int,
      CASE WHEN v_ins ? 'splittable' AND v_ins->>'splittable' IS NOT NULL THEN (v_ins->>'splittable')::boolean ELSE NULL END,
      COALESCE(v_ins->'depends_on', '[]'::jsonb),
      v_ins->>'preferred_period',
      v_ins->>'split_group_id',
      v_ins->>'parent_task_id',
      NOW()
    )
    RETURNING * INTO v_ins_row;

    v_ins_out := v_ins_out || jsonb_build_array(to_jsonb(v_ins_row));
  END LOOP;

  v_result := jsonb_build_object(
    'inserted', v_ins_out,
    'updated', v_upd_out,
    'deleted_ids', to_jsonb(v_del_ids),
    'deletedCount', COALESCE(array_length(v_del_ids, 1), 0),
    'transaction', 'postgres_rpc'
  );

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    INSERT INTO public.schedule_idempotency (user_id, idempotency_key, result_json, created_at, expires_at)
    VALUES (
      p_user_id,
      p_idempotency_key,
      v_result,
      NOW(),
      NOW() + make_interval(secs => GREATEST(10, p_idempotency_ttl_seconds))
    )
    ON CONFLICT (user_id, idempotency_key) DO UPDATE
      SET result_json = EXCLUDED.result_json,
          expires_at = EXCLUDED.expires_at;
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.chrona_acquire_distributed_lock(TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chrona_acquire_distributed_lock(TEXT, TEXT, INT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.chrona_release_distributed_lock(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chrona_release_distributed_lock(TEXT, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.chrona_get_idempotency(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chrona_get_idempotency(UUID, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.chrona_set_idempotency(UUID, TEXT, JSONB, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chrona_set_idempotency(UUID, TEXT, JSONB, INT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.chrona_apply_schedule_mutations(UUID, JSONB, JSONB, UUID[], TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chrona_apply_schedule_mutations(UUID, JSONB, JSONB, UUID[], TEXT, TEXT, INT) TO authenticated, service_role;
