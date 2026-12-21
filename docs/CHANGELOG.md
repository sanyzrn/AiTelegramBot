# Nexa changelog

> Historical release notes previously kept in the root README.  
> The root README now focuses on what Nexa is, how it works, and how to run it.

# Nexa · Telegram bot

## v10.17.0 financial assistant, smart reminders, voice flow and inline mode

- **Smarter automatic memory.** `_shared/auto-memory.ts` now also learns origin, job, age and pet/car names («اهل تبریزم»، «من مهندسم»، «۳۰ سالمه»، «اسم گربه‌م پشمک») beside family names and interests. Saved facts still feed every reply prompt; the opt-in toggle and 30-fact cap are unchanged.
- **Financial assistant.** A pasted or forwarded bank SMS (`_shared/finance-assistant.ts`) is parsed with no AI call: a debit becomes a confirmed expense draft via `proposeReceipt(..., "پیام بانکی")` (rial converts to toman exactly), and a deposit is reported as not-an-expense. `گزارش ماهانه` renders this month's total, a per-day chart, top categories with share, the same-period comparison with last month and the alert «این ماه بیشتر از ماه قبل خرج کردی». The gateway forwards bank texts to the processor; normal expense lines are unchanged.
- **Smart reminders.** «هر پنجشنبه ساعت ۹ …» / «هر روز ۸ صبح …» / «هر شب ساعت ۱۱ …» are parsed deterministically in `_shared/natural-reminder.ts` (timezone-aware first occurrence, no model call). Watchers gain a temperature condition («اگه دما زیر ۱۰ درجه شد خبرم کن») checked at 07:00 with the verified Open-Meteo forecast.
- **Smoother voice flow.** A voice message now also gets a spoken reply (Gemini TTS, best effort, text answer unchanged). «بعدی» / «ادامه بده» continues the previous answer through `_shared/continuing.ts` in both the gateway and the processor.
- **Inline mode.** `_shared/inline-mode.ts` parses `@bot خلاصه <متن>` / `@bot ترجمه <متن>` / `@bot <سؤال>`. The gateway debounces per-keystroke inline queries, checks access and rate limit, answers in the inline dropdown with a plain-text result and registers `inline_query` in the webhook setup. Inline mode must also be enabled for the bot in BotFather (`/setinline`).
- **Docs and flags:** guide page examples (`_shared/guide.ts`), `v10_17_finance`, `v10_17_smart_reminders`, `v10_17_voice_flow` and `inline_mode` health flags. No database migration; `SCHEMA_VERSION` stays `20261211160000`.

## v10.16.0 video-link downloads within Telegram's 50 MB limit

- **Send a video link, get the video.** YouTube (watch, Shorts, youtu.be, Live, Music), TikTok (including vm./vt. short links) and Instagram Reels/Posts/TV links are detected by `_shared/video-link.ts` and handled by `saeed-ai-v7/core/video.ts`. A bare link works; «دانلود کن» / «بفرست» / «برام» and similar words are accepted next to the link. Add «فقط صدا» / «mp3» / «audio» to receive an audio file instead. Questions about a link («این ویدئو رو خلاصه کن …») stay normal chat.
- **Telegram's limits are enforced.** The file is uploaded with `sendVideo` / `sendAudio` multipart (cloud Bot API cap: 50 MB). Anything above 47 MiB is refused with a Persian explanation instead of failing at upload. Captions show title, duration, quality and size. Long videos are downloaded at 480p/360p and re-encoded with H.264/AAC when needed; if they still cannot fit, the bot suggests «فقط صدا». Timeouts fit a free-plan Edge Function background task (~150 s).
- **Separate downloader worker.** Edge Functions cannot run `yt-dlp`/`ffmpeg`, so `services/video-downloader/` adds a dependency-free Node service (Dockerfile with `yt-dlp[default]`, Node as the yt-dlp JS runtime, and ffmpeg) exposing `POST /download` and `GET /health`. Configure `VIDEO_API_URL` (https base URL) and `VIDEO_API_KEY`; without them the bot replies that the feature is not enabled yet. Private/unavailable, busy, timeout, auth and too-large failures each have their own message and never crash the router.
- **Routing.** The gateway forwards supported video-link messages straight to the processor without an AI call; the guide page lists the feature. No database migration; `SCHEMA_VERSION` is unchanged.
- **Health flags:** `video_download` on both entrypoints.

## v10.15.1 reliability fixes and cleanup

