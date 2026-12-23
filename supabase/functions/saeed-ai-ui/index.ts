/** Nexa saeed-ai-ui index module: Telegram webhook gateway. */
import { clearReplyWatch } from "../_shared/reply-watchdog.ts";
import { APP_VERSION } from "../_shared/version.ts";
import { selectToolIntent } from "../_shared/intent-model.ts";
import { forwardsPendingTool, mustForward } from "../_shared/gateway-route.ts";
import { ACCESS, BASE, RATE_LIMIT, WEBAPP_URL, admin, db, out, ready } from "./core/state.ts";
import { esc, stripRepeatedIntro } from "./core/output.ts";
import { MENUS, readHistory, userConfig } from "./core/config.ts";
import { reply } from "./core/conversation.ts";
import { groundedSearch, searchMessage } from "./core/search.ts";
import { access, equal, forward, hook, send, tg, withinRate } from "./core/transport.ts";
import type { TgUpdate } from "../_shared/telegram.ts";
import { validatePersonalApiKey } from "../_shared/user-ai.ts";
import { isProvider } from "../_shared/bot-config.ts";
import { isValidCustomModel, normalizeBaseUrl } from "../_shared/openai-compat.ts";
import { react, REACTION_THINKING } from "../_shared/reactions.ts";
import { detectPersonaCommand, personaAppliedMessage } from "../_shared/persona.ts";
import { generateChat, cleanAnswer } from "../_shared/chat-engine.ts";
import { stripMarkdown } from "../_shared/format.ts";
import {
  INLINE_SYSTEM,
  inlineErrorResult,
  inlineGuideResult,
  inlinePrompt,
  inlineResult,
  parseInlineQuery,
} from "../_shared/inline-mode.ts";
import { checkUsage, usageLimitMessage, usageUnavailableMessage } from "../_shared/usage.ts";
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

/**
 * Chat menu button for the Mini App. The label is Latin on purpose: Telegram
 * renders an RTL label outside the collapsed button, inside the input box.
 */
const menuButton = () => ({ type: "web_app", text: "Dashboard", web_app: { url: WEBAPP_URL } });
let menuSynced = false;

/** Keeps the button in sync after every deploy without a manual ?setup call. */
async function syncMenuButton() {
  if (menuSynced || !WEBAPP_URL) return;
  menuSynced = true;
  try {
    await tg("setChatMenuButton", { menu_button: menuButton() });
  } catch (e) {
    menuSynced = false;
    console.error("MENU_BUTTON", String(e).slice(0, 80));
  }
}

let nameSynced = false;

/** Telegram's top bar is bot-profile data, not Mini App HTML. Keep it branded too. */
async function syncBotName() {
  if (nameSynced) return;
  nameSynced = true;
  try {
    await tg("setMyName", { name: "Nexa" });
  } catch (e) {
    nameSynced = false;
    console.error("BOT_NAME", String(e).slice(0, 80));
  }
}

/** Latest inline query per user, so per-keystroke queries only answer the newest one. */
const inlineLatest = new Map<number, string>();
/** In-flight inline model call per user; a newer query cancels it so no paid request lingers. */
const inlineAbort = new Map<number, AbortController>();
const INLINE_DEBOUNCE_MS = 500;
const INLINE_TIMEOUT_MS = 8000;
const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Claim the update id in the metrics table before any paid inline model call. */
async function claimInlineUpdate(updateId: number, uid: number, provider: string, model: string) {
  try {
    const { data, error } = await db.rpc("saeed_ai_inline_claim", {
      p_update_id: updateId,
      p_user_id: uid,
      p_provider: provider,
      p_model: model,
    });
    if (error) {
      console.error("INLINE_CLAIM", error.code);
      return false;
    }
    return data === true;
  } catch (e) {
    console.error("INLINE_CLAIM", e instanceof Error ? e.message.slice(0, 40) : "ERR");
    return false;
  }
}

async function finishInlineUsage(
  updateId: number,
  uid: number,
  provider: string,
  model: string,
  status: "success" | "failed",
  usage: { input?: number | null; output?: number | null } = {},
  errorCode: string | null = null,
) {
  try {
    const { error } = await db.rpc("saeed_ai_inline_finish", {
      p_update_id: updateId,
      p_user_id: uid,
      p_provider: provider,
      p_model: model,
      p_status: status,
      p_input_tokens: usage.input ?? null,
      p_output_tokens: usage.output ?? null,
      p_error_code: errorCode,
    });
    if (error) console.error("METRICS", error.code);
  } catch (e) {
    console.error("METRICS", e instanceof Error ? e.message.slice(0, 40) : "ERR");
  }
}

