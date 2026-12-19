-- Nexa local upgrade: Telegram inbox drafts, visible memory provenance,
-- day-card editing state, retained notes search and live-source metadata.
-- Additive and idempotent; existing rows stay untouched. It applies cleanly
-- on top of 20261211150000 (upgrade) and on an empty database (fresh install),
-- and advances saeed_ai_schema_version() so the deploy gate waits for it.

-- Preferences: opt-in automatic memory (default off) and a single pending ref
-- for edit flows (memory edit / inbox item edit).
ALTER TABLE public.telegram_bot_preferences
  ADD COLUMN IF NOT EXISTS auto_memory_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pending_ref BIGINT;

ALTER TABLE public.telegram_bot_preferences DROP CONSTRAINT IF EXISTS telegram_bot_preferences_pending_tool_check;
ALTER TABLE public.telegram_bot_preferences
  ADD CONSTRAINT telegram_bot_preferences_pending_tool_check
  CHECK (pending_tool IN (
    'chat','web','repo','documents','image','ocr','transcribe','summarize','translate',
    'rewrite','ideas','remind','calc','email','tasks','receipt','horoscope','trivia',
    'story','joke','roast','expenses','inbox_edit','memory_edit'
  ));

-- Existing reminders keep working; snooze bookkeeping starts NULL.
ALTER TABLE public.saeed_ai_reminders
  ADD COLUMN IF NOT EXISTS day_snooze_at TIMESTAMPTZ;

-- Existing memories keep working; provenance stays NULL until known (never invented).
ALTER TABLE public.saeed_ai_memories
  ADD COLUMN IF NOT EXISTS source_kind TEXT,
  ADD COLUMN IF NOT EXISTS source_ref TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
