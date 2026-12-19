-- Nexa local upgrade: Telegram inbox drafts, visible memory provenance,
-- day-card editing state, retained notes search and live-source metadata.
-- Additive and idempotent; existing rows stay untouched. The schema marker is
-- intentionally left to the release branch (see 20261211120000).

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

-- Existing memories keep working; provenance stays NULL until known (never invented).
ALTER TABLE public.saeed_ai_reminders
  ADD COLUMN IF NOT EXISTS day_snooze_at TIMESTAMPTZ;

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
  source_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saeed_ai_notes_user_idx
  ON public.saeed_ai_notes (telegram_user_id, id DESC);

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

ALTER TABLE public.saeed_ai_memory_uses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saeed_ai_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saeed_ai_inbox_pending ENABLE ROW LEVEL SECURITY;