async function answerInline(iq: NonNullable<TgUpdate["inline_query"]>, updateId: number) {
  const uid = iq.from?.id;
  if (!uid) return;
  // A re-delivered update for the same query must not start a second paid request.
  if (inlineLatest.get(uid) === iq.id) return;
  inlineLatest.set(uid, iq.id);
  // A newer keystroke cancels the older query's in-flight request, not only its answer.
  inlineAbort.get(uid)?.abort();
  inlineAbort.delete(uid);
  // Telegram sends an inline query on every keystroke; debounce before any model call.
  await waitMs(INLINE_DEBOUNCE_MS);
  const current = () => inlineLatest.get(uid) === iq.id;
  if (!current()) return;
  const parsed = parseInlineQuery(iq.query || "");
  const replyWith = (results: unknown[], cacheTime = 0) =>
    tg("answerInlineQuery", { inline_query_id: iq.id, results, cache_time: cacheTime, is_personal: true });
  if (!parsed) {
    await replyWith([inlineGuideResult()]);
    return;
  }
  if (!(await withinRate(uid, RATE_LIMIT))) {
    await replyWith([inlineErrorResult("🐢 یکم آروم‌تر! چند ثانیه صبر کن و دوباره امتحان کن.")]);
    return;
  }
  try {
    const ai = await userConfig(uid);
    if (!current()) return;
    // Inline uses the same daily model cap as chat: no paid call past the limit
    // or when usage cannot be verified. Personal-key users and the admin are exempt.
    const guard = !ai.personal && !admin(uid) ? await checkUsage(db, uid) : null;
    if (!current()) return;
    if (guard && !guard.allowed) {
      await replyWith([inlineErrorResult(guard.unavailable ? usageUnavailableMessage() : usageLimitMessage(guard))]);
      return;
    }
    // Persist the update id before the paid model call. A webhook retry on
    // another instance then fails this claim and never calls the model again.
    const claimed = await claimInlineUpdate(
      updateId,
      uid,
      ai.config.provider,
      ai.config[ai.config.provider],
    );
    // The persistent claim can finish after a newer keystroke has arrived.
    // Close only our own successful claim, without touching the newer
    // query's cancellation controller or starting an obsolete model call.
    if (!current()) {
      if (claimed) {
        await finishInlineUsage(
          updateId,
          uid,
          ai.config.provider,
          ai.config[ai.config.provider],
          "failed",
          {},
          "INLINE_SUPERSEDED",
        );
      }
      return;
    }
    if (!claimed) {
      await replyWith([inlineErrorResult("❌ این درخواست قبلاً پردازش شده؛ دوباره بفرست.")]).catch(() => {});
      return;
    }
    const controller = new AbortController();
    inlineAbort.set(uid, controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      let result;
      try {
        result = await Promise.race([
          generateChat(
            ai.config,
            ai.keys,
            [{ role: "user", parts: [{ text: inlinePrompt(parsed.mode, parsed.text) }] }],
            INLINE_SYSTEM,
            { search: false, timeoutMs: INLINE_TIMEOUT_MS, signal: controller.signal },
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(Error("INLINE_TIMEOUT"));
            }, INLINE_TIMEOUT_MS);
          }),
        ]);
      } catch (modelError) {
        await finishInlineUsage(
          updateId,
          uid,
          ai.config.provider,
          ai.config[ai.config.provider],
          "failed",
          {},
          modelError instanceof Error ? modelError.message.slice(0, 35) : "ERR",
        );
        throw modelError;
      }
      // Record the model's reported usage immediately, before delivery or a
      // newer query can skip the answer. Telegram failures do not lose usage.
      const usedProvider = result.provider || ai.config.provider;
      const usedModel = result.model || ai.config[ai.config.provider];
      await finishInlineUsage(updateId, uid, usedProvider, usedModel, "success", result.usage);
      if (!current()) return;
      const answer = stripMarkdown(cleanAnswer(result.text || "", parsed.text)).trim();
      if (!answer) throw Error("EMPTY");
      await replyWith([inlineResult(parsed.mode, answer, iq.id)], 300);
    } catch (e) {
      console.error("INLINE", e instanceof Error ? e.message.slice(0, 60) : "ERR");
      // A superseded query must not post an old answer or error on top of the new one.
      if (!current()) return;
      await replyWith([inlineErrorResult("❌ الان نتونستم جواب بدم؛ چند لحظه بعد دوباره امتحان کن.")]).catch(() => {});
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (inlineAbort.get(uid) === controller) inlineAbort.delete(uid);
    }
  } catch (e) {
    console.error("INLINE", e instanceof Error ? e.message.slice(0, 60) : "ERR");
    // A superseded query must not post an old answer or error on top of the new one.
    if (!current()) return;
    await replyWith([inlineErrorResult("❌ الان نتونستم جواب بدم؛ چند لحظه بعد دوباره امتحان کن.")]).catch(() => {});
  }
}

