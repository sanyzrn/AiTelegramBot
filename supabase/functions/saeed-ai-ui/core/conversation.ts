/** Nexa saeed-ai-ui conversation module: fast-path chat and online search in the gateway. */
import { forward, send, tg } from "./transport.ts";
import { ACCESS, admin, db } from "./state.ts";
import { userConfig } from "./config.ts";
import { groundedSearch } from "./search.ts";
import { deliver } from "./output.ts";
import type { TgMessage } from "../../_shared/telegram.ts";
import { systemPrompt } from "../../_shared/tone.ts";
import {
  chatContents,
  chatErrorMessage,
  cleanAnswer,
  generateChat,
  loadChatContext,
  planWebTurn,
  saveFailedRetry,
  webQuery,
} from "../../_shared/chat-engine.ts";
import { clearReplyWatch, watchReply } from "../../_shared/reply-watchdog.ts";
import { stripMarkdown } from "../../_shared/format.ts";
import { createStreamDraft, canFinalizeSingle, type StreamDraft } from "../../_shared/stream-draft.ts";
import { encodeTimings } from "../../_shared/latency.ts";
import { react, pickReaction, REACTION_ERROR } from "../../_shared/reactions.ts";
import { ALREADY_HANDLED_MESSAGE, INTERRUPTED_PLAIN_MESSAGE, classifyAttempt } from "../../_shared/recovery.ts";
import { maybeAlertAdminFailure } from "../../_shared/error-monitor.ts";
import { answerKeyboardMarkup } from "../../_shared/answer-actions.ts";
import { maybeCelebrateStreak } from "../../_shared/streak.ts";
import { rememberAutoFacts } from "../../_shared/auto-memory.ts";
import { CONTINUE_PROMPT, continueOrKeep } from "../../_shared/continuing.ts";
import { loadMemoryRows } from "../../_shared/life-memories.ts";
import { recordMemoryUse, usedMemories } from "../../_shared/memory-visible.ts";
import {
  checkUsage,
  claimUsageWarning,
  usageLimitMessage,
  usageUnavailableMessage,
  usageUnavailableSnapshot,
  usageWarningMessage,
} from "../../_shared/usage.ts";

type PrefFields = { tone: string; answer_length: string; language: string; pending_tool: string; auto_memory_enabled?: boolean };
type UserAi = Awaited<ReturnType<typeof userConfig>>;
/** The gateway already read these for routing; reusing them removes 2-3 round trips per reply. */
export type ReplyPreload = {
  pref?: Partial<PrefFields>;
  ai?: UserAi;
  timings?: { started?: number; classify?: number };
};