DO $$ BEGIN
  ALTER TABLE public.saeed_ai_memories ADD CONSTRAINT saeed_ai_memories_source_kind_check
    CHECK (source_kind IS NULL OR source_kind IN ('explicit','auto'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Which saved memories actually fed the latest reply for a chat (for «چرا اینو گفتی؟»).
CREATE TABLE IF NOT EXISTS public.saeed_ai_memory_uses (
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  telegram_chat_id BIGINT NOT NULL,
  memory_ids BIGINT[] NOT NULL DEFAULT '{}'::bigint[],
  question TEXT CHECK (question IS NULL OR char_length(question) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (telegram_user_id, telegram_chat_id)
);

-- Retained notes created by the user (inbox confirmation or explicit note).
CREATE TABLE IF NOT EXISTS public.saeed_ai_notes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  source_kind TEXT,
  -- Unique per inbox item (inbox:<draft>:<index>) or other source key.
  source_ref TEXT,
  -- Real reference to the user's Telegram message/file (tg:<chat>:<message>).
  -- Kept separate from source_ref so several notes from one message stay independent.
  message_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.saeed_ai_notes ADD COLUMN IF NOT EXISTS message_ref TEXT;
CREATE INDEX IF NOT EXISTS saeed_ai_notes_user_idx
  ON public.saeed_ai_notes (telegram_user_id, id DESC);
CREATE INDEX IF NOT EXISTS saeed_ai_notes_user_ref_idx
  ON public.saeed_ai_notes (telegram_user_id, source_ref);

-- Inbox suggestions awaiting the user's confirmation. Nothing is saved elsewhere
-- until the user confirms; items hold the editable previews and saved row refs.
CREATE TABLE IF NOT EXISTS public.saeed_ai_inbox_pending (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  telegram_chat_id BIGINT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('voice','photo','forward','text')),
  source_message_id BIGINT,
  preview_message_id BIGINT,
  source_text TEXT NOT NULL DEFAULT '',
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  editing_index SMALLINT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','undone','canceled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS saeed_ai_inbox_pending_user_idx
  ON public.saeed_ai_inbox_pending (telegram_user_id, telegram_chat_id, id DESC);

-- All-or-nothing confirmation of one inbox draft. The row lock, the inserts and
-- the status change commit together; an error or disconnect rolls everything
-- back, so a retry never duplicates rows and no draft is left in "processing".
-- Older drafts stuck in "processing" can be retried after two minutes.
CREATE OR REPLACE FUNCTION public.saeed_ai_inbox_confirm(
  p_id bigint,
  p_user_id bigint,
  p_chat_id bigint,
  p_items jsonb,
  p_now timestamptz DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_row public.saeed_ai_inbox_pending%ROWTYPE;
  v_items jsonb := COALESCE(p_items, '[]'::jsonb);
  v_out jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
  v_item jsonb;
  v_idx integer;
  v_kind text;
  v_text text;
  v_saved jsonb;
  v_id bigint;
  v_amount numeric;
  v_at timestamptz;
  v_item_ref text;
  v_message_ref text;
  v_created boolean;
BEGIN
  SELECT * INTO v_row FROM public.saeed_ai_inbox_pending
   WHERE id = p_id AND telegram_user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR v_row.telegram_chat_id <> p_chat_id THEN
    RETURN jsonb_build_object('status', 'missing');
  END IF;
  IF v_row.expires_at <= p_now THEN
    RETURN jsonb_build_object('status', 'expired', 'items', v_row.items);
  END IF;
  IF v_row.status = 'done' THEN
    RETURN jsonb_build_object('status', 'done', 'items', v_row.items, 'skipped', '[]'::jsonb);
  END IF;
  IF v_row.status IN ('undone', 'canceled') THEN
    RETURN jsonb_build_object('status', v_row.status, 'items', v_row.items);
  END IF;
  IF v_row.status = 'processing' AND v_row.updated_at > p_now - interval '2 minutes' THEN
    RETURN jsonb_build_object('status', 'processing', 'items', v_row.items);
  END IF;
  IF v_row.status NOT IN ('pending', 'processing') THEN
    RETURN jsonb_build_object('status', v_row.status, 'items', v_row.items);
  END IF;

  IF jsonb_array_length(v_items) > 0 THEN
    FOR v_idx IN 0 .. jsonb_array_length(v_items) - 1 LOOP
      v_item := v_items -> v_idx;
      IF jsonb_typeof(v_item) <> 'object' THEN
        CONTINUE;
      END IF;
      IF v_item ? 'saved' THEN
        v_out := v_out || jsonb_build_array(v_item);
        CONTINUE;
      END IF;
      IF COALESCE((v_item ->> 'selected')::boolean, false) IS NOT TRUE
         OR COALESCE(v_item ->> 'ambiguous', '') <> '' THEN
        v_out := v_out || jsonb_build_array(v_item);
        CONTINUE;
      END IF;
      v_kind := COALESCE(v_item ->> 'kind', '');
      v_text := btrim(COALESCE(v_item ->> 'text', ''));
      v_saved := NULL;
      v_id := NULL;
      v_created := NULL;

      IF v_kind = 'note' THEN
        v_text := left(v_text, 2000);
        IF v_text = '' THEN
          v_skipped := v_skipped || jsonb_build_array(v_item ->> 'text');
          v_out := v_out || jsonb_build_array(v_item);
          CONTINUE;
        END IF;
        -- Every inbox item has its own key; the message reference is shared
        -- metadata only, so several notes from one message are independent.
        v_item_ref := 'inbox:' || p_id::text || ':' || v_idx::text;
        v_message_ref := CASE
          WHEN v_row.source_message_id IS NOT NULL
            THEN 'tg:' || v_row.telegram_chat_id::text || ':' || v_row.source_message_id::text
          ELSE NULL
        END;
        SELECT id INTO v_id FROM public.saeed_ai_notes
         WHERE telegram_user_id = p_user_id AND source_ref = v_item_ref
         ORDER BY id LIMIT 1;
        IF v_id IS NULL THEN
          INSERT INTO public.saeed_ai_notes (telegram_user_id, body, source_kind, source_ref, message_ref)
          VALUES (p_user_id, v_text, v_row.source_kind, v_item_ref, v_message_ref)
          RETURNING id INTO v_id;
          v_created := true;
        ELSE
          -- Found an existing row: reuse it for this reply but never own it.
          v_created := false;
        END IF;
        v_saved := jsonb_build_object('table', 'saeed_ai_notes', 'id', v_id, 'created', v_created);
      ELSIF v_kind = 'task' THEN
        v_text := left(v_text, 200);
        IF v_text = '' THEN
          v_skipped := v_skipped || jsonb_build_array(v_item ->> 'text');
          v_out := v_out || jsonb_build_array(v_item);
          CONTINUE;
        END IF;
        INSERT INTO public.saeed_ai_tasks (telegram_user_id, task, done, priority)
        VALUES (p_user_id, v_text, false, 2)
        RETURNING id INTO v_id;
        v_created := true;
        v_saved := jsonb_build_object('table', 'saeed_ai_tasks', 'id', v_id, 'created', v_created);
      ELSIF v_kind = 'reminder' THEN
        v_at := NULL;
        BEGIN
          v_at := (v_item ->> 'remind_at')::timestamptz;
        EXCEPTION WHEN others THEN
          v_at := NULL;
        END;
        IF v_at IS NULL OR v_at <= p_now THEN
          v_skipped := v_skipped || jsonb_build_array(v_text || ' (زمانش گذشته یا نامعتبره)');
          v_out := v_out || jsonb_build_array(v_item);
          CONTINUE;
        END IF;
        INSERT INTO public.saeed_ai_reminders (telegram_user_id, telegram_chat_id, note, remind_at, repeat_rule)
        VALUES (p_user_id, p_chat_id, left(v_text, 300), v_at, 'none')
        RETURNING id INTO v_id;
        v_created := true;
        v_saved := jsonb_build_object('table', 'saeed_ai_reminders', 'id', v_id, 'created', v_created);
      ELSIF v_kind = 'expense' THEN
        v_amount := NULL;
        IF COALESCE(v_item ->> 'amount_toman', '') ~ '^[0-9]{1,15}$' THEN
          v_amount := (v_item ->> 'amount_toman')::numeric;
        END IF;
        IF v_amount IS NULL OR v_amount <= 0 OR v_amount >= 1000000000000 THEN
          v_skipped := v_skipped || jsonb_build_array(v_item ->> 'text');
          v_out := v_out || jsonb_build_array(v_item);
          CONTINUE;
        END IF;
        INSERT INTO public.saeed_ai_expenses (telegram_user_id, telegram_chat_id, description, amount_toman)
        VALUES (p_user_id, p_chat_id, left(v_text, 200), v_amount::bigint)
        RETURNING id INTO v_id;
        v_created := true;
        v_saved := jsonb_build_object('table', 'saeed_ai_expenses', 'id', v_id, 'created', v_created);
      END IF;

      IF v_saved IS NOT NULL THEN
        v_out := v_out || jsonb_build_array(v_item || jsonb_build_object('saved', v_saved));
      ELSE
        v_out := v_out || jsonb_build_array(v_item);
      END IF;
    END LOOP;
  END IF;

  UPDATE public.saeed_ai_inbox_pending
     SET items = v_out, status = 'done', editing_index = NULL, updated_at = p_now
   WHERE id = p_id AND telegram_user_id = p_user_id;
  RETURN jsonb_build_object('status', 'done', 'items', v_out, 'skipped', v_skipped);
END $$;
REVOKE ALL ON FUNCTION public.saeed_ai_inbox_confirm(bigint, bigint, bigint, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_inbox_confirm(bigint, bigint, bigint, jsonb, timestamptz) TO service_role;

-- Undo deletes only the rows this draft created (not rows that already existed
-- and were only reused) and marks it undone in one transaction. A second tap is
-- a no-op; another user or draft is never touched.
CREATE OR REPLACE FUNCTION public.saeed_ai_inbox_undo(
  p_id bigint,
  p_user_id bigint
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_row public.saeed_ai_inbox_pending%ROWTYPE;
  v_item jsonb;
  v_table text;
  v_id bigint;
  v_deleted integer := 0;
BEGIN
  SELECT * INTO v_row FROM public.saeed_ai_inbox_pending
   WHERE id = p_id AND telegram_user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'missing');
  END IF;
  IF v_row.status = 'undone' THEN
    RETURN jsonb_build_object('status', 'undone', 'items', v_row.items, 'deleted', 0);
  END IF;
  IF v_row.status <> 'done' THEN
    RETURN jsonb_build_object('status', v_row.status, 'items', v_row.items);
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(v_row.items, '[]'::jsonb)) LOOP
    IF jsonb_typeof(v_item) <> 'object' OR NOT (v_item ? 'saved') THEN
      CONTINUE;
    END IF;
    -- Rows that already existed and were only reused are not owned by this draft.
    IF COALESCE(v_item -> 'saved' ->> 'created', 'true') = 'false' THEN
      CONTINUE;
    END IF;
    v_table := v_item -> 'saved' ->> 'table';
    v_id := NULL;
    BEGIN
      v_id := (v_item -> 'saved' ->> 'id')::bigint;
    EXCEPTION WHEN others THEN
      v_id := NULL;
    END;
    IF v_id IS NULL OR v_id <= 0 THEN
      CONTINUE;
    END IF;
    IF v_table = 'saeed_ai_notes' THEN
      DELETE FROM public.saeed_ai_notes WHERE id = v_id AND telegram_user_id = p_user_id;
    ELSIF v_table = 'saeed_ai_tasks' THEN
      DELETE FROM public.saeed_ai_tasks WHERE id = v_id AND telegram_user_id = p_user_id;
    ELSIF v_table = 'saeed_ai_reminders' THEN
      DELETE FROM public.saeed_ai_reminders WHERE id = v_id AND telegram_user_id = p_user_id;
    ELSIF v_table = 'saeed_ai_expenses' THEN
      DELETE FROM public.saeed_ai_expenses WHERE id = v_id AND telegram_user_id = p_user_id;
    ELSE
      CONTINUE;
    END IF;
    IF FOUND THEN
      v_deleted := v_deleted + 1;
    END IF;
  END LOOP;

  UPDATE public.saeed_ai_inbox_pending
     SET status = 'undone', updated_at = now()
   WHERE id = p_id AND telegram_user_id = p_user_id;
  RETURN jsonb_build_object('status', 'undone', 'items', v_row.items, 'deleted', v_deleted);
END $$;
REVOKE ALL ON FUNCTION public.saeed_ai_inbox_undo(bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_inbox_undo(bigint, bigint) TO service_role;

ALTER TABLE public.saeed_ai_memory_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saeed_ai_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saeed_ai_inbox_pending ENABLE ROW LEVEL SECURITY;

-- Schema marker checked by the deploy workflow. Set last, after every object
-- this upgrade needs exists.
CREATE OR REPLACE FUNCTION public.saeed_ai_schema_version()
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$ SELECT '20261211160000'::text $$;
REVOKE ALL ON FUNCTION public.saeed_ai_schema_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saeed_ai_schema_version() TO service_role;
