-- Behavioral checks for note ownership in inbox confirmation and undo.
-- Runs inside a transaction and rolls back all test data.
BEGIN;

DO $$
DECLARE
  draft_a bigint;
  draft_b bigint;
  res jsonb;
  preexisting_note bigint;
  reused_note bigint;
BEGIN
  -- Case 1: two notes from one Telegram message are saved independently, even
  -- when another note already points at the same message reference.
  INSERT INTO public.saeed_ai_notes (telegram_user_id, body, source_kind, source_ref, message_ref)
  VALUES (950, 'یادداشت قبلی', 'text', 'manual:1', 'tg:950:777')
  RETURNING id INTO preexisting_note;

  INSERT INTO public.saeed_ai_inbox_pending
    (telegram_user_id, telegram_chat_id, source_kind, source_message_id, items, expires_at)
  VALUES (
    950, 950, 'forward', 777,
    '[{"kind":"note","text":"یادداشت اول","selected":true},{"kind":"note","text":"یادداشت دوم","selected":true}]'::jsonb,
    now() + interval '1 day'
  ) RETURNING id INTO draft_a;

  res := public.saeed_ai_inbox_confirm(
    draft_a, 950, 950, (SELECT items FROM public.saeed_ai_inbox_pending WHERE id = draft_a), now()
  );
  ASSERT res->>'status' = 'done', 'case 1: confirm done';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 950) = 3,
    'case 1: two new notes + one pre-existing note';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 950 AND id <> preexisting_note) = 2,
    'case 1: notes from one message are inserted independently';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 950 AND message_ref = 'tg:950:777') = 3,
    'case 1: every note keeps the shared message reference';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes
           WHERE telegram_user_id = 950
             AND source_ref IN ('inbox:' || draft_a::text || ':0', 'inbox:' || draft_a::text || ':1')) = 2,
    'case 1: each note has its own inbox item reference';
  ASSERT (SELECT count(*) FROM public.saeed_ai_inbox_pending p,
                 jsonb_array_elements(p.items) AS it
           WHERE p.id = draft_a AND (it->'saved'->>'created')::boolean IS TRUE) = 2,
    'case 1: both inserted notes are marked created';
  ASSERT (SELECT body FROM public.saeed_ai_notes WHERE id = preexisting_note) = 'یادداشت قبلی',
    'case 1: pre-existing note content is untouched';

  -- Case 2: confirming the same draft again adds nothing.
  res := public.saeed_ai_inbox_confirm(draft_a, 950, 950, '[]'::jsonb, now());
  ASSERT res->>'status' = 'done', 'case 2: repeat confirm reports done';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 950) = 3,
    'case 2: repeat confirm never duplicates notes';

  -- Undo of draft A removes only the two notes it created; the pre-existing
  -- note with the same message reference stays.
  res := public.saeed_ai_inbox_undo(draft_a, 950);
  ASSERT res->>'status' = 'undone' AND (res->>'deleted')::int = 2,
    'case 1/2: undo deletes exactly the two created notes';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 950 AND id = preexisting_note) = 1,
    'case 1/2: pre-existing note with same message reference survives undo';

  -- Case 3: a row that already exists for the same inbox item reference is
  -- reused for the reply, flagged as not created, and kept by undo.
  INSERT INTO public.saeed_ai_inbox_pending
    (telegram_user_id, telegram_chat_id, source_kind, source_message_id, items, expires_at)
  VALUES (
    951, 951, 'text', 888,
    '[{"kind":"note","text":"یادداشت جدید","selected":true}]'::jsonb,
    now() + interval '1 day'
  ) RETURNING id INTO draft_b;

  INSERT INTO public.saeed_ai_notes (telegram_user_id, body, source_kind, source_ref, message_ref)
  VALUES (951, 'یادداشت از قبل موجود', 'text', 'inbox:' || draft_b::text || ':0', NULL)
  RETURNING id INTO reused_note;

  res := public.saeed_ai_inbox_confirm(
    draft_b, 951, 951, (SELECT items FROM public.saeed_ai_inbox_pending WHERE id = draft_b), now()
  );
  ASSERT res->>'status' = 'done', 'case 3: confirm done';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 951) = 1,
    'case 3: existing note is reused, not duplicated';
  ASSERT (SELECT (items->0->'saved'->>'id')::bigint FROM public.saeed_ai_inbox_pending WHERE id = draft_b) = reused_note,
    'case 3: saved id points at the existing row';
  ASSERT (SELECT (items->0->'saved'->>'created')::boolean FROM public.saeed_ai_inbox_pending WHERE id = draft_b) IS FALSE,
    'case 3: reused row is marked not created';
  ASSERT (SELECT body FROM public.saeed_ai_notes WHERE id = reused_note) = 'یادداشت از قبل موجود',
    'case 3: existing note content is untouched';
  ASSERT res IS NOT NULL, 'case 3: confirm row is not stuck in processing';

  res := public.saeed_ai_inbox_undo(draft_b, 951);
  ASSERT res->>'status' = 'undone' AND (res->>'deleted')::int = 0,
    'case 3: undo deletes no pre-existing row';
  ASSERT (SELECT count(*) FROM public.saeed_ai_notes WHERE telegram_user_id = 951 AND id = reused_note) = 1,
    'case 3: pre-existing note survives undo';
END $$;

ROLLBACK;
\echo INBOX_NOTES_OK