export async function reply(m: TgMessage, update: number, forcedTool: "web" | null = null, preload?: ReplyPreload) {
  const id = m.from.id,
    chatId = m.chat.id;
  let prompt = (m.text || m.caption || "").trim();
  const replied = (
      m.reply_to_message?.text ||
      m.reply_to_message?.caption ||
      ""
    ).slice(0, 10000);
  // Timings start at update receipt when the gateway passes its marks; direct
  // calls still include any classifier time in the total.
  const classifyMs = Math.max(0, preload?.timings?.classify ?? 0);
  const startedAt = preload?.timings?.started ?? Date.now() - classifyMs;
  if (!prompt && !replied) return forward({ update_id: update, message: m });
  const [prefRead, aiContext] = await Promise.all([
    preload?.pref
      ? Promise.resolve({ data: preload.pref, error: null })
      : db
          .from("telegram_bot_preferences")
          .select("tone,answer_length,language,pending_tool,auto_memory_enabled")
          .eq("telegram_user_id", id)
          .maybeSingle(),
    preload?.ai ? Promise.resolve(preload.ai) : userConfig(id),
  ]);
  if (prefRead.error) throw Error("PREF");
  const pref: PrefFields = {
    tone: "friendly",
    answer_length: "balanced",
    language: "fa",
    pending_tool: "chat",
    auto_memory_enabled: false,
    ...(prefRead.data || {}),
  };
  if (forcedTool === "web") pref.pending_tool = "web";
  // «بعدی» / «ادامه بده» continues the previous answer of THIS chat only, and
  // never hijacks another tool or pending mode (for example a web search).
  if (pref.pending_tool === "chat") prompt = await continueOrKeep(db, id, prompt, chatId);
  const s = aiContext.config,
    keys = aiContext.keys;
  const dismissSearch =
    (/^(?:سلا+م|درود|صبح بخیر|شب بخیر|hello\b|hi\b)/iu.test(prompt) &&
      !/(?:جستجو|جست‌وجو|آنلاین|قیمت|خبر|امروز|latest|search|price|news)/iu.test(
        prompt,
      )) ||
    /(?:جستجو|جست‌وجو)\s*(?:نخواستم|نمی‌خواستم|نمیخواستم|نمی‌خوام|نمیخوام)|فقط\s+سلام\s+کردم/iu.test(
      prompt,
    );
  if (pref.pending_tool === "web" && dismissSearch) {
    const { error: resetError } = await db
      .from("telegram_bot_preferences")
      .update({ pending_tool: "chat", updated_at: new Date().toISOString() })
      .eq("telegram_user_id", id);
    if (resetError) throw Error("WEB_RESET");
    pref.pending_tool = "chat";
  }
  const { data: row, error } = await db
    .from("telegram_chat_messages")
    .insert({
      telegram_user_id: id,
      telegram_chat_id: chatId,
      role: "user",
      kind: "text",
      body: prompt.slice(0, 12000),
      telegram_update_id: update,
    })
    .select("id")
    .single();
  if (error?.code === "23505") {
    // A re-delivered update whose first attempt never answered. Returning
    // silently here is what made an interrupted request look like the bot
    // ignoring the user; a live or already answered attempt stays quiet.
    if ((await classifyAttempt(db, id, update)) === "interrupted") {
      await send(chatId, INTERRUPTED_PLAIN_MESSAGE);
      await clearReplyWatch(db, update, id);
    }
    await react(tg, chatId, m.message_id, "👍");
    return;
  }
  if (error || !row?.id) throw Error("INSERT");
  await watchReply(db, update, id, async () => {
    let reserved = false,
      answered = false,
      draft: StreamDraft | null = null,
      usedModel = s[s.provider],
      usedProvider = s.provider;
    try {
      // None of these depends on another: run them together instead of adding
      // four database round trips in front of the model call.
      tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
      const [quotaRes, chatCtx, guard] = await Promise.all([
        db.rpc("saeed_ai_reserve_daily", {
          p_user_id: id,
          p_update_id: update,
          p_is_admin: admin(id),
        }),
        loadChatContext(db, id, chatId, row.id, prompt, replied),
        // Personal-key users and the admin are exempt, like the message quota.
        !aiContext.personal && !admin(id)
          ? checkUsage(db, id).catch((usageError) => {
            console.error("USAGE_CHECK", String(usageError).slice(0, 80));
            return usageUnavailableSnapshot();
          })
          : Promise.resolve(null),
      ]);
      const { history, memories, timeZone, query } = chatCtx;
      // Fresh info questions and their short follow-ups use the web tool
      // automatically through the shared planner; unclear references ask.
      let searchInput: string | null = null,
        clarify = "";
      // A continuation instruction is not a search follow-up; the planner must not
      // answer it with a search clarification.
      if (pref.pending_tool !== "web" && prompt !== CONTINUE_PROMPT) {
        const plan = planWebTurn(history, prompt, query);
        if (plan.route === "web") {
          pref.pending_tool = "web";
          searchInput = plan.input;
        } else if (plan.clarify) {
          clarify = plan.clarify;
        }
      }
      const q = quotaRes.data,
        qe = quotaRes.error;
      if (qe) throw Error("QUOTA");
      if (q.duplicate || !q.allowed) {
        await db.from("telegram_chat_messages").delete().eq("id", row.id);
        if (!q.allowed)
          await send(
            chatId,
            "⏳ سهمیه امروزت پر شده؛ فردا باز هم گپ می‌زنیم. 😁",
          );
        // A quota event without a chat row means an earlier attempt already
        // consumed this update; saying nothing would leave the user waiting.
        else await send(chatId, ALREADY_HANDLED_MESSAGE);
        return;
      }
      if (guard && !guard.allowed) {
        await db.from("telegram_chat_messages").delete().eq("id", row.id);
        const { error: refundErr } = await db.rpc("saeed_ai_refund_daily", { p_update_id: update });
        if (refundErr) console.error("REFUND", refundErr.code);
        await db.from("saeed_ai_metrics").upsert(
          {
            telegram_update_id: update,
            telegram_user_id: id,
            provider: s.provider,
            model: s[s.provider],
            status: "unavailable",
            error_code: guard.unavailable ? "USAGE_READ" : "USAGE_LIMIT",
            updated_at: new Date().toISOString(),
          },
          { onConflict: "telegram_update_id" },
        );
        await send(chatId, guard.unavailable ? usageUnavailableMessage() : usageLimitMessage(guard));
        await react(tg, chatId, m.message_id, REACTION_ERROR);
        return;
      }
      reserved = true;
      // Same system prompt as the processor; known memories and the local
      // date/time are included so the model never guesses them. Everyday facts
      // (family names, interests) are saved in the background for later replies.
      const autoMemory = pref.pending_tool === "chat" && !clarify && pref.auto_memory_enabled === true
        ? rememberAutoFacts(db, id, prompt)
        : Promise.resolve([]);
      const system = systemPrompt(pref, memories, { now: new Date(), timeZone });
      let answer = "",
        usage = {} as { input?: number | null; output?: number | null };
      const modelStart = Date.now();
      let modelMs = 0;
      try {
        if (clarify) {
          answer = clarify;
        } else if (pref.pending_tool === "web") {
          // The web tool follows the ACTIVE provider (Gemini grounding or the
          // OpenRouter web plugin); it never silently calls the other service.
          // Search never receives private memories; only the minimal webQuery
          // context (topic and relevant result for a follow-up) is sent.
          const searchSystem = systemPrompt(pref, [], { now: new Date(), timeZone });
          const r = await groundedSearch(
            searchInput ?? webQuery(history, query, prompt),
            searchSystem,
            s,
            keys,
            fetch,
            { timeZone },
          );
          answer = r.text;
          usage = r.usage;
          usedModel = r.model;
          usedProvider = r.provider;
        } else {
          // google_search (admin-switchable, Gemini-only) grounds live answers;
          // when it actually grounds the answer the source links are appended.
          draft = createStreamDraft(tg, chatId);
          const r = await generateChat(s, keys, chatContents(history, query), system, {
            search: s.provider === "gemini" && s.chatSearch,
            onDelta: (full: string) => draft?.push(full),
          });
          answer = r.text;
          usage = r.usage;
          usedModel = r.model;
        }
      } finally {
        modelMs = Date.now() - modelStart;
      }
      if (!answer.trim()) throw Error("EMPTY");
      answer = cleanAnswer(answer, prompt);
      if (!answer.trim()) throw Error("EMPTY");
      const useRows = memories.length ? await loadMemoryRows(db, id) : [];
      await recordMemoryUse(db, id, chatId, usedMemories(prompt, answer, useRows), prompt);
      const saved = await db.from("telegram_chat_messages").insert({
        telegram_user_id: id,
        telegram_chat_id: chatId,
        role: "model",
        kind: "text",
        body: answer,
      });
      if (saved.error) throw Error("SAVE_ANSWER");
      answered = true;
      // The one-shot web reset runs beside delivery. Metrics wait for delivery
      // so the recorded total covers the whole user-visible reply.
      const prefReset = pref.pending_tool !== "chat"
        ? db
            .from("telegram_bot_preferences")
            .update({ pending_tool: "chat", updated_at: new Date().toISOString() })
            .eq("telegram_user_id", id)
        : Promise.resolve({ error: null });
      const answerMarkup = answerKeyboardMarkup(update);
      const answerExtra: Record<string, unknown> = answerMarkup ? { reply_markup: answerMarkup } : {};
      let shownByDraft = false;
      if (draft && canFinalizeSingle(answer, pref.pending_tool, prompt)) {
        shownByDraft = await draft.finalize(answer, answerExtra);
      }
      if (!shownByDraft) {
        await draft?.discard();
        try {
          await deliver(chatId, answer, pref.pending_tool, prompt, answerExtra);
        } catch (deliveryError) {
          // The answer is already saved: a formatting failure must never hide it.
          try {
            await send(chatId, stripMarkdown(answer));
          } catch {
            throw deliveryError;
          }
        }
      }
      const totalMs = Date.now() - startedAt;
      try {
        const [resetResult, metricResult] = await Promise.all([
          prefReset,
          db.from("saeed_ai_metrics").upsert(
            {
              telegram_update_id: update,
              telegram_user_id: id,
              provider: usedProvider,
              model: usedModel,
              status: "success",
              input_tokens: usage.input ?? null,
              output_tokens: usage.output ?? null,
              error_code: encodeTimings({ classify: classifyMs, model: modelMs, total: totalMs }),
              updated_at: new Date().toISOString(),
            },
            { onConflict: "telegram_update_id" },
          ),
        ]);
        const reset = resetResult as unknown as { error?: { code?: string } | null };
        if (reset?.error) console.error("PREF_RESET", reset.error.code);
        const metric = metricResult as unknown as { error?: { code?: string } | null };
        if (metric?.error) console.error("METRICS", metric.error.code);
      } catch (e) {
        // Bookkeeping must never turn a delivered answer into an error reply.
        console.error("BOOKKEEPING", e instanceof Error ? e.message.slice(0, 40) : "ERR");
      }
      if (guard?.warning && claimUsageWarning(id, guard.day)) {
        try {
          await send(chatId, usageWarningMessage(guard));
        } catch { /* warning is best-effort */ }
      }
      await autoMemory.catch(() => {});
      await maybeCelebrateStreak(db, id, (text) => send(chatId, text)).catch(() => {});
      await react(tg, chatId, m.message_id, pickReaction({
        tool: pref.pending_tool === "web" ? "web" : "chat",
        prompt,
        ok: true,
        now: new Date(),
        timeZone,
      }));
    } catch (e) {
      const reason = e instanceof Error ? e.message : "UNKNOWN";
      console.error("TEXT", reason.slice(0, 80));
      await draft?.discard();
      if (answered) {
        // The answer was generated and saved; delivery partially failed.
        // Silence here would leave the user waiting forever.
        try {
          await send(
            chatId,
            "⚠️ پاسخ آماده شد ولی ارسال کامل نبود؛ می‌تونی از خروجی MD کمک بگیری.",
          );
        } catch {
          throw e;
        }
        await react(tg, chatId, m.message_id, REACTION_ERROR);
        return;
      }
      if (reserved) {
        const { error: refundError } = await db.rpc("saeed_ai_refund_daily", { p_update_id: update });
        if (refundError) console.error("REFUND", refundError.code);
      }
      await db.from("telegram_chat_messages").delete().eq("id", row.id);
      await db.from("saeed_ai_metrics").upsert(
        {
          telegram_update_id: update,
          telegram_user_id: id,
          provider: usedProvider,
          model: usedModel,
          status: "failed",
          error_code: reason.slice(0, 35),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "telegram_update_id" },
      );
      if (pref.pending_tool === "web") {
        const { error: resetError } = await db
          .from("telegram_bot_preferences")
          .update({ pending_tool: "chat", updated_at: new Date().toISOString() })
          .eq("telegram_user_id", id);
        if (resetError) console.error("WEB_RESET", resetError.code);
      }
      await saveFailedRetry(db, m, update, update, pref.pending_tool === "web" ? "web" : "chat");
      await send(chatId, chatErrorMessage(reason, s), "retry", id);
      await maybeAlertAdminFailure(db, {
        provider: usedProvider,
        model: usedModel,
        reason,
        notify: (text) => send(Number(ACCESS.adminId), text),
      });
      await react(tg, chatId, m.message_id, REACTION_ERROR);
    }
  });
}
