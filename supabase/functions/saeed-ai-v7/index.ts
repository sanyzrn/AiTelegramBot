/** Nexa saeed-ai-v7 index module: authenticated processor entrypoint and routing. */
import { APP_VERSION } from "../_shared/version.ts";
import { selectToolIntent } from "../_shared/intent-model.ts";
import { checkAccess } from "../_shared/access.ts";
import { failMessage } from "../_shared/ai-errors.ts";
import { handleLifeMessage, handleLifeCallback, recordExpenses, setPendingExpenses } from "../_shared/life.ts";
import { proposeInboxFromText } from "../_shared/inbox.ts";
import { archiveSearch } from "../_shared/archive-search.ts";
import { EXPORT_ALL, REMEMBER_THIS, REPLY_TRANSLATE, SPEAK } from "../_shared/life-commands.ts";
import { ASKS_FOR_RECEIPT, mediaTool } from "../_shared/media-intent.ts";
import { calculateExact } from "../_shared/calculator.ts";
import { parseTimerRequest, normalizeTimerDigits } from "../_shared/timer.ts";
import { react, REACTION_ERROR } from "../_shared/reactions.ts";
import { takeFinalReaction } from "./core/reaction.ts";
import { equal, hook, send, tg } from "./core/transport.ts";
import { ACCESS, WEBAPP_URL, admin, db, ready, reply } from "./core/state.ts";
import { adminInput, broadcast, exportAll, exportMd, pref, save, stats, userCfg, type Pref } from "./core/admin.ts";
import { handleFunCallback, startFunGame } from "./core/fun.ts";
import { detectFunGame } from "../_shared/fun.ts";
import type { GameKind } from "../_shared/fun-games.ts";
import type { UserAiContext } from "../_shared/user-ai.ts";
import { charge, retry, speak, startWork, transformAnswer } from "./core/work.ts";
import { detectPersonaCommand, personaAppliedMessage } from "../_shared/persona.ts";
import { parseAnswerAction } from "../_shared/answer-actions.ts";
import { chooseVoice, handleVoiceReply, voiceAction } from "./core/voice.ts";
import { MENU, TOOLS, keyboard, navigate, rows, show } from "./core/ui.ts";
import { GUIDE_BUTTON } from "./core/menu.ts";
import { doneTask, profile, saveTasks, scheduleRealTimer, setReminder } from "./core/life.ts";
import { doc, media } from "./core/media.ts";
import { parseVideoRequest } from "../_shared/video-link.ts";
import { parseBankMessage } from "../_shared/finance-assistant.ts";
import { proposeReceipt } from "../_shared/receipt.ts";
import { continueOrKeep, isContinueRequest } from "../_shared/continuing.ts";
import { parseNaturalReminder } from "../_shared/natural-reminder.ts";
import { handleVideo } from "./core/video.ts";
import type { TgMessage, TgUpdate } from "../_shared/telegram.ts";
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const life = (from?: TgMessage["from"]) => ({ db, tg, send, actorName: [from?.first_name, from?.last_name].filter(Boolean).join(" ").slice(0, 60) });

