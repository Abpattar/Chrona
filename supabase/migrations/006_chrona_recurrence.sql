-- ============================================================
-- CHRONA SCHEMA MIGRATION v6.0
-- Recurring Tasks, Stable Series Rules, Exceptions, Vacations,
-- Completion History & Long-Term Scheduling
-- ============================================================
-- Safe to re-run (idempotent).
-- Run in Supabase SQL Editor or via `supabase db push`.
-- ============================================================

-- 1. RECURRENCE SERIES RULES TABLE
CREATE TABLE IF NOT EXISTS public.recurrence_series (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title             TEXT NOT NULL,
  task_type         TEXT NOT NULL DEFAULT 'task',
  priority          INT NOT NULL DEFAULT 3,
  flexibility       BOOLEAN NOT NULL DEFAULT TRUE,
  movability        TEXT NOT NULL DEFAULT 'fluid',
  splittable        BOOLEAN,
  preferred_period  TEXT,
  depends_on        JSONB NOT NULL DEFAULT '[]'::jsonb,
  venue             TEXT,
  duration_minutes  INT NOT NULL DEFAULT 60,
  local_start_time  TEXT, -- HH:MM in user local timezone (NULL = flexible slot per day)
  frequency         TEXT NOT NULL DEFAULT 'daily', -- daily|weekly|weekdays|selected_days|alternate_days|monthly|custom
  interval_value    INT NOT NULL DEFAULT 1,
  interval_unit     TEXT NOT NULL DEFAULT 'day',   -- day|week|month
  by_days           INT[] NOT NULL DEFAULT '{}'::int[], -- 0=Sun .. 6=Sat
  by_month_day      INT,
  start_date        DATE NOT NULL,
  end_date          DATE, -- NULL = indefinite commitment
  max_occurrences   INT,  -- NULL = unbounded
  exceptions        JSONB NOT NULL DEFAULT '{}'::jsonb, -- { "YYYY-MM-DD": { type, start_time, end_time, actual_end, status, reason, updated_at } }
  vacation_ranges   JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{ start_date, end_date, reason }]
  completion_count  INT NOT NULL DEFAULT 0,
  missed_count      INT NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'active', -- active|paused|cancelled|completed
  timezone          TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  parent_series_id  UUID REFERENCES public.recurrence_series(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recurrence_series_user_status
  ON public.recurrence_series (user_id, status);

ALTER TABLE public.recurrence_series ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "chrona_recurrence_series_isolation"
    ON public.recurrence_series
    FOR ALL
    TO authenticated
    USING ((select auth.uid()) = user_id)
    WITH CHECK ((select auth.uid()) = user_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. LINK INDIVIDUAL OCCURRENCES IN schedule_items TO THEIR SERIES
ALTER TABLE public.schedule_items
  ADD COLUMN IF NOT EXISTS series_id UUID REFERENCES public.recurrence_series(id) ON DELETE SET NULL;

ALTER TABLE public.schedule_items
  ADD COLUMN IF NOT EXISTS occurrence_date DATE;

ALTER TABLE public.schedule_items
  ADD COLUMN IF NOT EXISTS is_exception BOOLEAN NOT NULL DEFAULT FALSE;

-- Prevent duplicate active occurrences for the same series & date
DROP INDEX IF EXISTS idx_schedule_items_series_occurrence;
CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_items_series_occurrence
  ON public.schedule_items (series_id, occurrence_date)
  WHERE series_id IS NOT NULL AND occurrence_date IS NOT NULL AND status <> 'cancelled';

-- 3. EXTEND chrona_apply_schedule_mutations FOR ATOMIC SERIES + OCCURRENCE + EXCEPTION + IDEMPOTENCY TRANSACTIONS
DROP FUNCTION IF EXISTS public.chrona_apply_schedule_mutations(UUID, JSONB, JSONB, UUID[], TEXT, TEXT, INT, BIGINT, JSONB);
DROP FUNCTION IF EXISTS public.chrona_apply_schedule_mutations(UUID, JSONB, JSONB, UUID[], TEXT, TEXT, INT, BIGINT, JSONB, JSONB);
CREATE OR REPLACE FUNCTION public.chrona_apply_schedule_mutations(
  p_user_id UUID,
  p_inserts JSONB DEFAULT '[]'::jsonb,
  p_updates JSONB DEFAULT '[]'::jsonb,
  p_deletes UUID[] DEFAULT '{}'::uuid[],
  p_lock_key TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_idempotency_ttl_seconds INT DEFAULT 300,
  p_expected_fence_token BIGINT DEFAULT NULL,
  p_idempotency_payload JSONB DEFAULT NULL,
  p_series_ops JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claims_txt TEXT := NULLIF(current_setting('request.jwt.claims', true), '');
  v_role TEXT := COALESCE(
    NULLIF((SELECT auth.role()), ''),
    CASE WHEN v_claims_txt IS NOT NULL AND left(v_claims_txt, 1) = '{' THEN v_claims_txt::jsonb ->> 'role' ELSE NULL END,
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    ''
  );
  v_eff_lock TEXT := COALESCE(p_lock_key, 'user:' || p_user_id::text);
  v_lock public.schedule_locks%ROWTYPE;
  v_existing_idem JSONB;
  v_sr_op JSONB;
  v_sr_kind TEXT;
  v_sr_data JSONB;
  v_sr_id UUID;
  v_occ_key TEXT;
  v_prev_exc JSONB;
  v_new_exc JSONB;
  v_sr_row public.recurrence_series%ROWTYPE;
  v_sr_out JSONB := '[]'::jsonb;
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
  v_idem_store JSONB;
BEGIN
  IF v_role <> 'service_role' AND (SELECT auth.uid()) IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Unauthorized schedule mutation attempt';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('chrona:' || v_eff_lock));

  IF p_expected_fence_token IS NOT NULL THEN
    SELECT * INTO v_lock
    FROM public.schedule_locks
    WHERE lock_key = v_eff_lock
    FOR UPDATE;

    IF FOUND THEN
      IF p_expected_fence_token < v_lock.fence_token OR p_expected_fence_token <= v_lock.committed_fence_token THEN
        RAISE EXCEPTION 'Stale fencing token % (active=%, committed=%) for lock %',
          p_expected_fence_token, v_lock.fence_token, v_lock.committed_fence_token, v_eff_lock;
      END IF;
      UPDATE public.schedule_locks
      SET committed_fence_token = GREATEST(committed_fence_token, p_expected_fence_token)
      WHERE lock_key = v_eff_lock;
    END IF;
  END IF;

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    DELETE FROM public.schedule_idempotency WHERE expires_at < NOW();
    SELECT result_json INTO v_existing_idem
    FROM public.schedule_idempotency
    WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key AND expires_at >= NOW();
    IF v_existing_idem IS NOT NULL THEN
      RETURN (CASE WHEN v_existing_idem ? '__mutation' THEN v_existing_idem->'__mutation' ELSE v_existing_idem END)
        || jsonb_build_object('idempotent_replay', true);
    END IF;
  END IF;

  -- 0. Series operations executed FIRST inside transaction so FK references on inserted/updated occurrences are satisfied atomically
  FOR v_sr_op IN SELECT * FROM jsonb_array_elements(COALESCE(p_series_ops, '[]'::jsonb))
  LOOP
    v_sr_kind := lower(COALESCE(v_sr_op->>'op', 'upsert'));
    IF v_sr_kind = 'upsert' THEN
      v_sr_data := COALESCE(v_sr_op->'series', v_sr_op);
      v_sr_id := COALESCE(NULLIF(v_sr_data->>'id', '')::uuid, gen_random_uuid());
      INSERT INTO public.recurrence_series (
        id, user_id, title, task_type, priority, flexibility, movability, splittable,
        preferred_period, depends_on, venue, duration_minutes, local_start_time,
        frequency, interval_value, interval_unit, by_days, by_month_day,
        start_date, end_date, max_occurrences, exceptions, vacation_ranges,
        completion_count, missed_count, status, timezone, parent_series_id, updated_at
      )
      VALUES (
        v_sr_id,
        p_user_id,
        COALESCE(v_sr_data->>'title', 'Recurring Commitment'),
        COALESCE(v_sr_data->>'task_type', 'task'),
        COALESCE((v_sr_data->>'priority')::int, 3),
        COALESCE((v_sr_data->>'flexibility')::boolean, true),
        COALESCE(v_sr_data->>'movability', 'fluid'),
        CASE WHEN v_sr_data ? 'splittable' AND v_sr_data->>'splittable' IS NOT NULL THEN (v_sr_data->>'splittable')::boolean ELSE NULL END,
        v_sr_data->>'preferred_period',
        COALESCE(v_sr_data->'depends_on', '[]'::jsonb),
        v_sr_data->>'venue',
        COALESCE((v_sr_data->>'duration_minutes')::int, 60),
        v_sr_data->>'local_start_time',
        COALESCE(v_sr_data->>'frequency', 'daily'),
        GREATEST(1, COALESCE((v_sr_data->>'interval_value')::int, 1)),
        COALESCE(v_sr_data->>'interval_unit', 'day'),
        COALESCE(ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_sr_data->'by_days', '[]'::jsonb))::int), '{}'::int[]),
        (v_sr_data->>'by_month_day')::int,
        COALESCE(NULLIF(v_sr_data->>'start_date', '')::date, CURRENT_DATE),
        NULLIF(v_sr_data->>'end_date', '')::date,
        (v_sr_data->>'max_occurrences')::int,
        COALESCE(v_sr_data->'exceptions', '{}'::jsonb),
        COALESCE(v_sr_data->'vacation_ranges', '[]'::jsonb),
        COALESCE((v_sr_data->>'completion_count')::int, 0),
        COALESCE((v_sr_data->>'missed_count')::int, 0),
        COALESCE(v_sr_data->>'status', 'active'),
        COALESCE(v_sr_data->>'timezone', 'Asia/Kolkata'),
        NULLIF(v_sr_data->>'parent_series_id', '')::uuid,
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        title = EXCLUDED.title,
        task_type = EXCLUDED.task_type,
        priority = EXCLUDED.priority,
        flexibility = EXCLUDED.flexibility,
        movability = EXCLUDED.movability,
        splittable = EXCLUDED.splittable,
        preferred_period = EXCLUDED.preferred_period,
        depends_on = EXCLUDED.depends_on,
        venue = EXCLUDED.venue,
        duration_minutes = EXCLUDED.duration_minutes,
        local_start_time = EXCLUDED.local_start_time,
        frequency = EXCLUDED.frequency,
        interval_value = EXCLUDED.interval_value,
        interval_unit = EXCLUDED.interval_unit,
        by_days = EXCLUDED.by_days,
        by_month_day = EXCLUDED.by_month_day,
        start_date = EXCLUDED.start_date,
        end_date = EXCLUDED.end_date,
        max_occurrences = EXCLUDED.max_occurrences,
        exceptions = EXCLUDED.exceptions,
        vacation_ranges = EXCLUDED.vacation_ranges,
        completion_count = EXCLUDED.completion_count,
        missed_count = EXCLUDED.missed_count,
        status = EXCLUDED.status,
        timezone = EXCLUDED.timezone,
        parent_series_id = EXCLUDED.parent_series_id,
        updated_at = NOW()
      WHERE public.recurrence_series.user_id = p_user_id
      RETURNING * INTO v_sr_row;
      IF FOUND THEN
        v_sr_out := v_sr_out || jsonb_build_array(to_jsonb(v_sr_row));
      END IF;

    ELSIF v_sr_kind = 'exception' THEN
      v_sr_id := NULLIF(v_sr_op->>'series_id', '')::uuid;
      v_occ_key := NULLIF(v_sr_op->>'occurrence_date', '');
      v_patch := COALESCE(v_sr_op->'patch', '{}'::jsonb);
      IF v_sr_id IS NOT NULL AND v_occ_key IS NOT NULL THEN
        SELECT * INTO v_sr_row FROM public.recurrence_series WHERE id = v_sr_id AND user_id = p_user_id FOR UPDATE;
        IF FOUND THEN
          v_prev_exc := COALESCE(v_sr_row.exceptions->v_occ_key, '{}'::jsonb);
          v_new_exc := v_prev_exc || v_patch || jsonb_build_object('updated_at', NOW()::text);
          UPDATE public.recurrence_series
          SET
            exceptions = jsonb_set(COALESCE(exceptions, '{}'::jsonb), ARRAY[v_occ_key], v_new_exc, true),
            completion_count = completion_count + CASE WHEN (v_patch->>'type') = 'completed' AND COALESCE(v_prev_exc->>'type', '') <> 'completed' THEN 1 ELSE 0 END,
            missed_count = missed_count + CASE WHEN (v_patch->>'type') = 'missed' AND COALESCE(v_prev_exc->>'type', '') <> 'missed' THEN 1 ELSE 0 END,
            updated_at = NOW()
          WHERE id = v_sr_id AND user_id = p_user_id
          RETURNING * INTO v_sr_row;
          v_sr_out := v_sr_out || jsonb_build_array(to_jsonb(v_sr_row));
        END IF;
      END IF;

    ELSIF v_sr_kind = 'delete' THEN
      v_sr_id := NULLIF(v_sr_op->>'series_id', '')::uuid;
      IF v_sr_id IS NOT NULL THEN
        DELETE FROM public.recurrence_series WHERE id = v_sr_id AND user_id = p_user_id;
      END IF;
    END IF;
  END LOOP;

  -- 1. Deletes
  IF p_deletes IS NOT NULL AND array_length(p_deletes, 1) > 0 THEN
    WITH deleted AS (
      DELETE FROM public.schedule_items
      WHERE user_id = p_user_id AND id = ANY(p_deletes)
      RETURNING id
    )
    SELECT COALESCE(array_agg(id), '{}'::uuid[]) INTO v_del_ids FROM deleted;
  END IF;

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
      series_id = CASE WHEN v_patch ? 'series_id' THEN NULLIF(v_patch->>'series_id', '')::uuid ELSE series_id END,
      occurrence_date = CASE WHEN v_patch ? 'occurrence_date' THEN NULLIF(v_patch->>'occurrence_date', '')::date ELSE occurrence_date END,
      is_exception = CASE WHEN v_patch ? 'is_exception' THEN COALESCE((v_patch->>'is_exception')::boolean, false) ELSE is_exception END,
      updated_at = NOW()
    WHERE id = v_upd_id AND user_id = p_user_id
    RETURNING * INTO v_upd_row;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Schedule item % not found or not owned by user %', v_upd_id, p_user_id;
    END IF;

    v_upd_out := v_upd_out || jsonb_build_array(to_jsonb(v_upd_row));
  END LOOP;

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
      series_id,
      occurrence_date,
      is_exception,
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
      NULLIF(v_ins->>'series_id', '')::uuid,
      NULLIF(v_ins->>'occurrence_date', '')::date,
      COALESCE((v_ins->>'is_exception')::boolean, false),
      NOW()
    )
    ON CONFLICT (series_id, occurrence_date)
      WHERE series_id IS NOT NULL AND occurrence_date IS NOT NULL AND status <> 'cancelled'
      DO NOTHING
    RETURNING * INTO v_ins_row;

    IF FOUND THEN
      v_ins_out := v_ins_out || jsonb_build_array(to_jsonb(v_ins_row));
    END IF;
  END LOOP;

  v_result := jsonb_build_object(
    'inserted', v_ins_out,
    'updated', v_upd_out,
    'deleted_ids', to_jsonb(v_del_ids),
    'deletedCount', COALESCE(array_length(v_del_ids, 1), 0),
    'series_updated', v_sr_out,
    'transaction', 'postgres_rpc',
    'fence_token', p_expected_fence_token
  );

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    v_idem_store := COALESCE(p_idempotency_payload, jsonb_build_object('__mutation_only', true)) || jsonb_build_object('__mutation', v_result);
    INSERT INTO public.schedule_idempotency (user_id, idempotency_key, result_json, created_at, expires_at)
    VALUES (
      p_user_id,
      p_idempotency_key,
      v_idem_store,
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

REVOKE ALL ON FUNCTION public.chrona_apply_schedule_mutations(UUID, JSONB, JSONB, UUID[], TEXT, TEXT, INT, BIGINT, JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.chrona_apply_schedule_mutations(UUID, JSONB, JSONB, UUID[], TEXT, TEXT, INT, BIGINT, JSONB, JSONB) TO authenticated, service_role;