- **Admin approve button fixed.** The callback regex in `saeed-ai-ui/index.ts` matched `nexa:approve:<id>` again, so «✅ افزودن این کاربر» actually approves the pending user.
- **Tilde code blocks stream correctly.** `canFinalizeSingle` in `_shared/stream-draft.ts` now treats `~~~` fences like ``` fences, so a streamed answer with a tilde code block is redelivered as formatted code instead of plain text.
- **No duplicate weekly card after ack errors.** `dispatchWeekly` keeps `weekly_delivery_started_at` set when the send succeeded but acknowledging the row threw, so the card stays quarantined instead of being resent after backoff.
- **Broadcast is batched.** `broadcastToUsers` sends in concurrent batches of five, keeping large broadcasts inside the function timeout while still counting every sent/failed recipient.
- **Fun rotation and 21-questions fixes.** `pickIndex` rotates one step at a time (banks of length 7 no longer repeat the first item forever); the 21-questions AI is told which guesses were already wrong, repeats are ignored, the last round cannot spill into another question, and the game ends after two wrong guesses.
- **Reminder timezone parsing.** A reminder time from the model without a UTC offset is now interpreted in the user's own timezone instead of the server's UTC clock.
- **Sturdier AI JSON parsing.** `parseJsonObject` falls back to the first balanced JSON object, so stray braces in surrounding prose no longer discard a valid game/reminder payload.
- **Web search fetcher wiring.** Gemini grounding now uses the injected fetcher like the OpenRouter path.
- **Stricter quick-add amounts.** Web App `expenses_add` accepts only integer numbers or digit strings, not booleans or other coercible values.
- No migration, no schema change, no new features; `SCHEMA_VERSION` stays `20261211150000`.

## v10.15.0 admin broadcast, short text games, fresh fun, four tones and answer format

- **Admin broadcast (no schema change).** The admin sends one message to every enabled user (plus the admin) with `/broadcast متن پیام` or the «📢 پیام همگانی» button in the admin panel. `_shared/broadcast.ts` reads the existing `telegram_bot_user_access` table, deduplicates recipients, sends with the shared Telegram transport and reports sent/failed counts.
- **Short text games with buttons.** «🎯 حدس کلمه» و «🎬 حدس فیلم» و «❓ ۲۱ سؤال» (buttons in the fun page or typed phrases). `_shared/fun-games.ts` generates fresh Persian content with the active provider AI (minified JSON), falls back to a rich offline bank when AI is unavailable, removes wrong options in place, reveals the answer, celebrates correct guesses and offers the next game. State is stored as a `FUNGAME:` JSON row in the existing `telegram_chat_messages` table under a fixed negative chat id (no schema change); games expire automatically with the 15-minute chat retention.
- **Fresh fun with anti-repeat and fallback.** `_shared/fun.ts` moves the fun prompts out of `work.ts`, injects the user's recent fun answers and a variation seed so the AI never repeats a riddle/joke/story, detects duplicate answers, and falls back to offline banks (riddles, jokes, micro-stories, horoscopes, roasts) when the model is down or repeats itself. «تست هوش» keeps the spoiler answer flow.
- **Answer format review.** `_shared/delivery.ts` now understands both ``` and ~~~ code fences and turns the whole answer into a copyable `<pre>` block when the user explicitly asks for a «قابل کپی» output; summaries/translations/emails and fenced code keep their existing copyable blocks.
- **Four tones instead of seven.** «😄 شوخ، بازیگوش و خلاق» (default) · «❤️ عاشقانه و صمیمی» · «👔 رسمی و تخصصی» · «😤 بداخلاق و بی‌ادب». Each has a detailed, professional prompt guide with clear safety limits; legacy saved values (witty/creative/mystic/professional) normalize to the nearest new voice without any schema or constraint change. Persona commands («حالت شوخ»، «حالت رسمی»، «حالت بداخلاق»، …) and the profile/settings labels follow the same four tones.
- **Health flags:** `v10_15_broadcast`, `v10_15_games`, `v10_15_fun_fresh`, `v10_15_answer_format`, `v10_15_four_tones` on both entrypoints. No migration, no `SCHEMA_VERSION` change.

## v10.14.0 reminder tones, smart memory, varied reactions and week calendar

