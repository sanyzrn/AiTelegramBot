-- Scheduler delivery safety: preserve user rows and never automatically reclaim
-- an in-flight delivery whose Telegram outcome or acknowledgement is uncertain.
-- This migration intentionally leaves saeed_ai_schema_version unchanged: the
-- application version/expected schema marker is owned by the release branch.

ALTER TABLE public.saeed_ai_reminders
  ADD COLUMN IF NOT EXISTS delivery_started_at TIMESTAMPTZ;
ALTER TABLE public.saeed_ai_briefing_preferences
  ADD COLUMN IF NOT EXISTS delivery_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS weekly_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS weekly_delivery_started_at TIMESTAMPTZ;
ALTER TABLE public.saeed_ai_watchers
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivery_started_at TIMESTAMPTZ;

COMMENT ON COLUMN public.saeed_ai_reminders.delivery_started_at IS
  'Set at claim; cleared only by a known pre-delivery failure or a committed delivery acknowledgement.';
COMMENT ON COLUMN public.saeed_ai_briefing_preferences.delivery_started_at IS
  'Set at briefing claim; non-null rows require reconciliation and are not automatically resent.';
COMMENT ON COLUMN public.saeed_ai_briefing_preferences.weekly_delivery_started_at IS
  'Set immediately before weekly Telegram delivery; non-null rows are not automatically resent.';
COMMENT ON COLUMN public.saeed_ai_watchers.delivery_started_at IS
  'Set after source generation and before Telegram delivery; non-null rows are not automatically resent.';

-- Only idle due reminders are candidates. A processing row with a delivery
-- marker may have reached Telegram, so lease expiry alone must never reclaim it.
-- Explicitly disabled users are excluded; legacy users without an access row remain eligible.
CREATE OR REPLACE FUNCTION public.saeed_ai_claim_due_reminders(p_limit INTEGER DEFAULT 50)
RETURNS TABLE (id BIGINT, telegram_chat_id BIGINT, note TEXT, attempt_count INTEGER)
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  WITH due AS (
    SELECT r.id
    FROM public.saeed_ai_reminders r
    LEFT JOIN public.telegram_bot_user_access a ON a.telegram_user_id = r.telegram_user_id
    WHERE NOT r.sent
      AND NOT r.canceled
      AND coalesce(a.enabled, true)
      AND r.status IN ('pending', 'processing')
      AND r.delivery_started_at IS NULL
      AND r.remind_at <= now()
      AND (r.lease_until IS NULL OR r.lease_until < now())
      AND r.attempt_count < 5
    ORDER BY r.remind_at, r.id
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
    FOR UPDATE OF r SKIP LOCKED
  ), claimed AS (
    UPDATE public.saeed_ai_reminders r
    SET status = 'processing',
        lease_until = now() + interval '5 minutes',
        delivery_started_at = now(),
        attempt_count = r.attempt_count + 1,
        last_error = NULL
    FROM due
    WHERE r.id = due.id
    RETURNING r.id, r.telegram_chat_id, r.note, r.attempt_count
  )
  SELECT claimed.id, claimed.telegram_chat_id, claimed.note, claimed.attempt_count FROM claimed;
$$;
REVOKE ALL ON FUNCTION public.saeed_ai_claim_due_reminders(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_claim_due_reminders(INTEGER) TO service_role;

-- Briefings use the same acknowledgement barrier. Known generation/send errors
-- clear the marker in dispatch.ts; post-send acknowledgement errors do not.
CREATE OR REPLACE FUNCTION public.saeed_ai_claim_briefings(p_limit INTEGER DEFAULT 30)
RETURNS TABLE (telegram_user_id BIGINT, telegram_chat_id BIGINT, local_day DATE)
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  WITH due AS (
    SELECT p.telegram_user_id, (now() AT TIME ZONE public.saeed_ai_safe_tz(p.timezone))::date AS day
    FROM public.saeed_ai_briefing_preferences p
    LEFT JOIN public.telegram_bot_user_access a ON a.telegram_user_id = p.telegram_user_id
    WHERE p.enabled
      AND coalesce(a.enabled, true)
      AND p.delivery_started_at IS NULL
      AND public.saeed_ai_safe_tz(p.timezone) = p.timezone
      AND extract(hour from now() AT TIME ZONE public.saeed_ai_safe_tz(p.timezone)) >= p.send_hour
      AND extract(hour from now() AT TIME ZONE public.saeed_ai_safe_tz(p.timezone)) < p.send_hour + 1
      AND (p.last_sent_day IS NULL OR p.last_sent_day < (now() AT TIME ZONE public.saeed_ai_safe_tz(p.timezone))::date)
      AND (p.lease_until IS NULL OR p.lease_until < now())
    ORDER BY p.telegram_user_id
    LIMIT LEAST(GREATEST(p_limit, 1), 50)
    FOR UPDATE OF p SKIP LOCKED
  ), claimed AS (
    UPDATE public.saeed_ai_briefing_preferences p
    SET lease_until = now() + interval '5 minutes', delivery_started_at = now()
    FROM due
    WHERE p.telegram_user_id = due.telegram_user_id
    RETURNING p.telegram_user_id, p.telegram_chat_id, due.day
  )
  SELECT claimed.telegram_user_id, claimed.telegram_chat_id, claimed.day FROM claimed;
$$;
REVOKE ALL ON FUNCTION public.saeed_ai_claim_briefings(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_claim_briefings(INTEGER) TO service_role;