const accessButtons = () => ({
  inline_keyboard: [
    [{ text: "📨 ارسال Chat ID برای مدیر", callback_data: "nexa:access:request" }],
    [{ text: "🔑 از API شخصی خودم استفاده می‌کنم", callback_data: "nexa:byok:start" }],
  ],
});

async function sendAccessMenu(userId: number) {
  await tg("sendMessage", {
    chat_id: userId,
    text:
      "👋 هنوز به Nexa اضافه نشدی.\n\n" +
      "🆔 Chat ID شما: " + userId + "\n\n" +
      "دو راه داری:\n" +
      "1) شناسه‌ات رو برای مدیر بفرستی و درخواست اضافه‌شدن بدی.\n" +
      "2) با API Key شخصی خودت از Nexa استفاده کنی.",
    reply_markup: accessButtons(),
  });
}

async function requestAccess(
  user: { id: number; first_name?: string; last_name?: string; username?: string },
) {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || "بدون نام";
  const username = user.username ? "@" + user.username : "—";
  await tg("sendMessage", {
    chat_id: Number(ACCESS.adminId),
    text:
      "📨 درخواست دسترسی Nexa\n" +
      "👤 " + name + "\n" +
      "🔗 " + username + "\n" +
      "🆔 Chat ID: " + user.id,
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ افزودن این کاربر", callback_data: "nexa:approve:" + user.id },
      ]],
    },
  });
  await tg("sendMessage", {
    chat_id: user.id,
    text: "✅ درخواستت برای مدیر ارسال شد. بعد از تأیید، همین‌جا بهت خبر می‌دم.",
  });
}

async function startByok(userId: number) {
  await tg("sendMessage", {
    chat_id: userId,
    text: "🔑 سرویس API شخصی‌ات رو انتخاب کن:",
    reply_markup: {
      inline_keyboard: [[
        { text: "🔵 OpenRouter", callback_data: "nexa:byok:openrouter" },
        { text: "🟢 Gemini", callback_data: "nexa:byok:gemini" },
      ], [
        { text: "🟣 OpenAI-compatible (سفارشی)", callback_data: "nexa:byok:custom" },
      ]],
    },
  });
}

async function saveOnboarding(userId: number, fields: Record<string, unknown>) {
  const { error } = await db.from("telegram_bot_onboarding").upsert({
    telegram_user_id: userId,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    updated_at: new Date().toISOString(),
    ...fields,
  }, { onConflict: "telegram_user_id" });
  if (error) throw Error("ONBOARD_SAVE");
}

const KEY_NOTE =
  "کلید فقط برای حساب خودت استفاده می‌شه و داخل Supabase Vault رمزگذاری می‌شه. " +
  "بعد از دریافت هم سعی می‌کنم پیام حاوی کلید رو پاک کنم. بهتره یک کلید جدا و محدود برای Nexa بسازی.\n\n" +
  "⏱ این مرحله ۱۰ دقیقه اعتبار داره.";

async function chooseByokProvider(userId: number, provider: "gemini" | "openrouter") {
  await saveOnboarding(userId, { pending_action: "api_key", provider, base_url: null, model: null });
  await tg("sendMessage", {
    chat_id: userId,
    text: "🔐 حالا API Key " + (provider === "openrouter" ? "OpenRouter" : "Gemini") + " رو بفرست.\n\n" + KEY_NOTE,
  });
}

