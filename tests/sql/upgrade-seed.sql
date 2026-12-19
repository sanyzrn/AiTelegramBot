-- Previous-production snapshot: only migrations up to 20261211150000 are applied.
-- Seeds user data that must survive the incremental upgrade unchanged.
\set ON_ERROR_STOP on
INSERT INTO public.telegram_bot_preferences
  (telegram_user_id, tone, answer_length, language, pending_tool, keyboard_page)
VALUES (900, 'formal', 'detailed', 'en', 'chat', 'settings');
INSERT INTO public.saeed_ai_memories (telegram_user_id, fact)
VALUES (900, 'fact before upgrade');
INSERT INTO public.saeed_ai_reminders (telegram_user_id, telegram_chat_id, note, remind_at, repeat_rule)
VALUES (900, 900, 'old reminder', now() + interval '1 day', 'none');
INSERT INTO public.saeed_ai_tasks (telegram_user_id, task, done, priority)
VALUES (900, 'old task', false, 2);

DO $$ BEGIN
  ASSERT to_regclass('public.saeed_ai_notes') IS NULL, 'upgrade starts before notes table';
  ASSERT to_regclass('public.saeed_ai_inbox_pending') IS NULL, 'upgrade starts before inbox table';
  ASSERT to_regclass('public.saeed_ai_memory_uses') IS NULL, 'upgrade starts before memory uses table';
  ASSERT NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'telegram_bot_preferences' AND column_name = 'auto_memory_enabled'
  ), 'upgrade starts before auto_memory_enabled column';
  ASSERT NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'saeed_ai_reminders' AND column_name = 'day_snooze_at'
  ), 'upgrade starts before day_snooze_at column';
  ASSERT public.saeed_ai_schema_version() = '20261211150000', 'previous schema marker';
END $$;
