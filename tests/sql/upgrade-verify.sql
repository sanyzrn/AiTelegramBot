-- Incremental upgrade verification: runs only the new migration on top of the
-- 20261211150000 snapshot, then asserts every object exists, existing rows are
-- untouched and the inbox confirmation/undo RPCs are atomic and owner-scoped.
\set ON_ERROR_STOP on
BEGIN;

CREATE OR REPLACE FUNCTION public.test_fail_inbox_item() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'TEST_FAIL_INBOX'; END $$;
CREATE TRIGGER test_fail_inbox_item_trg
  BEFORE INSERT ON public.saeed_ai_tasks
  FOR EACH ROW WHEN (NEW.telegram_user_id = 902 AND NEW.task = 'FAIL')
  EXECUTE FUNCTION public.test_fail_inbox_item();
CREATE OR REPLACE FUNCTION public.test_fail_memory_item() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'TEST_FAIL_MEMORY'; END $$;
CREATE TRIGGER test_fail_memory_item_trg
  BEFORE INSERT ON public.saeed_ai_memories
  FOR EACH ROW WHEN (NEW.telegram_user_id = 903 AND NEW.fact = 'اهل FAIL است')
  EXECUTE FUNCTION public.test_fail_memory_item();

DO $$
DECLARE
  r record;
  draft_id bigint;
  res jsonb;
  v_text text;
