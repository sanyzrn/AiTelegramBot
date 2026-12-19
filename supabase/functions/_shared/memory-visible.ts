/** Visible memory: track which saved memories were actually used, explain
 *  the source without inventing one, and edit/delete the same item.
 *  Auto-memory is opt-in and off by default; explicit memories are unchanged. */
import { type LifeContext } from "./life-context.ts";
import { cleanFact, loadMemoryRows, type MemoryRow } from "./life-memories.ts";
import { faDigits } from "./format.ts";

const STOP = new Set([
  "که", "این", "اون", "برای", "از", "به", "با", "را", "رو", "در", "و", "یا", "هم", "یه", "یک",
  "است", "هست", "بود", "شد", "میشه", "میشود", "دارم", "داره", "داری", "داشت", "من", "تو", "شما",
  "خودم", "خودت", "اسم", "چیه", "چی", "چرا", "چطور", "کجا", "کی", "چه", "the", "and", "for", "that", "this",
]);

export function normalizeWords(text: string): string[] {
  return String(text || "")
    .replace(/[\u200c\u200f\u200e]/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

/** Memories with real evidence in the answer itself (not just shared words with
 *  the question): full fact quoted, a distinctive new word from memory, or two
 *  new matching words. Prompt overlap alone is never proof of use. */
export function usedMemories(prompt: string, answer: string, rows: MemoryRow[]): MemoryRow[] {
  const promptWords = new Set(normalizeWords(prompt));
  const answerWords = new Set(normalizeWords(answer));
  const answerNorm = normalizeWords(answer).join(" ");
  const used: MemoryRow[] = [];
  for (const row of rows) {
    const words = normalizeWords(row.fact);
    if (!words.length) continue;
    const factNorm = words.join(" ");
    const fullFact = factNorm.length >= 6 && answerNorm.includes(factNorm);
    const matched = words.filter((w) => answerWords.has(w) || answerNorm.includes(w));
    const newMatches = matched.filter((w) => !promptWords.has(w));
    const distinctive = newMatches.some((w) => w.length >= 4);
    if (fullFact || distinctive || newMatches.length >= 2) used.push(row);
  }
  return used.slice(0, 5);
}

export function memorySourceText(row: Pick<MemoryRow, "source_kind" | "source_ref">): string {
  if (row.source_kind === "explicit") return "ثبت صریح خودت";
  if (row.source_kind === "auto") return "ثبت خودکار از گفتگوی قبلی";
  return "نامعلوم (منبع دقیقش ثبت نشده)";
}

/** Store (replace) the last memory-backed answer for this user/chat. */
export async function recordMemoryUse(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  chat: number,
  used: MemoryRow[],
  question: string,
): Promise<void> {
  try {
    const { error } = await db.from("saeed_ai_memory_uses").upsert({
      telegram_user_id: id,
      telegram_chat_id: chat,
      memory_ids: used.map((x) => x.id),
      question: String(question || "").slice(0, 2000),
      created_at: new Date().toISOString(),
    }, { onConflict: "telegram_user_id,telegram_chat_id" });
    if (error) console.error("MEMORY_USE_SAVE", error.code);
  } catch (e) {
    console.error("MEMORY_USE_SAVE", String(e).slice(0, 60));
  }
}

export async function whyMemory(c: LifeContext, id: number, chat: number) {
  const { data: use, error } = await c.db.from("saeed_ai_memory_uses")
    .select("memory_ids,question,created_at")
    .eq("telegram_user_id", id).eq("telegram_chat_id", chat).maybeSingle();
  if (error) throw Error("MEMORY_USE_READ");
  const ids: number[] = Array.isArray(use?.memory_ids)
    ? use.memory_ids.map((x: unknown) => Number(x)).filter((x: number) => Number.isSafeInteger(x) && x > 0)
    : [];
  if (!ids.length) {
    await c.send(chat, "🤔 برای پاسخ قبلی‌ام به حافظهٔ ذخیره‌شده‌ای تکیه نکردم؛ منبع مشخصی برای نشان‌دادن ندارم.");
    return;
  }
  const { data: rows, error: memoryError } = await c.db.from("saeed_ai_memories")
    .select("id,fact,source_kind,source_ref").eq("telegram_user_id", id).in("id", ids).limit(10);
  if (memoryError) throw Error("MEMORY_USE_ROWS");
  const items = (rows || []) as MemoryRow[];
  if (!items.length) {
    await c.send(chat, "🔎 موردی که بهش تکیه کرده بودم دیگه توی حافظه‌ت نیست؛ منبع دیگه‌ای هم ثبت نشده.");
    return;
  }
  const lines = items.map((x) =>
    `• «${x.fact}»\n  منبع: ${memorySourceText(x)}`
  );
  await c.tg("sendMessage", {
    chat_id: chat,
    text: "🧠 برای پاسخ قبلی به این مورد(ها) از حافظه‌ت تکیه کردم:\n" + lines.join("\n") +
      "\n\nمی‌تونی همون مورد رو اصلاح یا حذف کنی. اگه منبعش «ثبت نشده» باشه، یعنی اطلاعات دقیق‌تری از منبعش ندارم.",
    reply_markup: {
      inline_keyboard: items.slice(0, 5).map((x) => [
        { text: `✏️ اصلاح: ${String(x.fact).slice(0, 22)}`, callback_data: `mem:edit:${x.id}` },
        { text: "🗑 حذف", callback_data: `mem:delete:${x.id}` },
      ]),
    },
  });
}

/** Ask for the replacement text; the next message is captured by memory_edit. */
export async function startMemoryEdit(c: LifeContext, id: number, chat: number, key: number): Promise<boolean> {
  const { data, error } = await c.db.from("saeed_ai_memories")
    .select("id,fact").eq("id", key).eq("telegram_user_id", id).maybeSingle();
  if (error) throw Error("MEMORY_EDIT_READ");
  if (!data) {
    await c.send(chat, "این مورد حافظه پیدا نشد یا متعلق به تو نیست.");
    return false;
  }
  const { error: saveError } = await c.db.from("telegram_bot_preferences").upsert({
    telegram_user_id: id,
    pending_tool: "memory_edit",
    pending_ref: key,
    updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_user_id" });
  if (saveError) throw Error("MEMORY_EDIT_STATE");
  await c.send(chat, `✏️ متن جدید این مورد رو بفرست:\n«${data.fact}»\nبرای انصراف /cancel رو بزن.`);
  return true;
}

/** Consume the next text message for a pending memory edit. */
export async function handleMemoryEditInput(c: LifeContext, id: number, chat: number, text: string): Promise<boolean> {
  const { data: pref, error } = await c.db.from("telegram_bot_preferences")
    .select("pending_tool,pending_ref").eq("telegram_user_id", id).maybeSingle();
  if (error) throw Error("MEMORY_EDIT_PREF");
  if (pref?.pending_tool !== "memory_edit") return false;
  const key = Number(pref.pending_ref);
  const clear = () => c.db.from("telegram_bot_preferences").upsert({
    telegram_user_id: id, pending_tool: "chat", pending_ref: null, updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_user_id" });
  if (/^\/(?:cancel|لغو)$/iu.test(text.trim())) {
    await clear();
    await c.send(chat, "باشه، حافظه دست‌نخورده موند.");
    return true;
  }
  const fact = cleanFact(text);
  if (!fact) {
    await c.send(chat, "متن جدید باید بین ۳ تا ۳۰۰ کاراکتر باشه؛ دوباره بفرست یا /cancel رو بزن.");
    return true;
  }
  const { data, error: updateError } = await c.db.from("saeed_ai_memories")
    .update({ fact, source_kind: "explicit", updated_at: new Date().toISOString() })
    .eq("id", key).eq("telegram_user_id", id).select("id");
  if (updateError) throw Error("MEMORY_EDIT_SAVE");
  await clear();
  await c.send(chat, data?.length ? `✅ حافظه اصلاح شد: «${fact}»` : "این مورد حافظه پیدا نشد؛ چیزی تغییر نکرد.");
  return true;
}

/** Opt-in automatic memory command. Default is off for every user. */
export async function autoMemoryCommand(c: LifeContext, id: number, chat: number, msg: string): Promise<boolean> {
  const m = /^(?:[/]automemory(?:[ ]+(on|off))?|حافظه(?:‌|[ ])*خودکار(?:[ ]+(روشن|خاموش|فعال|غیرفعال))?)[ ]*$/iu.exec(msg.trim());
  if (!m) return false;
  const mode = (m[1] || m[2] || "").trim();
  if (!mode) {
    const { data, error } = await c.db.from("telegram_bot_preferences")
      .select("auto_memory_enabled").eq("telegram_user_id", id).maybeSingle();
    if (error) throw Error("AUTO_MEMORY_READ");
    const on = data?.auto_memory_enabled === true;
    await c.send(chat, `🧠 حافظهٔ خودکار ${on ? "روشنه" : "خاموشه (پیش‌فرض)"}.\nبرای تغییر بگو «حافظه خودکار روشن» یا «حافظه خودکار خاموش». حافظه‌های ثبت‌شده و «یادت باشه» دست نمی‌خورن.`);
    return true;
  }
  const enabled = /^(?:on|روشن|فعال)$/iu.test(mode);
  const { error } = await c.db.from("telegram_bot_preferences").upsert({
    telegram_user_id: id, auto_memory_enabled: enabled, updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_user_id" });
  if (error) throw Error("AUTO_MEMORY_SAVE");
  await c.send(chat, enabled
    ? "✅ حافظهٔ خودکار روشن شد؛ از این به بعد اسم‌ها و علاقه‌های مهم از گفتگو ذخیره می‌شن. با «چرا اینو گفتی؟» می‌تونی ببینی به کدوم مورد تکیه کردم."
    : "✅ حافظهٔ خودکار خاموش شد. حافظه‌های قبلی و ثبت صریح «یادت باشه» سر جاشون می‌مونن.");
  return true;
}

/** Small summary used in profile/memory list. */
export function memoryCountLine(count: number): string {
  return `🧠 ${faDigits(count)} مورد در حافظه`;
}
