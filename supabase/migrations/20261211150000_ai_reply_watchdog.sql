-- Keep a small receipt for AI work that might outlive its webhook request.
-- No prompts, replies, API keys or media are stored here.
CREATE TABLE IF NOT EXISTS public.saeed_ai_pending_reply (
  telegram_update_id bigint PRIMARY KEY,
  telegram_user_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.saeed_ai_pending_reply ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saeed_ai_pending_reply FROM PUBLIC, anon, authenticated;
GRANT INSERT, SELECT, DELETE ON TABLE public.saeed_ai_pending_reply TO service_role;
CREATE INDEX IF NOT EXISTS saeed_ai_pending_reply_created_idx
  ON public.saeed_ai_pending_reply (created_at, telegram_update_id);

-- Allow enough time for a hosted Edge worker to finish. Take receipts at most
-- once across overlapping cron ticks. Never replay the AI/tool request.
CREATE OR REPLACE FUNCTION public.saeed_ai_take_stale_replies()
RETURNS TABLE (telegram_user_id bigint, notify boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  WITH due AS (
    SELECT r.telegram_update_id
    FROM public.saeed_ai_pending_reply r
    WHERE r.created_at <= now() - interval '10 minutes'
    ORDER BY r.created_at, r.telegram_update_id
    LIMIT 10
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.saeed_ai_pending_reply r
  USING due
  WHERE r.telegram_update_id = due.telegram_update_id
  RETURNING r.telegram_user_id, r.created_at > now() - interval '1 hour';
$$;
REVOKE ALL ON FUNCTION public.saeed_ai_take_stale_replies() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_take_stale_replies() TO service_role;

CREATE OR REPLACE FUNCTION public.saeed_ai_schema_version()
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT '20261211150000'::text $$;
REVOKE ALL ON FUNCTION public.saeed_ai_schema_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_schema_version() TO service_role;