BEGIN
  ASSERT public.saeed_ai_schema_version() = '20261221000000', 'schema marker advanced';
  ASSERT to_regclass('public.saeed_ai_notes') IS NOT NULL, 'notes table exists';
  ASSERT to_regclass('public.saeed_ai_inbox_pending') IS NOT NULL, 'inbox table exists';
  ASSERT to_regclass('public.saeed_ai_memory_uses') IS NOT NULL, 'memory uses table exists';
  ASSERT to_regprocedure('public.saeed_ai_inbox_confirm(bigint,bigint,bigint,jsonb,timestamptz)') IS NOT NULL, 'confirm RPC exists';
  ASSERT to_regprocedure('public.saeed_ai_inbox_undo(bigint,bigint)') IS NOT NULL, 'undo RPC exists';
  ASSERT to_regprocedure('public.saeed_ai_memory_correct(bigint,jsonb,integer)') IS NOT NULL, 'memory correction RPC exists';
  ASSERT to_regprocedure('public.saeed_ai_inline_claim(bigint,bigint,text,text)') IS NOT NULL, 'inline claim RPC exists';
  ASSERT to_regprocedure('public.saeed_ai_inline_finish(bigint,bigint,text,text,text,integer,integer,text)') IS NOT NULL, 'inline finish RPC exists';
  ASSERT NOT has_function_privilege('anon', 'public.saeed_ai_inbox_confirm(bigint,bigint,bigint,jsonb,timestamptz)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.saeed_ai_inbox_undo(bigint,bigint)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.saeed_ai_memory_correct(bigint,jsonb,integer)', 'EXECUTE');

  -- Existing rows keep their values; new columns default safely.
  SELECT tone, answer_length, language, keyboard_page, auto_memory_enabled, pending_ref
    INTO r FROM public.telegram_bot_preferences WHERE telegram_user_id = 900;
  ASSERT r.tone = 'formal' AND r.answer_length = 'detailed' AND r.language = 'en'
     AND r.keyboard_page = 'settings' AND r.auto_memory_enabled = false AND r.pending_ref IS NULL,
     'existing preferences preserved';
  SELECT source_kind, source_ref, updated_at INTO r
    FROM public.saeed_ai_memories WHERE telegram_user_id = 900 AND fact = 'fact before upgrade';
  ASSERT r.source_kind IS NULL AND r.source_ref IS NULL AND r.updated_at IS NULL, 'existing memory source stays unknown';
  SELECT day_snooze_at INTO v_text FROM public.saeed_ai_reminders WHERE telegram_user_id = 900;
  ASSERT v_text IS NULL, 'existing reminder snooze stays empty';

  -- Memory correction is one transaction: one value per slot and rollback on failure.
  INSERT INTO public.saeed_ai_memories (telegram_user_id, fact, source_kind, source_ref)
  VALUES (903, 'اهل تبریز است', 'auto', 'chat'), (903, 'فوتبال را دوست دارد', 'auto', 'chat');
  res := public.saeed_ai_memory_correct(903, '["اهل تهرون است"]'::jsonb, 30);
  ASSERT res = '["اهل تهرون است"]'::jsonb, 'memory correction saved';
  ASSERT (SELECT count(*) FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact LIKE 'اهل %') = 1, 'one origin value';
  ASSERT EXISTS (SELECT 1 FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact = 'اهل تهرون است'), 'new origin kept';
  ASSERT EXISTS (SELECT 1 FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact = 'فوتبال را دوست دارد'), 'unrelated fact kept';
  PERFORM public.saeed_ai_memory_correct(903, '["اهل شیراز است"]'::jsonb, 30);
  PERFORM public.saeed_ai_memory_correct(903, '["اهل مشهد است"]'::jsonb, 30);
  ASSERT (SELECT count(*) FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact LIKE 'اهل %') = 1, 'two corrections leave one value';
  ASSERT EXISTS (SELECT 1 FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact = 'اهل مشهد است'), 'latest correction wins';
  BEGIN
    PERFORM public.saeed_ai_memory_correct(903, '["اهل FAIL است"]'::jsonb, 30);
    RAISE EXCEPTION 'expected memory failure';
  EXCEPTION WHEN others THEN
    IF SQLERRM = 'expected memory failure' THEN RAISE; END IF;
  END;
  ASSERT EXISTS (SELECT 1 FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact = 'اهل مشهد است'), 'failed transaction keeps the previous value';
  ASSERT NOT EXISTS (SELECT 1 FROM public.saeed_ai_memories WHERE telegram_user_id = 903 AND fact = 'اهل FAIL است'), 'failed transaction saves nothing';

  -- New pending tool states are accepted.
  UPDATE public.telegram_bot_preferences SET pending_tool = 'memory_edit', pending_ref = 1 WHERE telegram_user_id = 900;
  UPDATE public.telegram_bot_preferences SET pending_tool = 'inbox_edit', pending_ref = 2 WHERE telegram_user_id = 900;
  UPDATE public.telegram_bot_preferences SET pending_tool = 'chat', pending_ref = NULL WHERE telegram_user_id = 900;

  -- Confirmation saves items, skips a past reminder, and a repeated tap adds nothing.
  INSERT INTO public.saeed_ai_inbox_pending
    (telegram_user_id, telegram_chat_id, source_kind, source_message_id, items, expires_at)
  VALUES (
    900, 900, 'forward', 1234,
    '[{"kind":"note","text":"یادداشت","selected":true},{"kind":"reminder","text":"گذشته","selected":true,"remind_at":"2020-01-01T00:00:00Z"},{"kind":"task","text":"کار اول","selected":true}]'::jsonb,
    now() + interval '1 day'
  ) RETURNING id INTO draft_id;
  res := public.saeed_ai_inbox_confirm(
    draft_id, 900, 900, (SELECT items FROM public.saeed_ai_inbox_pending WHERE id = draft_id), now()
  );
  ASSERT res->>'status' = 'done', 'confirm done';
  ASSERT jsonb_array_length(res->'skipped') = 1, 'stale reminder skipped';
  ASSERT (SELECT count(*) FROM public.saeed_ai_tasks WHERE telegram_user_id = 900) = 2, 'old task kept, new task added once';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes
           WHERE telegram_user_id = 900
             AND source_ref = 'inbox:' || draft_id::text || ':0'
             AND message_ref = 'tg:900:1234') = 1,
    'note has its own item reference and keeps the Telegram message reference';
  res := public.saeed_ai_inbox_confirm(draft_id, 900, 900, '[]'::jsonb, now());
  ASSERT res->>'status' = 'done', 'repeat tap reports done';
  ASSERT (SELECT count(*) FROM public.saeed_ai_tasks WHERE telegram_user_id = 900) = 2, 'repeat tap never duplicates';

  -- Ownership: another user can neither confirm nor undo.
  res := public.saeed_ai_inbox_confirm(draft_id, 901, 900, '[]'::jsonb, now());
  ASSERT res->>'status' = 'missing', 'other user cannot confirm';
  res := public.saeed_ai_inbox_undo(draft_id, 901);
  ASSERT res->>'status' = 'missing', 'other user cannot undo';

  -- Undo removes only rows created by this draft, and a second undo is a no-op.
  res := public.saeed_ai_inbox_undo(draft_id, 900);
  ASSERT res->>'status' = 'undone' AND (res->>'deleted')::int = 2, 'undo removes exactly draft rows';
  ASSERT (SELECT count(*) FROM public.saeed_ai_tasks WHERE telegram_user_id = 900 AND task = 'old task') = 1, 'old task survives undo';
  ASSERT (SELECT count(*) FROM public.saeed_ai_reminders WHERE telegram_user_id = 900) = 1, 'old reminder survives undo';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 900) = 0, 'draft note removed';
  res := public.saeed_ai_inbox_undo(draft_id, 900);
  ASSERT res->>'status' = 'undone' AND (res->>'deleted')::int = 0, 'double undo is harmless';

  -- All-or-nothing: the first insert succeeds, the second raises; both roll back
  -- and the draft stays pending (never stuck in processing).
  INSERT INTO public.saeed_ai_inbox_pending
    (telegram_user_id, telegram_chat_id, source_kind, items, expires_at)
  VALUES (
    902, 902, 'text',
    '[{"kind":"task","text":"اول","selected":true},{"kind":"task","text":"FAIL","selected":true}]'::jsonb,
    now() + interval '1 day'
  ) RETURNING id INTO draft_id;
  BEGIN
    PERFORM public.saeed_ai_inbox_confirm(
      draft_id, 902, 902, (SELECT items FROM public.saeed_ai_inbox_pending WHERE id = draft_id), now()
    );
    RAISE EXCEPTION 'expected confirmation failure';
  EXCEPTION WHEN others THEN
    IF SQLERRM = 'expected confirmation failure' THEN RAISE; END IF;
  END;
  ASSERT (SELECT count(*) FROM public.saeed_ai_tasks WHERE telegram_user_id = 902) = 0, 'failed confirmation leaves no partial rows';
  SELECT status INTO v_text FROM public.saeed_ai_inbox_pending WHERE id = draft_id;
  ASSERT v_text = 'pending', 'failed confirmation leaves draft pending, not processing';

  -- Legacy drafts stuck in processing become retryable after two minutes.
  UPDATE public.saeed_ai_inbox_pending
    SET status = 'processing', updated_at = now() - interval '5 minutes'
   WHERE id = draft_id;
  UPDATE public.saeed_ai_inbox_pending
    SET items = '[{"kind":"task","text":"بازیابی","selected":true}]'::jsonb
   WHERE id = draft_id;
  res := public.saeed_ai_inbox_confirm(
    draft_id, 902, 902, (SELECT items FROM public.saeed_ai_inbox_pending WHERE id = draft_id), now()
  );
  ASSERT res->>'status' = 'done', 'stale processing draft can be confirmed';
  ASSERT (SELECT count(*) FROM public.saeed_ai_tasks WHERE telegram_user_id = 902 AND task = 'بازیابی') = 1, 'recovered draft saved once';
  res := public.saeed_ai_inbox_undo(draft_id, 902);
  ASSERT res->>'status' = 'undone' AND (res->>'deleted')::int = 1, 'recovered draft undo works';
END $$;

DROP TRIGGER test_fail_inbox_item_trg ON public.saeed_ai_tasks;
DROP FUNCTION public.test_fail_inbox_item();
DROP TRIGGER test_fail_memory_item_trg ON public.saeed_ai_memories;
DROP FUNCTION public.test_fail_memory_item();
ROLLBACK;
\echo UPGRADE_OK
