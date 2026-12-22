-- Atomic memory correction and persistent inline-request claiming.
-- Additive and idempotent: existing rows and tables stay untouched.

-- One value per memory slot. Mirrors the slot rule used by _shared/auto-memory.ts
-- so concurrent corrections replace the same existing row.
CREATE OR REPLACE FUNCTION public.saeed_ai_memory_slot(p_fact text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN btrim(COALESCE(p_fact, '')) ~ '^اسم[[:space:]]+[^[:space:]]+[[:space:]]'
      THEN 'اسم ' || (regexp_match(btrim(p_fact), '^اسم[[:space:]]+([^[:space:]]+)[[:space:]]'))[1]
    WHEN btrim(COALESCE(p_fact, '')) LIKE 'شغلش %' THEN 'شغل'
    WHEN btrim(COALESCE(p_fact, '')) LIKE 'سنش %' THEN 'سن'
    WHEN btrim(COALESCE(p_fact, '')) LIKE 'اهل %' THEN 'اهل'
    ELSE NULL
  END
$$;
REVOKE ALL ON FUNCTION public.saeed_ai_memory_slot(text) FROM PUBLIC, anon, authenticated;

-- Read the current rows, remove stale values for corrected slots and insert the
-- new values in one transaction. Concurrent corrections for one user serialize
-- on an advisory lock, so two corrections for one slot leave one value. Any
-- error rolls the whole change back and keeps the previous value.
CREATE OR REPLACE FUNCTION public.saeed_ai_memory_correct(
  p_user_id bigint,
  p_facts jsonb,
  p_limit integer DEFAULT 30
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_in text[] := '{}';
  v_item jsonb;
  v_fact text;
  v_existing text[];
  v_stale bigint[];
  v_fresh text[] := '{}';
  v_kept integer;
  v_room integer;
BEGIN
  IF p_user_id IS NULL OR p_user_id <= 0 THEN RAISE EXCEPTION 'invalid memory user'; END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN RAISE EXCEPTION 'invalid memory limit'; END IF;
  IF jsonb_typeof(COALESCE(p_facts, '[]'::jsonb)) <> 'array' THEN RAISE EXCEPTION 'invalid memory facts'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(p_user_id);

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_facts, '[]'::jsonb)) LOOP
    IF jsonb_typeof(v_item) <> 'string' THEN CONTINUE; END IF;
    v_fact := btrim(v_item #>> '{}');
    IF char_length(v_fact) < 3 OR char_length(v_fact) > 300 THEN CONTINUE; END IF;
    IF NOT (v_fact = ANY(v_in)) THEN v_in := array_append(v_in, v_fact); END IF;
  END LOOP;
  IF cardinality(v_in) = 0 THEN RETURN '[]'::jsonb; END IF;

  -- Freeze this user's rows for the rest of the transaction.
  PERFORM 1 FROM public.saeed_ai_memories m
   WHERE m.telegram_user_id = p_user_id FOR UPDATE;

  SELECT COALESCE(array_agg(m.id), '{}'::bigint[]) INTO v_stale
    FROM public.saeed_ai_memories m
   WHERE m.telegram_user_id = p_user_id
     AND public.saeed_ai_memory_slot(m.fact) IS NOT NULL
     AND public.saeed_ai_memory_slot(m.fact) IN (
       SELECT public.saeed_ai_memory_slot(f)
         FROM unnest(v_in) AS f
        WHERE public.saeed_ai_memory_slot(f) IS NOT NULL
     )
     AND NOT (m.fact = ANY(v_in));

  SELECT COALESCE(array_agg(m.fact), '{}'::text[]) INTO v_existing
    FROM public.saeed_ai_memories m
   WHERE m.telegram_user_id = p_user_id;

  v_kept := cardinality(v_existing) - cardinality(v_stale);
  v_room := GREATEST(p_limit - v_kept, 0);

  FOR v_fact IN SELECT unnest(v_in) LOOP
    IF NOT (v_fact = ANY(v_existing)) AND cardinality(v_fresh) < v_room THEN
      v_fresh := array_append(v_fresh, v_fact);
    END IF;
  END LOOP;

  IF cardinality(v_stale) > 0 THEN
    DELETE FROM public.saeed_ai_memories m
     WHERE m.telegram_user_id = p_user_id AND m.id = ANY(v_stale);
  END IF;
  IF cardinality(v_fresh) > 0 THEN
    INSERT INTO public.saeed_ai_memories (telegram_user_id, fact, source_kind, source_ref, updated_at)
    SELECT p_user_id, f, 'auto', 'chat', now() FROM unnest(v_fresh) AS f
    ON CONFLICT (telegram_user_id, fact) DO NOTHING;
  END IF;

  RETURN to_jsonb(v_fresh);
END $$;
REVOKE ALL ON FUNCTION public.saeed_ai_memory_correct(bigint, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_memory_correct(bigint, jsonb, integer) TO service_role;

-- Persist the Telegram update id before any inline model call. The metrics
-- table's primary key makes the claim atomic across service instances.
CREATE OR REPLACE FUNCTION public.saeed_ai_inline_claim(
  p_update_id bigint,
  p_user_id bigint,
  p_provider text,
  p_model text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_update_id IS NULL OR p_update_id <= 0 OR p_user_id IS NULL OR p_user_id <= 0 THEN
    RAISE EXCEPTION 'invalid inline claim';
  END IF;
  INSERT INTO public.saeed_ai_metrics
    (telegram_update_id, telegram_user_id, provider, model, status, created_at, updated_at)
  VALUES
    (p_update_id, p_user_id, p_provider, p_model, 'running', now(), now())
  ON CONFLICT (telegram_update_id) DO NOTHING;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.saeed_ai_inline_claim(bigint, bigint, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_inline_claim(bigint, bigint, text, text) TO service_role;

-- Store the model's reported usage as soon as it is known, independent of
-- Telegram delivery. The claimed row belongs to the same update and user.
CREATE OR REPLACE FUNCTION public.saeed_ai_inline_finish(
  p_update_id bigint,
  p_user_id bigint,
  p_provider text,
  p_model text,
  p_status text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_error_code text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_status NOT IN ('success', 'failed', 'unavailable') THEN
    RAISE EXCEPTION 'invalid inline status';
  END IF;
  UPDATE public.saeed_ai_metrics
     SET provider = p_provider,
         model = p_model,
         status = p_status,
         input_tokens = p_input_tokens,
         output_tokens = p_output_tokens,
         error_code = p_error_code,
         updated_at = now()
   WHERE telegram_update_id = p_update_id
     AND telegram_user_id = p_user_id;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.saeed_ai_inline_finish(bigint, bigint, text, text, text, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_inline_finish(bigint, bigint, text, text, text, integer, integer, text) TO service_role;

CREATE OR REPLACE FUNCTION public.saeed_ai_schema_version()
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT '20261221000000'::text $$;
REVOKE ALL ON FUNCTION public.saeed_ai_schema_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_schema_version() TO service_role;