- **Tone-aware reminders.** `_shared/reminder-tone.ts` classifies each reminder note: meetings, exams and doctor appointments get a serious message; sport and walking get a motivational message; medicine gets a kind message; everything else keeps the classic «⏰ یادآور: …». The dispatcher sends the matching text.
- **Smart automatic memory (no schema change).** `_shared/auto-memory.ts` extracts family names («اسم دخترم سارا هست» / «My son's name is Ali») and interests/dislikes («من فوتبال دوست دارم») from normal chat with deterministic patterns, saves them to the existing `saeed_ai_memories` table (max 30, deduplicated, no AI call) and later replies use them through the system prompt. They appear in «حافظه‌هام» and in the Mini App memory card, where each fact can be deleted.
- **More varied reactions.** `pickReaction` now adds 🎉 for happy or congratulation messages, 🌚 at night and 🤗 in the morning (Telegram rejects ☕ and 🌙 in `setMessageReaction`, so the nearest allowed emoji is used). It receives the user's time zone from both chat paths.
- **«نکسا، اینو یادم باشه» and the week calendar.** The remember phrase also accepts «اینو یادم باشه» (with or without a replied message, forwarded from the gateway). «تقویم هفته» / «📅 تقویم هفته» shows reminders and dated/open tasks side by side for the next seven days and warns «هفتهٔ شلوغی داری» at five or more items.
- **Health flags:** `v10_14_reminder_tone`, `v10_14_auto_memory`, `v10_14_reactions`, `v10_14_calendar`. No migration or `telegram_bot_config` key change.

## v10.13.0 personality modes, streaks and shorter/longer buttons

- **Selectable personality modes.** Users can type «حالت شاعر»، «حالت طنز»، «حالت مربی» (coach)، «حالت رسمی»، «حالت عاشقانه»، «حالت خلاق» or «حالت عادی» (in the gateway or processor). The command maps to the existing `tone` preference — no schema change — and replies with a short confirmation. Aliases and guides live in `_shared/persona.ts`; the existing tone guides in `_shared/tone.ts` give each mode its voice.
- **Daily streak and milestone celebrations.** `_shared/streak.ts` reads successful days from existing `saeed_ai_metrics` rows (Asia/Tehran days) and celebrates consecutive-day streaks at 7, 30, 100 and 365 days. One celebration per user per day per isolate; best effort and never blocks the answer.
- **Shorter / longer buttons under answers.** Chat, web and tool answers now carry inline «⚡ کوتاه‌تر» and «📚 بیشتر» buttons (`_shared/answer-actions.ts`). Tapping one rewrites the latest answer for the same original question in the processor, with the same quota, cost guard, warning and error handling as other AI calls. Delivery and streaming drafts attach the keyboard to the last message only.
- **Health flags:** `v10_13_persona`, `v10_13_streak`, `v10_13_answer_actions` on both entrypoints. No migration or `telegram_bot_config` key change.

## v10.12.1 review fixes

- **Consistent usage cap metric.** The voice-out path (`speak`, «بخونش») now records an `unavailable / USAGE_LIMIT` metric when the daily cap blocks it and refunds the quota, matching gateway chat and processor requests.
- **Per-user consumption in the dashboard.** The users table now shows each user's 24-hour tokens and estimated cost, with a ⚠️ at ≥80% of the daily cap.

## v10.12.0 error monitoring, cost guard and a Persian quality baseline

- **Error and timeout monitoring per provider/model (no schema change).** `_shared/error-monitor.ts` aggregates the existing `saeed_ai_metrics` rows into overall and per provider/model error rates, timeout rates and top error codes. The admin report (`📈 آمار و خطاها`) now prints failures, timeouts, capped requests (`unavailable`) and the worst models. When the active provider/model has at least 3 failures with a ≥50% error rate, or 2 timeouts, in 15 minutes, the admin gets one alert (10-minute cooldown per provider/model). Alerts are best effort and never block the user's reply.
- **Daily token/cost guard with a warning.** Before an AI request on the admin's key, `_shared/usage.ts` sums today's tokens (Asia/Tehran day) from `saeed_ai_metrics` and estimates cost with env-overridable prices. At 80% the user gets one warning per day; at 100% the request is stopped, the quota is refunded, the chat row is removed and an `unavailable / USAGE_LIMIT` metric is recorded. Users with a personal API key and the admin are exempt, like the message quota. Defaults: 500,000 tokens and $1 estimated per day, configurable with `DAILY_TOKEN_LIMIT`, `DAILY_COST_LIMIT_USD` and `PRICE_*_PER_M` (estimates only; see `.env.example`).
- **Admin visibility.** `nexa-admin` `overview` now returns `health`, `usage_limits`, per-user `cost_usd` and `totals.cost_usd/unavailable`; the admin report shows each active user's messages, tokens and estimated cost today, with a ⚠️ at ≥80%. The admin dashboard shows a health section.
- **Persian quality baseline.** `tests/fixtures/fa-eval-cases.mjs` holds 40 Persian cases across tool selection, tone, correctness and Telegram formatting with a small rubric; `tests/eval-fa.test.mjs` validates deterministic routing, prompt/tone, Markdown-to-HTML safety and the rubric offline. `scripts/eval-fa.mjs` is an optional live evaluation (`node scripts/eval-fa.mjs --live`). Inline `saeed_ai_metrics` rows, `telegram_bot_config` keys and migrations are unchanged; new health flags: `v10_12_error_monitor`, `v10_12_cost_guard`, `v10_12_fa_eval`.

## v10.11.0 one shared chat engine for gateway and processor

- **Same chat behavior everywhere.** Text chat and web answers in the gateway and processor now use one shared engine (`_shared/chat-engine.ts`): the same 12-turn merged history (including when the user replies to a message — the processor used to drop history for quoted replies), the same quote format, the same system prompt inputs (memories and timezone), the same streaming/search model options, and the same answer cleanup that removes a repeated «من نکسا هستم» opener. Web search in the processor now also receives recent conversation context like the gateway.
- **Same error handling.** Failed chat/web replies use one error text and the same «تلاش مجدد» keyboard on both paths. Gateway chat failures are now stored in the existing retry table, so the button can retry them through the processor; both paths refund quota, delete the failed user row and record the failed metric in the same way.
- **Shorter intent path.** The gateway loads the per-user AI context in parallel with the rate, admin-flow and preferences lookups, so the classifier no longer waits for an extra database round trip. Forwarded tool messages still carry `saeed_auto_tool` so the processor skips its classifier; chat and web are classified once.
- **Same answer formatting.** Both entrypoints delegate Markdown/code-block delivery to `_shared/delivery.ts`, so prose, copyable code blocks and summary blocks render identically.

## v10.10.0 message reactions, typo-tolerant intent and a cheekier assistant

- **Message reactions.** Nexa reacts 👀 to an accepted message right away, then swaps it for a fitting emoji from Telegram's allowed reaction set: 👌 for reminders, tasks, expenses and lists; 🤣 or 🤩 for joke/roast/story/horoscope tools; 👏 for writing tools; ⚡ for web search; 🥰/🤗/😁 for chat; 🤔 when something fails. Reactions are best effort and never block or fail a reply.
- **Faster, forgiving reminders.** «ریمایندر واسه شنبه ساعت ۹ بذار»، common spellings and typos (ریمایندر، ریمندر، ریمایندر، ادم بنداز، یادم بذار، ری مایندر) and Persian/Arabic letter variants now go straight to the reminder tool without asking the user to retype a special phrase. Meaning questions like «ریمایندر چیه؟» and how-to questions stay chat. The intent classifier prompt also says to infer the intended action through typos, missing spaces and mixed Persian/English, and to prefer the matching tool over chat when the user asks to do something.
- **Livelier, quicker assistant.** The shared prompt adds a quick, warm, playful and a little cheeky personality that matches the user's mood, tells the model to read misspellings and casual typing generously instead of correcting them, and removes the instruction that made it demand an exact command phrase when an action request reached chat.

## v10.9.0 stage timings, faster intent routing and streaming replies

- **Stage timings in the admin report.** Every successful reply records its total time, model time and intent-classifier time in a compact value in the existing metrics row (no schema change). «📈 آمار و خطاها» now shows average total reply time, average model time, average classifier time and the rest (pre-flight + delivery).
- **Faster intent routing.** The optional classifier deadline dropped from 3.5 s to 2 s, explanation/how-to questions skip it, and fewer everyday words trigger it. The typing indicator now appears before the classifier runs instead of after it.
- **Progressive replies.** Plain text chat answers (gateway and processor, Gemini/OpenRouter/custom) stream into one Telegram message that edits in place at most about once a second and is finalized with the same rich Markdown formatting. Code-block, summary and search answers use the regular delivery, and if streaming cannot start the reliable non-streaming request runs automatically.

## v10.8.1 fewer processor lookups, opt-in chat search

- **No duplicate processor lookups.** The router resolves the per-user AI context (provider, model and keys) at most once per update and passes it, together with the preferences it already read, into reminder/task parsing and the work runner instead of fetching the same rows again. Menu pages other than «ابزارها» use the 30-second cached bot config instead of a per-user credential RPC, so opening menus no longer waits on extra database round trips. Typing and voice-processing indicators no longer block the start of the work on a Telegram round trip.
- **Google Search in ordinary Gemini chat is now opt-in.** It was on for every Gemini chat reply even though explicit live-fact questions already route to the «🌐 آنلاین» tool with sources; it stays off unless the admin turns on «🔎 جست‌وجوی چت». Ordinary replies use the lighter configured chat model again, which cuts latency and grounding cost. The admin panel and admin API show the same off-by-default state.

## v10.8.0 faster replies, sharper tone, steadier delivery

- **Faster replies.** The gateway now runs its independent lookups (flood guard, admin flow, preferences) in parallel and skips the admin-flow query for non-admins. The chosen AI context and preferences are reused by the chat path instead of being fetched twice. Daily reservation, history, memories and timezone load together before the model call. In the processor, config/preferences and retry/metric writes run in parallel, and success metrics + retry bookkeeping no longer block message delivery. The extra intent-classifier call is skipped for clearly casual/personal chat («امروز حالم بده»، «به نظرت چیه») and its deadline dropped to 3.5 s.
- **Steadier connections.** Telegram webhook setup now asks for 40 concurrent connections instead of 2, so bursts no longer queue. OpenRouter requests carry an `X-Title` app header. Dashboard summary loads in two parallel batches instead of three, retries once on a transient network/timeout error, and paints the last cached summary instantly while refreshing.
- **Better answers and tone.** The single system prompt now includes the user's current local date and time (so «امروز چندمه» is never guessed), forbids filler openers/closers and «as an AI» disclaimers, forbids LaTeX and tables (Markdown pipe tables are converted to bullets), and keeps bolding limited to key phrases. Tone guides got clearer boundaries. User-facing errors now distinguish timeouts, provider 5xx, empty answers and credential/config read failures with calm next steps.

## v10.6.1 personal keys are unlimited

- Users running on **their own API key** have no daily quota and no per-minute rate limit (they pay for their usage). Users on the admin's key keep the limits configured in the admin panel (default, per-user and the flood guard). Enforced inside `saeed_ai_reserve_daily` (migration `20261005130000`) so every path — chat, tools, voice — behaves the same; usage is still counted for stats.

## v10.6.0 custom OpenAI-compatible provider

- **New provider: «🟣 Custom (OpenAI-compatible)».** Any server exposing `POST {base}/chat/completions` (OpenAI, Groq, DeepSeek, Together, vLLM, LM Studio…) can now be used.
  - *Personal keys (BYOK):* a three-step flow asks for the API address, the model name and the key; one tiny completion verifies all three before anything is stored. Key stays in Supabase Vault; the URL and model live next to it (migration `20261005120000`).
  - *Admin panel:* new `🟣 Custom`, `🔗 آدرس Custom` and `✏️ مدل Custom` buttons; the key is the `CUSTOM_API_KEY` secret. Chat, classifier, vision/audio/PDF attempts and the morning-briefing voice all follow the active provider with no fallback to another one.
  - *Safety:* base URLs must be public `https` (no localhost/private ranges/credentials/query strings), redirects are refused so a key can never be bounced elsewhere, and the web-search tool refuses on a generic endpoint instead of answering without verifiable sources.
- **Review fixes.** Users outside the allowlist were not rate-limited at all, although they can trigger DB writes and outbound key/URL validation — they now share the flood guard. Commands such as `/start` are no longer swallowed as an API key/URL during onboarding. The briefing voice-out gate is now an allowlist (`Gemini only`) instead of a deny-list. Migrations are re-runnable again after the BYOK RPC changed shape; `saeed_ai_metrics`, `telegram_bot_config` and the admin-flow table accept the new provider.

## v10.4.0 final polish: guide page, sharper answers, redesigned dashboard

- **Slim tools keyboard + «📖 راهنمای ابزارها».** Every tool already starts by itself from plain chat, photos, files or voice, so the tools page no longer lists one button per tool. It now holds the guide (every tool with ready-to-copy example phrases, `_shared/guide.ts`), fun, profile, MD export and life. `/help` opens the guide. Buttons still on users' old keyboards keep working (all tool labels stay routed). Migration `20260926120000` adds the `guide` keyboard page.
- **Better answers.** One rewritten system prompt (`_shared/tone.ts`): answer first, honest about uncertainty and live data, never claims a reminder/expense/message was saved from chat (points to the exact phrase that does it), Telegram-safe formatting (no Markdown tables), per-length guidance and a real guide for every tone (friendly, formal, romantic, professional, creative were previously unguided). Tool prompts for calc, email, summary, translation, rewrite, ideas and the fun pack were rewritten; text tools now get explicit instructions instead of the raw text.
- **Fixes.** Calculations the exact engine cannot handle («اگه ماهی ۱۲ میلیون پس‌انداز کنم…») go to the step-by-step calculator instead of a refusal; a failed request sends one message (precise reason + retry keyboard) instead of two; text quoted by a reply is kept for image/OCR tools; the menu-button sync no longer delays the first reply after a cold start; a prompt that merely mentions «خلاصه» is no longer forced into a monospace block; calculator answers render as normal text; the expense parser no longer glues Persian letters to digits («۲پاکت شیر»); clearer shopping/briefing hints.
- **Dashboard redesign.** Bottom tab bar, gradient hero card with a working mini chart (it was drawn into a `<div>` and never showed), tappable stat cards, quick-action shortcuts, colored categories with percentages, skeleton loading, visible 14-day chart (SVG gradient fix), Persian error messages, inputs cleared only after a successful save, one all-or-nothing `expenses_add` batch for quick-add, «فردا» labels, dark-mode fallback and reduced-motion support. Separators no longer look like the Persian zero.

## v10.3.0 provider-first AI architecture

**The Provider/Model selected in the admin settings is now the single authority for every smart feature.** When OpenRouter is active, no hidden request or forced fallback to Gemini happens anywhere — verified by 20 dedicated architecture tests (`tests/provider-first.test.mjs`).

- **All forced-Gemini paths removed.** Previously voice, PDF, receipts, reminder parsing, task extraction and the intent classifier silently switched to Gemini regardless of the active provider. Now chat, vision, OCR, STT, PDF, receipts, summarization and file analysis all run on the ACTIVE provider (`_shared/ai.ts` converts media to the standard multimodal parts: `image_url`, `input_audio`, PDF `file`).
- **Search follows the active provider.** With OpenRouter the «🌐 آنلاین» tool uses OpenRouter's web plugin and reports its citation annotations as sources (unsourced answers are still refused); Gemini keeps Google Search grounding. Chat auto-grounding remains Gemini-only and clearly labelled in the admin panel.
- **Model capabilities are resolved and enforced.** `_shared/capabilities.ts` reads the active model's input modalities (OpenRouter model API, cached; Gemini static knowledge). Tools the active model definitely cannot serve — image, audio, PDF — are refused up front with a precise message naming the model, before the daily quota is touched. The tools page and the admin models page show a Persian capability summary per provider.
- **Runtime graceful failure for uncertain models.** Router models (`openrouter/auto`) or unknown modalities resolve to «unknown»: the request is attempted, and a provider-side 400 is classified into precise Persian messages («مدل فعلی … از ورودی صوتی پشتیبانی نمی‌کنه») instead of a generic error.
- **OpenRouter-only deployments boot.** `ready()` accepts either provider key; a fresh install without an explicit provider row defaults to whichever provider actually has a key configured. Missing-key failures say exactly which key is missing.
- **Voice-out («بخونش») is explicit.** It is the dedicated Gemini TTS engine and stays available only while Gemini is the active provider; otherwise the bot explains precisely why, instead of secretly calling Gemini. The morning-briefing voice follows the same rule.
- **Deterministic operations stay AI-independent.** Recording/reading expenses, tasks, reminders, shopping and memories never call the AI; the AI only interprets free-form input, and success is only reported after the real database write. `failMessage` (`_shared/ai-errors.ts`) now names the active model and the real reason for every failure class.

## v10.2.0 smart expenses and the complete dashboard

**Expense logging is now genuinely conversational** (`_shared/life-expenses.ts`):

- **Several expenses in one message.** «چند تا هزینه ثبت کن حاجی» followed by one expense per line (or comma-separated, or even one spoken run-on sentence) registers every item, answers with a per-item summary, the batch total and a 🗑 delete button per row. Batch saves are idempotent against Telegram redelivery.
- **Spelled-out amounts parse exactly.** «خرید برنج دو میلیون و هشتصد هزار تومان» → ۲٬۸۰۰٬۰۰۰ تومان. The word engine covers compound numbers («هفتصد پنجاه»), «و نیم» half-scales («دو و نیم میلیون»), decimals («۲.۸ میلیون»), «نیم میلیون», rial→toman conversion and Persian/Arabic digits anywhere.
- **Command headers and politeness are understood.** «هزینه‌ها رو ثبت کن», «یه خرج ثبت کنم: …», «ثبت کن: …», plus filler words (حاجی، داداش، لطفاً) — while price questions («قیمت ناهار چقدره؟») still stay questions.
- **Voice expenses are executed for real.** «با ویس بگو هزینه ثبت کن…» transcribes verbatim, then the spoken text is parsed and saved; a permissive retry also catches items without a category word. The old behaviour (intent → «نتونستم تبدیل کنم») is gone.
- **The pending «💸 ثبت خرج» mode.** A bare header arms the mode, so the *next* message is parsed as an expense list no matter what the descriptions start with (migration `20260925120000` adds the state; the «🗂 روزمره» keyboard gained the button).
- **Deterministic routing.** Expense lines and headers are recognized by `isLifeCommand`, so the gateway forwards them to the processor without paying for a model call.

**Mini App dashboard: complete control with a minimal design** (`webapp/index.html` + `saeed-ai-webapp`):

- Six tabs — امروز، خرج‌ها، کارها، یادآور، خرید، بیشتر — in a compact minimal UI (Vazirmatn, theme-aware, haptics, skeletons, toasts).
- Everything the chat can do is now doable from the dashboard: add/edit/tick/delete/clear tasks, add reminders (with a datetime picker, validated), add/delete expenses, a smart quick-add that parses «میوه ۹۰۰ هزار تومان، برنج دو میلیون تومان» client-side, shopping add/tick/delete/clear, family share codes + join + leave, memories add/delete/clear, market/rain watchers, briefing toggles, city and timezone — 20 API actions, all Telegram-signature-scoped.
- 14-day spending chart with tap-for-value, category bars, today-vs-yesterday comparison, grouped expense history.

**Small fixes and tool polish**

- Colloquial suffixed commands now route without the menu: «خلاصه‌اش کن», «ترجمه‌ش کن», «بازنویسی‌ش کن», «کارها رو اضافه کن».
- The spoken-request detector understands «ثبت کن»/«انجام کن» phrasing, so narrated expense/registration voices are never misfiled as plain narration.
- Two webapp bugs fixed: `show()` bypassed the header render (date/greeting stayed empty), and Persian-digit hours produced `NaN` in the greeting logic.

Deploying v10.3.0: no new migration (schema unchanged from `20260925120000`); the deploy workflow checks the schema version before deploying.


**Current application release: 10.3.0.** GitHub `main` is the source of truth. Production is Supabase project `zurfsjfulddkjiicegxh`. Edge Function names (`saeed-ai-v7`, `saeed-ai-ui`, `saeed-ai-reminders`, `saeed-ai-webapp`) are deployment identifiers, **not** the application version. The release version and the required schema version live in `supabase/functions/_shared/version.ts`; every health endpoint reports the release.

## v10.1.0 every tool works without the menu

- **Photos and files pick their own tool.** The caption decides: «این هزینه رو ثبت کن» / «رسید» / «فاکتور» → receipt (confirmed before saving), «متنش رو بنویس» → OCR, «ترجمه کن» → translate, «خلاصه کن» → summary; anything else is analysed. A photo with **no caption** is checked for a receipt first and offered as an expense. A **text reply to an earlier photo or file** («ثبتش کن», «متنش رو بنویس») acts on that file. PDF receipts work too (`_shared/media-intent.ts`).
- **Every keyboard tool also works from typed text:** «رسید رو ثبت کن» (then just send the photo), «یه جوک بگو», «یه داستان کوتاه بنویس», «فال امروزم رو بگو», «یه معما بپرس», «روستم کن», alongside the existing summary/translate/rewrite/email/ideas/reminder/task/expense intents.
- A file-only tool (فایل‌خوان، تحلیل عکس، متن عکس، ثبت رسید) never leaves the bot «waiting»: typed text meanwhile is answered normally.

## v10.0.0 fixes, hardening and life upgrades

The full review that motivated this release is in [`docs/PROJECT_REVIEW.md`](docs/PROJECT_REVIEW.md).

**Bug fixes**
- Compound timers are summed («یک ساعت و نیم» = 90 min, «۱ ساعت و ۳۰ دقیقه», seconds, «یه ربع») and labels use Persian digits.
- The shopping list shows open and newest items first, has 🗑 per item and «🧹 پاک‌کردن خریده‌شده‌ها»; finished tasks are swept by completion time (`done_at`), so «↩️» undo keeps working.
- Processor history merges repeated roles like the gateway; a new request no longer erases another request's retry row.
- A delivered reminder is never re-queued when its acknowledgement fails; a reminder canceled mid-claim is released; «✅ انجام شد» removes the delivery buttons.
- Model answers render Markdown as Telegram HTML (with a plain-text fallback) instead of showing raw `**`/`###`.
- Enabling the briefing no longer writes `telegram_bot_user_access`; the claim RPC skips only explicitly disabled users. Callback queries are answered once.

**Performance, architecture and safety**
- One chat engine for gateway and processor: `_shared/ai.ts`, `history.ts`, `tone.ts` (single system prompt), `bot-config.ts` (30 s cache), `telegram.ts` (429 `retry_after`, one 5xx retry, non-JSON safe), `access.ts`, `menu.ts` and `gateway-route.ts`. The gateway's button/pending-tool routing is derived from the menu, not a hand-kept copy.
- Intent classification has a single 4.5 s deadline and a tighter hint; Google Search in ordinary chat shows its verified sources and can be switched off by the admin («🔎 جست‌وجوی چت»).
- The retention sweep moved from the user request path to the minute dispatcher; market data and forecasts are fetched once per tick.
- `?selftest` requires the webhook secret; a per-minute rate limit (`saeed_ai_rate_hit`) guards the gateway; reminder/task parsing and speech are charged against the daily quota; an optional `GITHUB_TOKEN` lifts the GitHub API limit.
- **All four functions type-check with `strict: true`.**

**New for users**
- 🗂 «روزمره» page, per-user time zones («منطقه زمانی Europe/Berlin», or automatically from «شهر من …»), «یادآورهام» with cancel buttons, briefing hour («صبح‌نامه ساعت ۸»), expense deletion («حذف آخرین خرج» and 🗑 buttons), `/md all` full-conversation export, PDF reading.
- 📅 **Weekly card** («خلاصه هفته», automatic Fridays 20:00 with «خلاصه هفته روشن»).
- 🧾 **Receipt photos** → expense draft, saved only after ✅.
- 👨‍👩‍👧 **Shared shopping list** («اشتراک لیست خرید» → «عضو لیست خرید ۱۲۳۴۵۶»), with notifications when someone buys or adds.
- 🔊 **Voice-out**: reply «بخونش» to any answer (Gemini TTS → MP3 voice); optional voice briefing («صبح‌نامه صوتی روشن»).
- 🔔 **Conditional alerts**: «وقتی دلار از ۹۵ هزار تومن رد شد خبرم کن», «اگه فردا بارون اومد یادم بنداز چتر ببرم» — fired only from verified Navasan/Open-Meteo data.
- 🧠 **Opt-in memory**: «یادت باشه …», «حافظه‌هام» (view/delete), used in every answer.
- 📊 **Mini App dashboard** (`webapp/index.html` + `saeed-ai-webapp`): tasks, reminders timeline, 30-day spending chart, shopping list and briefing settings, authenticated by Telegram-signed `initData`.
- 🎲 Daily riddle with a spoiler answer in the briefing, 🍅 «پومودورو» sessions, and «ترجمه» as a reply to any message.

**Deploying v10:** apply `supabase/migrations/20260922120000_saeed_ai_v10_life_upgrades.sql` first. The deploy workflow now refuses to deploy when the live `saeed_ai_schema_version()` differs from `SCHEMA_VERSION`. To enable the dashboard, host `webapp/index.html` on any HTTPS static host, set `WEBAPP_URL` (see `.env.example`) and call the gateway's `?setup` once.

## v9.4.0 online search actually reaches the live web

- **Live-fact questions route to Google Search.** Phrases like «جستجوی آنلاین»، «سرچ کن»، «قیمت دلار امروز»، «خبرهای امروز» and English “who won the latest…” are classified as `web` instead of falling through to offline chat. Explicit search commands win over «چطور» how-to phrasing.
- **Regular Gemini chat uses the `google_search` tool.** The model can look up current facts mid-conversation instead of answering from training data as if it had no internet. Media/document tools still skip search to save quota.
- **Grounded search is hardened.** Thinking budget is minimized so thought tokens no longer swallow the visible answer (`SEARCH_EMPTY`), `maxOutputTokens` is raised, lite models are swapped for `gemini-3.5-flash`, and unsupported search models fall back to a known-good grounding model before failing. Processor web failures now use the same diagnostic `searchMessage` as the gateway.

## v9.3.1 colloquial city phrasing

- «شهرم رو پاک کن» now clears the city instead of being misread as a city name, and verb-first forms such as «شهرم رو بذار رشت» or «شهر من رو بذار رشت» capture the actual city; a genuine city starting with «را» (like راور) is untouched.
- *(Superseded in v10: `20260917000000_saeed_ai_base_schema.sql` now reproduces the pre-existing base tables and quota RPCs, so a brand-new project can be bootstrapped from `supabase/migrations`.)*

## v9.3.0 city-aware morning briefing

- Select city with «شهر من اصفهان»، «شهرم رشت» or `/city Isfahan`. Open-Meteo geocodes and saves coordinates; the default remains Tehran. Briefing stays opt-in.
- Weather-verified clothing tips, daily motivational notes, and a warm AI introduction with deterministic fallback if providers fail. No fabricated weather or market figures.
- Cron claims at most six recipients per tick and shares a seven-second total AI deadline. Apply the new city migration before deploying.

## v9.2.0 fixes and hardening

- **Voice honors the chosen tool.** Sending a voice after picking «🎙 صوت به متن»، «📝 خلاصه» یا «🌍 ترجمه» from the tools keyboard now runs exactly that operation; previously every voice was forced into the auto-execute flow and the selection was silently ignored.
- **Deleting the last task no longer errors.** Refreshing a task list with zero items sent an empty `inline_keyboard`, which Telegram rejects with HTTP 400; the empty markup is now omitted and the list degrades to a clean «فعلاً خالیه» message.
- **«انجام شد ۳» works.** Numeric task completion now accepts Persian digits and indexes the exact same 30-newest list the inline renderer shows, instead of a different 20-item query that could tick the wrong task.
- **The processor's web tool really searches.** Grounded Google Search moved to `_shared/web-search.ts`; a `web` intent classified inside the processor (for example while replying to a voice) now returns sourced answers instead of memory-based text presented as online results.
- **Admin flows fail closed.** An unknown or stale `pending_action` in `telegram_bot_admin_flow` no longer falls through to the OpenRouter model save; it is reported and dropped.
- **Honest shopping and delivery notices.** Duplicate shopping items are no longer counted as newly added, and the gateway reports a partially failed delivery instead of staying silent after a successful generation.

## v9.1.0 fixes and hardening

- **Tasks bulk delete works again.** The confirmation button was never forwarded by the gateway (missing from `MENUS`) and `tasks_delete_confirm` was rejected by the `keyboard_page` CHECK constraint; both are fixed (migration `20260921040749`) and guarded by `tests/gateway-routing.test.mjs`.
- **Tools keyboard buttons actually route.** Selecting خلاصه، ترجمه، بازنویسی، ایده‌پردازی، ایمیل، ماشین‌حساب or a fun tool now forwards the next message to the processor instead of silently downgrading it to chat.
- **`?setup` requires the derived webhook secret.** Re-registering the webhook now needs the `X-Telegram-Bot-Api-Secret-Token` header equal to `SHA-256("telegram-webhook:" + bot token)`; unauthorized calls get `401`.
- **Transient typing-indicator failures no longer fail or refund a valid request**, failed refunds are logged, and the model connectivity probe no longer misreports thinking models as broken.
- **History turns with repeated roles are merged** for strict OpenAI-compatible providers, and swept reminder cleanup now also removes reminders that exhausted their delivery attempts.

## Architecture

- `supabase/functions/saeed-ai-ui` — Telegram webhook **gateway**: authentication, rate limit, fast-path chat and grounded search; everything else is forwarded to the processor.
- `supabase/functions/saeed-ai-v7` — **processor**: tools, media (image, voice, PDF, Office), receipts, voice-out, admin panel and life commands. `core/` separates state, UI, transport, admin, media, model, voice, work and life.
- `supabase/functions/saeed-ai-reminders` — **minute dispatcher** (pg_cron + Vault secret): reminders, briefings, alerts, weekly cards and the retention sweep. Its logic lives in `_shared/dispatch.ts`.
- `supabase/functions/saeed-ai-webapp` — **Mini App API** for `webapp/index.html`.
- `supabase/functions/_shared/*.ts` — everything the functions share (provider-first AI adapter `ai.ts`, model capability resolver `capabilities.ts`, precise error messages `ai-errors.ts`, chat engine, Telegram transport, menus and routing, life features, parsers, time zones, briefing sources, TTS).

**Provider-first rule (v10.3.0):** the provider/model pair in `telegram_bot_config` is the only authority for AI features. Direct calls to `generativelanguage.googleapis.com` exist only inside the provider transports (`_shared/ai.ts`, `_shared/web-search.ts`, `_shared/tts.ts`, `_shared/morning-voice.ts`, `_shared/intent-model.ts`) and the admin's explicit endpoint test (`core/admin.ts`); `tests/provider-first.test.mjs` fails the build if any other file starts talking to Gemini directly or forces the provider back.

No file contains `@ts-nocheck`, `@ts-ignore` or `@ts-expect-error`, and every function's `deno.json` enables `strict`. **Edit the TypeScript modules directly**; do not add feature changes through string-replacement scripts. Preserve webhook and cron authentication and do not commit credentials or user data.

## Database and migrations

`supabase/migrations` now bootstraps a brand-new project: `20260917000000_saeed_ai_base_schema.sql` reconstructs the pre-Saeed-era tables, quota RPCs and retention cron jobs from production (idempotent, a no-op there). `tests/sql/check-migrations.sh` applies every migration **twice** to an empty PostgreSQL with stand-ins for Supabase-managed objects and runs a behavioural smoke test (quota, rate limit, constraints, briefing claim with invalid zones, reminder claim, schema version); `.github/workflows/migrations-check.yml` runs it on every migration change.

Migrations are still applied manually (for example with the Supabase CLI or dashboard), but the deploy workflow checks the live `saeed_ai_schema_version()` via the Management API and fails fast when the database is behind the code.

## Production release contract

`.github/workflows/deploy-supabase.yml` is the canonical production pipeline. It reads `APP_VERSION`/`SCHEMA_VERSION` from `version.ts` (nothing is hard-coded), type-checks every entrypoint and module, rejects suppressions, runs the complete Node test suite, verifies the live schema version, deploys processor → dispatcher → dashboard API → gateway, and checks the live health/version/capability flags of all four. The deployment secret is the existing `SUPABASE_DEPLOY_TOKEN`. A green unit test without deployment does not imply Telegram is running the new code.

## Core functionality (since v9)

- **Natural-language routing:** common requests for timers, reminders, tasks, expenses, shopping and calculations can work without opening a menu; other tools remain available. This does not promise arbitrary future tools execute automatically.
- **Voice:** automatically acts on identifiable requests. Replies to the original audio such as «تایپش کن»، «خلاصه‌ش کن» or «ترجمه‌ش کن» are accepted within the 15-minute retention period; a voice with no identifiable instruction shows options. Speech-to-text runs on the active provider (a model with audio input is required for voice under OpenRouter).
- **Tasks:** new items append rather than replace; per-user completion/deletion via inline buttons.
- **Reminders:** daily, weekly, monthly and every-N-hours recurrence, independent minute-based delivery, complete/snooze/cancel buttons. Telegram timer delivery is not a second-accurate phone alarm and can lag around a minute.
- **Shopping:** deduplicated additions; inline buttons refresh the original message, with a new-list fallback when editing fails. The webhook promptly acknowledges callbacks.
- **Expenses:** one-line registration and seven-day report; explicit currency is required. For example: «ناهار ۴۸۰ هزار تومان».
- **Morning briefing:** opt-in, disabled by default, covering tasks, upcoming reminders, expenses and independently sourced weather/market sections. Weather defaults to Tehran until the user selects a city. Rates that are stale or lack reliable timestamp/source are withheld, not invented.
- **UI:** Telegram collapsible reply keyboard, home message «بفرما حاجی چی تو ذهنته 😁» and configurable tone and answer length.

Health version and capability flags are checked on all four live functions; those flags confirm the code path is deployed, not that an actual Telegram end-to-end interaction succeeded.

## Verification and remaining feature limits

Run `deno check --config supabase/functions/<fn>/deno.json supabase/functions/<fn>/index.ts supabase/functions/<fn>/core/*.ts` for each function, `deno check supabase/functions/_shared/*.ts`, `node --experimental-strip-types --test tests/*.test.mjs` and `tests/sql/check-migrations.sh` against an empty PostgreSQL; require a green canonical production deployment. Behavioural tests use an in-memory Supabase stand-in (`tests/helpers/fake-db.mjs`): `dispatch.test.mjs` (reminders, alerts, weekly card, briefing, sweep), `life-v10.test.mjs`, `webapp.test.mjs` (signed initData) and `v10-core.test.mjs` (Markdown rendering, Telegram retries, history, time zones, access). `tests/gateway-routing.test.mjs` additionally proves every reply-keyboard button is gateway-routable, every `pending_tool` is forwarded, the delete-confirmation page is accepted by the schema and the webhook `?setup` call is authenticated. `tests/v92.test.mjs` locks the empty-task-list markup, honest shopping counts, voice tool selection, admin flow fail-closed guard and the shared grounded search. `tests/v9-intent.test.mjs` locks live-fact and explicit online-search routing. Test a real voice, scheduled reminder delivery, shopping tick/undo and opt-in briefing in Telegram before claiming those scenarios are end-to-end verified. Rich all-in-one sentence parsing and calendar integration are not implemented yet; the Mini App must be hosted on a static HTTPS host of your choice (Supabase Edge Functions do not serve HTML).

## Recovery

The manually triggered `.github/workflows/import-supabase.yml` imports deployed source back into GitHub. **Do not run it after editing GitHub unless you intend to overwrite repository source.** This repository does not back up Supabase data, secrets, webhook configuration or the database. Unrelated historical content remains on branch `archive/pre-saeed-ai-import-20260919`.