/** Custom OpenAI-compatible: three steps (URL → model → key), each validated before moving on. */
async function chooseByokCustom(userId: number) {
  await saveOnboarding(userId, { pending_action: "custom_url", provider: "custom", base_url: null, model: null });
  await tg("sendMessage", {
    chat_id: userId,
    text:
      "🟣 سرویس OpenAI-compatible شخصی\n\n" +
      "مرحله ۱ از ۳: آدرس API رو بفرست (باید https باشه)، مثلاً:\n" +
      "https://api.openai.com/v1\nhttps://api.groq.com/openai/v1\nhttps://api.deepseek.com/v1\n\n" +
      "⏱ این مرحله ۱۰ دقیقه اعتبار داره.",
  });
}

async function handleUnauthorized(update: TgUpdate, user: NonNullable<TgUpdate["message"]>["from"], chat: { id: number; type?: string }) {
  if (chat.type !== "private" || chat.id !== user.id) return;
  // Strangers can trigger DB writes and outbound key/URL validation: flood-guard them too.
  if (!(await withinRate(user.id, 10))) return;

  const { data: accessRow } = await db.from("telegram_bot_user_access")
    .select("enabled").eq("telegram_user_id", user.id).maybeSingle();
  if (accessRow?.enabled === false) {
    await tg("sendMessage", { chat_id: user.id, text: "🚫 دسترسی این حساب توسط مدیر غیرفعال شده." });
    return;
  }

  const callback = update.callback_query;
  if (callback) {
    try { await tg("answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
    const action = callback.data || "";
    if (action === "nexa:access:request") return requestAccess(user);
    if (action === "nexa:byok:start") return startByok(user.id);
    if (action === "nexa:byok:openrouter") return chooseByokProvider(user.id, "openrouter");
    if (action === "nexa:byok:gemini") return chooseByokProvider(user.id, "gemini");
    if (action === "nexa:byok:custom") return chooseByokCustom(user.id);
    return sendAccessMenu(user.id);
  }

  const message = update.message;
  if (message?.text) {
    const { data: flow } = await db.from("telegram_bot_onboarding")
      .select("pending_action,provider,base_url,model,expires_at")
      .eq("telegram_user_id", user.id)
      .maybeSingle();
    // Commands (/start, /help…) always escape an onboarding step instead of being read as input.
    const live = flow && Date.parse(flow.expires_at) > Date.now() && !message.text.startsWith("/");
    if (live && flow.provider === "custom" && flow.pending_action === "custom_url") {
      const baseUrl = normalizeBaseUrl(message.text);
      if (!baseUrl) {
        await tg("sendMessage", {
          chat_id: user.id,
          text: "❌ آدرس معتبر نیست. باید یک آدرس https عمومی باشه، مثلاً https://api.openai.com/v1",
        });
        return;
      }
      await saveOnboarding(user.id, { pending_action: "custom_model", provider: "custom", base_url: baseUrl, model: null });
      await tg("sendMessage", {
        chat_id: user.id,
        text: "✅ آدرس ثبت شد.\n\nمرحله ۲ از ۳: نام مدل رو دقیقاً همون‌طور که سرویس می‌خواد بفرست، مثلاً gpt-4o-mini",
      });
      return;
    }
    if (live && flow.provider === "custom" && flow.pending_action === "custom_model") {
      const model = message.text.trim();
      if (!isValidCustomModel(model)) {
        await tg("sendMessage", { chat_id: user.id, text: "❌ نام مدل معتبر نیست؛ دوباره بفرست (بدون فاصله)." });
        return;
      }
      await saveOnboarding(user.id, { pending_action: "api_key", provider: "custom", base_url: flow.base_url, model });
      await tg("sendMessage", {
        chat_id: user.id,
        text: "✅ مدل ثبت شد.\n\nمرحله ۳ از ۳: API Key این سرویس رو بفرست.\n\n" + KEY_NOTE,
      });
      return;
    }
    if (live && flow.pending_action === "api_key" && isProvider(flow.provider)) {
      const key = message.text.trim();
      try {
        if (message.message_id)
          await tg("deleteMessage", { chat_id: user.id, message_id: message.message_id });
      } catch {}
      const custom = flow.provider === "custom" ? { baseUrl: String(flow.base_url || ""), model: String(flow.model || "") } : undefined;
      if (!(await validatePersonalApiKey(flow.provider, key, fetch, custom))) {
        await tg("sendMessage", {
          chat_id: user.id,
          text: flow.provider === "custom"
            ? "❌ اتصال با این آدرس، مدل و کلید برقرار نشد. کلید درست رو دوباره بفرست، یا /start رو بزن و از اول (آدرس و مدل) شروع کن."
            : "❌ این API Key اعتبارسنجی نشد. کلید درست رو دوباره بفرست یا /start رو بزن و مسیر دیگه‌ای انتخاب کن.",
        });
        return;
      }
      const { data: saved, error } = await db.rpc("nexa_user_api_set", {
        p_user_id: user.id,
        p_provider: flow.provider,
        p_api_key: key,
        p_base_url: custom?.baseUrl ?? null,
        p_model: custom?.model ?? null,
      });
      if (error || saved !== true) throw Error("USER_API_SAVE");
      await tg("sendMessage", {
        chat_id: user.id,
        text:
          "✅ API Key شخصی‌ات امن ذخیره شد و از این به بعد درخواست‌های AI خودت با همون کلید اجرا می‌شن.\n" +
          "برای شروع /start رو بزن. 🚀",
      });
      return;
    }
  }
  await sendAccessMenu(user.id);
}

async function approveAccess(targetId: number, adminId: number) {
  const { error } = await db.from("telegram_bot_user_access").upsert({
    telegram_user_id: targetId,
    enabled: true,
    updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_user_id" });
  if (error) throw Error("ACCESS_APPROVE");
  await tg("sendMessage", {
    chat_id: targetId,
    text: "✅ مدیر دسترسی شما به Nexa رو تأیید کرد. /start رو بزن و شروع کن. 🚀",
  });
  await tg("sendMessage", {
    chat_id: adminId,
    text: "✅ کاربر " + targetId + " به Nexa اضافه شد.",
  });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET" && url.searchParams.has("health"))
    return out({
      version: APP_VERSION,
      configured: ready(),
      tone_modes: true,
      fun_pack: true,
      reminders: true,
      tasks: true,
      v9_auto_tool_routing: true,
      v9_voice_reply: true,
      v9_callback_fast_ack: true,
      profile: true,
      reply_keyboard_gateway: true,
      copyable_blocks: true,
      conversation_context: true,
      search_model_configurable: true,
      search_live_facts_routing: true,
      chat_google_search_tool: true,
      video_download: true,
      v10_rate_limit: true,
      v10_shared_engine: true,
      v10_life_routing: true,
      v10_9_stage_timings: true,
      v10_9_progressive_replies: true,
      v10_10_reactions: true,
      v10_10_typo_intent: true,
      v10_11_shared_chat: true,
      v10_12_error_monitor: true,
      v10_12_cost_guard: true,
      v10_12_fa_eval: true,
      v10_13_persona: true,
      v10_13_streak: true,
      v10_13_answer_actions: true,
      v10_14_reminder_tone: true,
      v10_14_auto_memory: true,
      v10_14_reactions: true,
      v10_14_calendar: true,
      v10_15_broadcast: true,
      v10_15_games: true,
      v10_15_fun_fresh: true,
      v10_15_answer_format: true,
      v10_15_four_tones: true,
      v10_17_finance: true,
      v10_17_smart_reminders: true,
      v10_17_voice_flow: true,
      inline_mode: true,
    });
  const secretOk = async () => ready() && equal(req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", await hook());
  // Diagnostics and webhook setup are privileged: only a caller that already
  // knows the webhook secret (SHA-256 of "telegram-webhook:<bot token>") may use them.
  if (req.method === "GET" && url.searchParams.has("selftest")) {
    if (!(await secretOk())) return out({ ok: false }, 401);
    const rx = /```([A-Za-z0-9_+#-]*)[ \t]*\r?\n([\s\S]*?)\r?\n?```/g,
      m = "مقدمه.\n```python\nprint(1)\n```\nپایان.".match(rx),
      t = stripRepeatedIntro(
        "سلام دوباره! من نکسا هستم. پاسخ اصلی اینجاست.",
        false,
      );
    return out({
      version: APP_VERSION,
      fun_labels_routed: [
        "⏰ یادآور",
        "🎉 سرگرمی",
        "🔮 طالع",
        "🔥 روست",
        "🎯 حدس کلمه",
        "🎬 حدس فیلم",
        "❓ ۲۱ سؤال",
        "📋 پروفایل من",
        "🛒 لیست خرید",
      ].every((x) => MENUS.has(x)),
      menu_routes: MENUS.size,
      normal_text_processor: typeof reply === "function",
      copy_block_parsing: m?.length === 1,
      html_escaped: esc("<&>") === "&lt;&amp;&gt;",
      intro_removed: t === "پاسخ اصلی اینجاست.",
      context_query_enabled: typeof readHistory === "function",
      privacy_window_minutes: 15,
      proxy_target: "saeed-ai-v7",
      search_uses_config_model: typeof groundedSearch === "function",
      search_error_diagnostics: [
        "SEARCH_HTTP_403",
        "SEARCH_HTTP_429",
        "SEARCH_NO_SOURCES",
      ].every((x) => searchMessage(x).length > 45),
    });
  }
  if (req.method === "GET" && url.searchParams.has("setup")) {
    if (!(await secretOk())) return out({ ok: false }, 401);
    try {
      await tg("setWebhook", {
        url: BASE + "/functions/v1/saeed-ai-ui",
        secret_token: await hook(),
        allowed_updates: ["message", "callback_query", "inline_query"],
        max_connections: 40,
        drop_pending_updates: false,
      });
      // The Mini App dashboard is reachable from the chat menu button when configured.
      if (WEBAPP_URL)
        await tg("setChatMenuButton", { menu_button: menuButton() });
      await tg("setMyName", { name: "Nexa" });
      return out({ ok: true, webhook_registered: true, dashboard_menu: !!WEBAPP_URL, bot_name: "Nexa" });
    } catch (e) {
      console.error("SETUP", String(e));
      return out({ ok: false }, 502);
    }
  }
  if (req.method !== "POST") return out({ error: "Not found" }, 404);
  if (!ready()) return out({ error: "Not configured" }, 503);
  if (!(await secretOk())) return out({ error: "Unauthorized" }, 401);
  let update: TgUpdate;
  try {
    const raw = await req.text();
    if (raw.length > 128000) throw Error();
    update = JSON.parse(raw);
    if (!Number.isSafeInteger(update.update_id)) throw Error();
  } catch {
    return out({ error: "Bad update" }, 400);
  }
  const startedAt = Date.now();
  // Inline mode has no chat: access and AI run in the background, then answerInlineQuery.
  if (update.inline_query) {
    const iq = update.inline_query,
      uid = iq?.from?.id;
    if (!uid) return out({ ok: true, ignored: true });
    const verdict = await access(uid, { id: uid, type: "private" });
    if (verdict !== "allowed") {
      EdgeRuntime.waitUntil(
        tg("answerInlineQuery", { inline_query_id: iq.id, results: [], cache_time: 0, is_personal: true }).catch(() => {}),
      );
      return out({ ok: true, ignored: true });
    }
    EdgeRuntime.waitUntil(answerInline(iq, update.update_id).catch((e) => console.error("INLINE", String(e).slice(0, 60))));
    return out({ ok: true });
  }
  const c = update.callback_query,
    m = update.message,
    user = c?.from || m?.from,
    chat = c?.message?.chat || m?.chat;
  if (!user?.id || !chat?.id) return out({ ok: true, ignored: true });

  const verdict = await access(user.id, chat);
  if (verdict !== "allowed") {
    // An unresolvable check must not be shown the onboarding menu: the user is
    // already admitted and would only be told they are not.
    if (verdict === "unknown") {
      EdgeRuntime.waitUntil(
        send(user.id, "⚠️ نتونستم دسترسیت رو بررسی کنم؛ چند لحظه بعد دوباره پیامت رو بفرست.").catch(() => {}),
      );
      return out({ ok: true, unverified: true });
    }
    EdgeRuntime.waitUntil(handleUnauthorized(update, user, chat));
    return out({ ok: true, onboarding: true });
  }

  // Acknowledge Telegram's callback immediately, before the slower internal forward.
  if (c) {
    try {
      await tg("answerCallbackQuery", { callback_query_id: c.id });
    } catch (e) {
      console.error("CALLBACK_ACK", String(e).slice(0, 80));
    }
  }

  if (c && admin(user.id) && /^nexa:approve:\d+$/.test(c.data || "")) {
    const target = Number((c.data || "").split(":").at(-1));
    if (Number.isSafeInteger(target) && target > 0)
      EdgeRuntime.waitUntil(approveAccess(target, user.id));
    return out({ ok: true, approved: target });
  }
  // The one-time menu-button sync runs beside the update, never in front of it.
  EdgeRuntime.waitUntil(Promise.all([syncMenuButton(), syncBotName()]));
  EdgeRuntime.waitUntil(
    (async () => {
      // Instant receipt: one glance emoji before any routing, classifier or model work.
      if (m?.message_id) react(tg, chat.id, m.message_id, REACTION_THINKING);
      try {
        if (c) return await forward(update);
        if (!m) return;
        const text = (m.text || "").trim();
        const isAdmin = admin(user.id);
        if (mustForward(m)) {
          // Commands, media and menu buttons always reach the processor; the
          // flood guard still runs first for non-admins.
          if (!isAdmin && !(await withinRate(user.id, RATE_LIMIT))) {
            await send(user.id, "🐢 یکم آروم‌تر حاجی! چند ثانیه صبر کن و دوباره بفرست. 😅");
            return;
          }
          return await forward(update);
        }
        // Independent lookups run together instead of one after another, so the
        // normal chat path reaches the model sooner.
        // The per-user AI context starts together with the routing lookups so
        // the intent classifier no longer waits for one extra database round trip.
        const [rateOk, adminFlow, prefRead, userAi] = await Promise.all([
          isAdmin ? Promise.resolve(true) : withinRate(user.id, RATE_LIMIT),
          isAdmin
            ? db
                .from("telegram_bot_admin_flow")
                .select("pending_action")
                .eq("telegram_user_id", user.id)
                .maybeSingle()
            : Promise.resolve({ data: null }),
          db
            .from("telegram_bot_preferences")
            .select("tone,answer_length,language,pending_tool,auto_memory_enabled")
            .eq("telegram_user_id", user.id)
            .maybeSingle(),
          userConfig(user.id),
        ]);
        if (!rateOk) {
          await send(user.id, "🐢 یکم آروم‌تر حاجی! چند ثانیه صبر کن و دوباره بفرست. 😅");
          return;
        }
        if (prefRead.error) throw Error("PREF");
        if (isAdmin && adminFlow.data?.pending_action) return await forward(update);
        const p = prefRead.data;
        // «حالت شاعر» / «حالت مربی» … switches the saved tone (an existing
        // preference column) without calling the model or forwarding.
        const persona = detectPersonaCommand(text);
        if (persona) {
          const { error: personaError } = await db
            .from("telegram_bot_preferences")
            .upsert(
              { telegram_user_id: user.id, tone: persona.tone, updated_at: new Date().toISOString() },
              { onConflict: "telegram_user_id" },
            );
          if (personaError) throw Error("PERSONA_SAVE");
          await send(user.id, personaAppliedMessage(persona));
          return;
        }
        // Every processor-side pending_tool must be forwarded, otherwise the
        // tools keyboard promises an action the gateway silently downgrades to chat.
        if (forwardsPendingTool(p?.pending_tool)) return await forward(update);
        // Typing feedback starts before the classifier instead of after it.
        tg("sendChatAction", { chat_id: chat.id, action: "typing" }).catch(() => {});
        // The menu is a shortcut, not a prerequisite for using a tool.
        let classifyMs = 0;
        const inferred = (p?.pending_tool === "chat" || !p?.pending_tool)
          ? await (async () => {
              const started = Date.now();
              try {
                return await selectToolIntent(text, userAi.config, userAi.keys);
              } finally {
                classifyMs = Date.now() - started;
              }
            })()
          : "chat";
        const preloaded = { pref: p || undefined, ai: userAi, timings: { started: startedAt, classify: classifyMs } };
        if (inferred === "web") return await reply(m, update.update_id, "web", preloaded);
        if (inferred !== "chat")
          return await forward({ ...update, message: { ...m, saeed_auto_tool: inferred } });
        return await reply(m, update.update_id, null, preloaded);
      } catch (e) {
        console.error("ROUTER", String(e).slice(0, 80));
        // Telegram already has its 200, so nothing will be resent: the user has
        // to learn that this update was not processed at all.
        try {
          await send(
            user.id,
            c
              ? "⚠️ این دکمه عمل نکرد؛ دوباره بزن."
              : "⚠️ پردازش پیامت کامل نشد. اگر درخواست ثبت کاری بود، اول وضعیتش رو بررسی کن؛ اگر جوابی نگرفتی دوباره بفرستش.",
          );
          if (!c) await clearReplyWatch(db, update.update_id, user.id);
        } catch {}
      }
    })(),
  );
  return out({ ok: true });
});
