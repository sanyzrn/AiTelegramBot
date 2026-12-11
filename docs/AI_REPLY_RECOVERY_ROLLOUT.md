# AI reply recovery rollout (10.7.1)

This change fixes the deployment version mismatch and reports interrupted AI
work to the user without replaying model calls, charges, or side effects. The
existing authenticated reminder cron consumes abandoned receipts after ten
minutes. It discards receipts older than an hour without notifying. Receipts
contain only the update ID, Telegram user ID and creation time. Notifications
are best effort and claimed once; a failed Telegram delivery is logged rather
than blindly repeated. The explicit resend advice asks the user to check for
side effects first.

Before touching production:

1. Apply and test the migration chain on a staging database. Confirm
   `public.saeed_ai_schema_version()` returns `20261211150000`.
2. Against a test bot, verify ordinary responses and an asynchronously rejected
   gateway/processor handoff. Interrupt a tracked AI operation in staging after
   the receipt is written. After ten minutes, run the authenticated scheduler
   and verify one notice, no automatic replay, and no second notice on another
   tick. Also verify a completed request sends no stale notice.
3. Arrange a short maintenance window for the production scheduler. Pause its
   reminder cron and let any active tick finish before applying both pending
   migrations, in order. In particular, the scheduler-safety migration changes
   the claim RPCs: the previous dispatcher does not clear the new claim marker.
4. Apply the migrations via the project's usual migration process and verify the
   reported schema. Merge or run the main-branch deployment only after that.
   The deploy preflight now refuses to proceed if it cannot verify the schema.
5. Confirm each deployed function reports 10.7.1, then resume the reminder cron.
   Check normal bot replies, reminder delivery, and the Mini App in Telegram.