async function callbacks(c: NonNullable<TgUpdate["callback_query"]>, update: number) {
  if (!c.message) return;
  const id = c.from.id,
    chat = c.message.chat.id,
    a = c.data || "";
  // The gateway already answered the callback query; a second answer always fails.
  // Short game buttons (fg:*) are handled before any generic markup removal.
  if (a.startsWith("fg:")) {
    await handleFunCallback(id, chat, a, c.message.message_id, update);
    return;
  }
  // Keep life-action buttons until the original list is edited with fresh state.
  if (await handleLifeCallback(life(c.from), id, chat, a, c.message.message_id)) return;
  try {
    await tg("editMessageReplyMarkup", {
      chat_id: chat,
      message_id: c.message.message_id,
    });
  } catch {}
  const ansAction = parseAnswerAction(a);
  if (ansAction) return transformAnswer(id, chat, update, ansAction.mode, ansAction.originalUpdate);
  if (a === "act:md") return exportMd(id, chat);
  if (a.startsWith("retry:")) return retry(id, chat, update);
  if (a.startsWith("voice:")) {
    const old = a.split(":")[2],
      act = old === "tasks" ? "execute" : old;
    return voiceAction(id, chat, act, update);
  }
  if (a === "v6:stats") return stats(id, chat);
  const maps: Record<string, string> = {
    "nav:home": "home",
    "nav:tools": "tools",
    "nav:settings": "settings",
    "nav:admin": "admin",
    "admin:users": "users",
    "admin:model": "models",
    "admin:quota": "quota",
    "nav:privacy": "privacy",
    "nav:tones": "tones",
    "nav:length": "length",
    "nav:language": "language",
  };
  if (maps[a]) {
    if (maps[a] === "home") await save(id, { pending_tool: "chat" });
    return show(id, chat, maps[a]);
  }
  if (a.startsWith("tool:")) {
    const tool = a.slice(5);
    if (Object.hasOwn(TOOLS, tool)) {
      await save(id, { pending_tool: tool });
      return show(id, chat, "tools");
    }
  }
  return show(id, chat, "home");
}

/**
 * Photos and files pick their tool from the caption (or from a text reply to
 * the file): «این هزینه رو ثبت کن» → receipt, «متنش رو بنویس» → OCR,
 * «ترجمه کن» → translate … An explicitly chosen compatible tool still wins.
 */
async function mediaMessage(m: TgMessage, update: number, p: Pref) {
  const d = doc(m), med = media(m);
  if (m.document && !d && med?.type !== "pdf")
    return send(m.chat.id, "📎 فعلاً عکس، PDF، DOCX، XLSX، MD، TXT و CSV رو می‌خونم. 😁");
  const kind = m.photo ? "photo" : med?.type === "pdf" ? "pdf" : "office";
  return startWork(m, update, mediaTool(kind, m.caption || "", p.pending_tool), (m.caption || "").trim(), null, { p });
}

async function message(original: TgMessage, update: number) {
  let m = original;
  const id = m.from.id,
    chat = m.chat.id,
    p = await pref(id);
  let text = (m.text || "").trim();
  // Resolve the per-user AI context at most once per update: the intent
  // classifier, reminder/task parsing and work execution all share it.
  let cachedAi: UserAiContext | undefined;
  const getAi = async () => (cachedAi ??= await userCfg(id));
  if (await handleVoiceReply(m, update)) return;
  // Pending edit flows (inbox item / visible memory) own the next text message.
  if (text && (p.pending_tool === "inbox_edit" || p.pending_tool === "memory_edit")) {
    if (await handleLifeMessage(life(m.from), id, chat, text, update)) return;
  }
  // A text reply to a photo or file works on that file, with the text as its caption.
  const replied = m.reply_to_message;
  if (text && !text.startsWith("/") && !SPEAK.test(text) && (replied?.photo?.length || replied?.document))
    m = { ...m, text: "", caption: text, photo: replied.photo || null, document: replied.document || null, reply_to_message: null };
  if (m.photo || m.document) return mediaMessage(m, update, p);
  // Pasted/forwarded bank SMS: a debit becomes a confirmed expense draft; a deposit is not an expense.
  if (text && !text.startsWith("/")) {
    const bank = parseBankMessage(text);
    if (bank) {
      if (bank.kind === "income") return send(chat, "💰 این پیام واریز به حسابت است؛ به‌عنوان هزینه ثبتش نمی‌کنم.");
      return proposeReceipt(life(m.from), id, chat, { description: bank.description, amount: bank.amount }, "پیام بانکی");
    }
  }
  // Forwarded text: show an editable inbox draft; nothing is saved before confirmation.
  if (text && !text.startsWith("/") && (m.forward_origin || m.forward_date || m.forward_from)) {
    if (await proposeInboxFromText(life(m.from), id, chat, text, "forward", { sourceMessageId: m.message_id })) return;
  }
  // «نکسا، اینو یادم باشه» as a reply remembers the replied message as a fact.
  if (text && REMEMBER_THIS.test(text)) {
    const remembered = (m.reply_to_message?.text || m.reply_to_message?.caption || "").trim();
    if (remembered) {
      text = `نکسا، اینو یادم باشه: ${remembered.slice(0, 300)}`;
      m = { ...m, text, reply_to_message: null };
    }
  }
  const persona = text ? detectPersonaCommand(text) : null;
  if (persona) {
    await save(id, { tone: persona.tone });
    return send(chat, personaAppliedMessage(persona));
  }
  if (/^\/help(?:@\w+)?$/.test(text)) {
    await save(id, { pending_tool: "chat" });
    return show(id, chat, "guide");
  }
  if (/^\/(start|menu)(?:@\w+)?$/.test(text)) {
    await save(id, { pending_tool: "chat" });
    return show(id, chat, "home");
  }
  if (/^\/tools(?:@\w+)?$/.test(text)) return show(id, chat, "tools");
  if (/^\/(?:life|today)(?:@\w+)?$/.test(text)) return show(id, chat, "life");
  if (/^\/settings(?:@\w+)?$/.test(text)) return show(id, chat, "settings");
  if (/^\/admin(?:@\w+)?$/.test(text))
    return admin(id)
      ? show(id, chat, "admin")
      : send(chat, "🔒 این بخش مخصوص مدیر باته. 😉");
  const broadcastCmd = /^\/broadcast(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (broadcastCmd) {
    if (!admin(id)) return send(chat, "🔒 این بخش مخصوص مدیر باته. 😉");
    return broadcast(id, chat, broadcastCmd[1] || "");
  }
  if (/^\/(stats|model)(?:@\w+)?$/.test(text))
    return admin(id)
      ? text.startsWith("/stats")
        ? stats(id, chat)
        : show(id, chat, "models")
      : send(chat, "🔒 این بخش مخصوص مدیر باته. 😉");
  if (EXPORT_ALL.test(text)) return exportAll(id, chat);
  if (/^\/md(?:@\w+)?$/.test(text)) return exportMd(id, chat);
  if (/^\/profile(?:@\w+)?$/.test(text)) return profile(id, chat);
  if (/^\/repo(?:@\w+)?$/.test(text)) {
    await save(id, { pending_tool: "repo" });
    return send(chat, "💻 لینک مخزن عمومی GitHub رو بفرست؛ مثلاً https://github.com/owner/repo");
  }
  if (/^\/docs(?:@\w+)?$/.test(text)) {
    await save(id, { pending_tool: "documents" });
    return send(chat, "📄 فایل PDF، Word، Excel، Markdown یا CSV رو بفرست؛ اگه سؤال خاصی داری توی کپشن بنویس.");
  }
  if (/^\/web(?:@\w+)?$/.test(text)) {
    await save(id, { pending_tool: "web" });
    return send(chat, "🌐 چی رو آنلاین بگردم؟ سؤالت رو بنویس.");
  }
  if (/^\/receipt(?:@\w+)?$/.test(text)) {
    await save(id, { pending_tool: "receipt" });
    return send(chat, "🧾 عکس رسید یا فاکتور رو بفرست؛ مبلغش رو می‌خونم و قبل از ثبت ازت تأیید می‌گیرم.");
  }
  if (/^\/dashboard(?:@\w+)?$/.test(text))
    return send(chat, WEBAPP_URL ? "📊 داشبورد از دکمه‌ی «📊 داشبورد» صفحه‌ی خانه باز می‌شه." : "📊 داشبورد هنوز توسط مدیر فعال نشده.", "home", id);
  if (/^\/cancel(?:@\w+)?$/.test(text))
    return navigate(id, chat, "❌ انصراف", p);
  if (/^\/reset(?:@\w+)?$/.test(text)) return show(id, chat, "reset");
  if (/^\/retry(?:\s|@|$)/.test(text)) return retry(id, chat, update);
  if (SPEAK.test(text)) {
    const replied = m.reply_to_message;
    return speak(id, chat, update, replied?.from?.is_bot ? replied.text || replied.caption || "" : "");
  }
  if (
    /^\/(transcribe|voice_summary|voice_translate|voice_execute|voice_tasks)(?:\s|@|$)/.test(
      text,
    )
  ) {
    const key = text.match(
        /^\/(transcribe|voice_summary|voice_translate|voice_execute|voice_tasks)/,
      )?.[1],
      act = ({
        transcribe: "transcribe",
        voice_summary: "summarize",
        voice_translate: "translate",
        voice_execute: "execute",
        voice_tasks: "execute",
      } as Record<string, string>)[key || "transcribe"];
    return voiceAction(id, chat, act, update);
  }
  const funTap = ({
    "🔮 طالع": "horoscope",
    "🧠 تست هوش": "trivia",
    "📖 داستان": "story",
    "😂 جوک": "joke",
    "🔥 روست": "roast",
  } as Record<string, string>)[text];
  if (funTap) return startWork(m, update, funTap, "", null, { p });
  const gameTap: Record<string, GameKind> = {
    "🎯 حدس کلمه": "word",
    "🎬 حدس فیلم": "movie",
    "❓ ۲۱ سؤال": "twenty",
  };
  if (gameTap[text]) return startFunGame(id, chat, gameTap[text], update);
  const typedGame = detectFunGame(text);
  if (typedGame) return startFunGame(id, chat, typedGame, update);
  if (await navigate(id, chat, text, p)) return;
  // «بعدی» / «ادامه بده»: continue the previous answer of this chat, in voice or
  // text conversations. Other pending modes and commands keep their own meaning.
  if (text && p.pending_tool === "chat" && isContinueRequest(text)) {
    const continued = await continueOrKeep(db, id, text, chat);
    if (continued !== text) {
      if (!(await charge(id, chat, update))) return;
      return startWork(m, update, "chat", continued, null, { p, userAi: cachedAi });
    }
  }
  // YouTube / TikTok / Instagram links: download within Telegram's 50 MB limit and deliver the file.
  const videoRequest = parseVideoRequest((m.caption || text).trim());
  if (videoRequest) return handleVideo(id, chat, update, videoRequest);
  // Persian-digit input is the norm here; «انجام شد ۳» must work like «انجام شد 3».
  const doneM = /^انجام\s*شد\s*([۰-۹\d]{1,2})$/u.exec(text);
  if (doneM) return doneTask(id, chat, Number(normalizeTimerDigits(doneM[1])));
  if (p.pending_tool === "remind" && text) {
    const timer = parseTimerRequest(text);
    if (timer) return scheduleRealTimer(id, chat, timer, update);
    if (/(?:تایمر|زمان[‌\s-]*سنج|timer)/iu.test(text)) return send(chat, "⏰ مدت تایمر رو واضح بگو؛ مثلاً «تایمر ۷ دقیقه بذار». تایمرِ بدون مدت ثبت نمی‌کنم.");
    if (!(await charge(id, chat, update))) return;
    return setReminder(id, chat, text, update, await getAi());
  }
  if (p.pending_tool === "tasks" && text) {
    if (await handleLifeMessage(life(m.from), id, chat, text, update)) return;
    if (!(await charge(id, chat, update))) return;
    return saveTasks(id, chat, text, update, await getAi());
  }
  // «💸 ثبت خرج» pending mode: every line is an expense, no category word needed.
  // Reports and other life commands still work (handleLifeMessage runs first).
  if (p.pending_tool === "expenses" && text) {
    if (await handleLifeMessage(life(m.from), id, chat, text, update)) return;
    if (await recordExpenses(life(m.from), id, chat, text, update, { permissive: true })) return;
    return send(chat, "💸 هر خط یکی بنویس حاجی؛ مثلاً «میوه ۹۰۰ هزار تومان» یا «قبض دو میلیون تومان». با /cancel منصرف شو.");
  }
  if (await adminInput(id, chat, text)) return;
  const directTimer = parseTimerRequest(text);
  if (directTimer) return scheduleRealTimer(id, chat, directTimer, update);
  // Deterministic recurring reminders («هر پنجشنبه ساعت ۹ …») skip the intent classifier.
  if (text && parseNaturalReminder(text)) {
    if (!(await charge(id, chat, update))) return;
    return setReminder(id, chat, text, update, await getAi());
  }
  if (/(?:تایمر|زمان[‌\s-]*سنج|timer)/iu.test(text) &&
      /(?:بذار|بگذار|بزن|تنظیم\s*کن|ست\s*کن|شروع\s*کن|set|start)/iu.test(text) &&
      !/(?:چرا|چطور|کار\s*نمی[‌\s]*کن|\?|؟)/iu.test(text))
    return send(chat, "⏰ مدت تایمر رو دقیق بگو؛ مثلاً «تایمر ۷ دقیقه بذار». چیزی ثبت نکردم.");
  if (await handleLifeMessage(life(m.from), id, chat, (m.caption || text).trim(), update)) return;
  const exact = calculateExact(text);
  if (exact) return send(chat, exact);
  // Reply-translate shortcut: «ترجمه» on any replied text.
  if (REPLY_TRANSLATE.test(text) && (m.reply_to_message?.text || m.reply_to_message?.caption))
    return startWork(m, update, "translate", "این متن را ترجمه کن.", null, { p });
  // A gateway-selected intent is validated against this local allowlist.
  const safeTools = new Set(["remind", "tasks", "web", "repo", "summarize", "translate", "rewrite", "calc", "email", "ideas", "expenses", "shopping", "briefing", "receipt", "joke", "story", "horoscope", "trivia", "roast", "archive"]);
  const requestText = (m.caption || text).trim();
  // File-only tools don't block understanding a typed request in the meantime.
  const inferred: string = (p.pending_tool === "chat" || ["documents", "image", "ocr", "receipt"].includes(p.pending_tool)) && requestText
    ? m.saeed_auto_tool && safeTools.has(m.saeed_auto_tool)
      ? m.saeed_auto_tool
      : await (async () => {
          const userAi = await getAi();
          return selectToolIntent(requestText, userAi.config, userAi.keys);
        })()
    : "chat";
  if (inferred === "archive") {
    await archiveSearch(life(m.from), id, chat, requestText);
    return;
  }
  if (inferred === "remind") {
    const timer = parseTimerRequest(requestText);
    if (timer) return scheduleRealTimer(id, chat, timer, update);
    if (!(await charge(id, chat, update))) return;
    return setReminder(id, chat, requestText, update, await getAi());
  }
  if (inferred === "tasks") {
    if (!(await charge(id, chat, update))) return;
    return saveTasks(id, chat, requestText, update, await getAi());
  }
  // «رسید رو ثبت کن» without a photo: remember the intent, the next photo is the receipt.
  if (inferred === "receipt" || (inferred === "expenses" && ASKS_FOR_RECEIPT.test(requestText))) {
    await save(id, { pending_tool: "receipt" });
    return send(chat, "🧾 عکس رسید یا فاکتور رو بفرست؛ مبلغش رو می‌خونم و قبل از ثبت ازت تأیید می‌گیرم.");
  }
  // Fun tools straight from text: «یه جوک بگو», «فال امروزم چیه», «یه معما بپرس» …
  if (["joke", "story", "horoscope", "trivia", "roast"].includes(inferred))
    return startWork(m, update, inferred, requestText, null, { p });
  if (["expenses", "shopping", "briefing"].includes(inferred)) {
    if (await handleLifeMessage(life(m.from), id, chat, requestText, update)) return;
    if (inferred === "expenses") {
      // A fuzzy expense intent: arm the pending mode, the next message is the list.
      await setPendingExpenses(life(m.from), id, true);
      return send(chat, "💸 بفرست حاجی؛ هر خط یکی — مثلاً «خرید میوه ۹۰۰ هزار تومان». چند خطی هم می‌تونه باشه؛ همه رو با هم ثبت می‌کنم. با /cancel منصرف شو.");
    }
    return send(chat, inferred === "shopping"
      ? "🛒 برای اضافه‌کردن به لیست خرید این‌جوری بنویس:\n«به لیست خرید اضافه کن شیر، نون، تخم‌مرغ»\nدیدن لیست: «لیست خرید» · اشتراک با خانواده: «اشتراک لیست خرید»"
      : "☀️ صبح‌نامه: «صبح‌نامه روشن» یا «صبح‌نامه خاموش»\nشهرت رو هم با «شهر من اصفهان» تنظیم کن تا هوای درست رو بگم.");
  }
  // Exact arithmetic already ran above; anything else (word problems, units,
  // formulas) goes to the model's step-by-step calculator instead of a refusal.
  if (inferred === "calc") return startWork(m, update, "calc", requestText, null, { p });
  if (inferred === "repo") {
    const link = requestText.match(/https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\.git)?\/?/i);
    if (link) return startWork(m, update, "repo", link[0], null, { p });
  }
  if (m.voice || m.audio) return chooseVoice(m, update, p);
  const input = (m.caption || text).trim(),
    isRepo = /^https:\/\/github\.com\/[\w-]+\/[\w.-]+(?:\.git)?\/?$/.test(
      input,
    );
  let tool = inferred !== "chat"
    ? inferred
    : isRepo
      ? "repo"
      : p.pending_tool;
  // File-only tools never leave the bot «waiting»: a plain text meanwhile is
  // just a message, and the next photo/file still picks its tool by itself.
  if (["documents", "image", "ocr", "receipt"].includes(tool)) {
    await save(id, { pending_tool: "chat" });
    tool = "chat";
  }
  if (tool === "repo" && !isRepo)
    return send(chat, "💻 لینک اصلی مخزن عمومی GitHub رو بفرست.");
  if (!input)
    return send(chat, "😊 پیام یا فایل موردنظر رو بفرست.");
  await startWork(m, update, tool, input, null, { p, userAi: cachedAi });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET" && url.searchParams.has("health"))
    return reply({
      version: APP_VERSION,
      configured: ready(),
      tone_modes: true,
      fun_pack: true,
      reminders: true,
      tasks: true,
      v9_recurring: true,
      v9_briefings: true,
      v9_market_weather: true,
      v9_tasks_append: true,
      v9_callback_refresh: true,
      v9_voice_auto: true,
      profile: true,
      calculator: true,
      email_draft: true,
      auto_sweep: true,
      reply_keyboard_only: true,
      inline_task_shopping_actions: true,
      documents: true,
      voice: true,
      github: true,
      video_download: true,
      v10_shared_engine: true,
      v10_rich_text: true,
      v10_pdf: true,
      v10_receipts: true,
      v10_memories: true,
      v10_watchers: true,
      v10_shared_shopping: true,
      v10_voice_out: true,
      v10_timezones: true,
      v10_9_stage_timings: true,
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
      v10_9_progressive_replies: true,
    });
  // Diagnostics are privileged: they require the same secret as Telegram updates.
  if (req.method === "GET" && url.searchParams.has("selftest")) {
    if (!ready() || !equal(req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", await hook()))
      return reply({ ok: false }, 401);
    return reply({
      version: APP_VERSION,
      fun_menu:
        rows("fun", false).flat().length === 10 &&
        rows("fun", false).flat().includes("🔮 طالع") &&
        rows("fun", false).flat().includes("🎯 حدس کلمه") &&
        rows("fun", false).flat().includes("🎬 حدس فیلم") &&
        rows("fun", false).flat().includes("❓ ۲۱ سؤال"),
      tools_has_guide: rows("tools", false).flat().includes(GUIDE_BUTTON),
      tools_has_fun: rows("tools", false).flat().includes("🎉 سرگرمی"),
      tools_has_profile: rows("tools", false).flat().includes("📋 پروفایل من"),
      all_pages_reply: Object.keys(MENU).every(
        (page) => !!keyboard(page, false).keyboard,
      ),
      home_buttons: rows("home", false).flat(),
      home_minimal: rows("home", false).flat().length === 4,
      life_page: rows("life", false).flat().includes("🛒 لیست خرید"),
      guide_page: rows("guide", false).flat().includes("🧰 ابزارها"),
      tone_in_settings: rows("settings", false).flat().includes("🎭 لحن"),
      md_in_tools: rows("tools", false).flat().includes("📄 خروجی MD"),
      admin_hidden:
        !rows("home", false).flat().includes("🛡 مدیریت") &&
        !rows("settings", false).flat().includes("🛡 مدیریت"),
      admin_in_settings: rows("settings", true).flat().includes("🛡 مدیریت"),
      voice_actions_slash:
        rows("voice", false)
          .flat()
          .filter((x) => x.startsWith("/")).length === 4,
      dashboard_configured: !!WEBAPP_URL,
      no_inline_markup: true,
    });
  }
  if (req.method !== "POST") return new Response("Not found", { status: 404 });
  if (!ready()) return new Response("Unavailable", { status: 503 });
  if (
    !equal(
      req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "",
      await hook(),
    )
  )
    return new Response("Unauthorized", { status: 401 });
  let update;
  try {
    const raw = await req.text();
    if (raw.length > 128000) throw Error();
    update = JSON.parse(raw);
    if (!Number.isSafeInteger(update.update_id)) throw Error();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const c = update.callback_query,
    m = update.message,
    user = c?.from || m?.from,
    chat = c?.message?.chat || m?.chat;
  if (!user?.id || !chat?.id) return reply({ ok: true, ignored: true });
  const verdict = await checkAccess(db, ACCESS, user.id, chat);
  if (verdict !== "allowed") {
    // An unresolvable check is not a refusal: dropping the update in silence is
    // what made a transient database error look like the bot ignoring the user.
    if (verdict === "unknown")
      EdgeRuntime.waitUntil(
        send(chat.id, "⚠️ نتونستم دسترسیت رو بررسی کنم؛ چند لحظه بعد دوباره پیامت رو بفرست.").catch(() => {}),
      );
    return reply({ ok: true, ignored: true });
  }
  EdgeRuntime.waitUntil(
    (async () => {
      let ok = true;
      try {
        if (c) await callbacks(c, update.update_id);
        else if (m) await message(m, update.update_id);
      } catch (e) {
        ok = false;
        console.error("ROUTER", String(e).slice(0, 100));
        // Nothing was processed: say so instead of pointing at /start, which
        // would leave the user believing their message was handled.
        try {
          await send(
            chat.id,
            c
              ? "⚠️ این دکمه عمل نکرد؛ دوباره بزن."
              : failMessage(e) + "\n\nپیامت پردازش نشد؛ دوباره بفرستش.",
          );
        } catch {}
      }
      if (m) {
        const chosen = takeFinalReaction(update.update_id);
        await react(tg, chat.id, m.message_id, ok ? (chosen || "👍") : REACTION_ERROR);
      }
    })(),
  );
  return reply({ ok: true });
});
