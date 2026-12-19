/** Search only content this bot received and is allowed to keep for this user:
 *  saved notes/tasks/reminders/expenses/memories/shopping/watchers and the
 *  short 15-minute chat window. Never claims access to Telegram history. */
import { type LifeContext } from "./life-context.ts";
import { faDigits } from "./format.ts";
import { formatLocal, userTimeZone } from "./timezone.ts";

export type SearchKind = "note" | "task" | "reminder" | "expense" | "memory" | "shopping" | "watcher" | "message";
export type SearchHit = { kind: SearchKind; id: number; title: string; body: string; date: string; score: number };

const KIND_LABEL: Record<SearchKind, string> = {
  note: "📝 یادداشت",
  task: "✅ کار",
  reminder: "⏰ یادآور",
  expense: "💰 خرج",
  memory: "🧠 حافظه",
  shopping: "🛒 خرید",
  watcher: "🔔 هشدار",
  message: "💬 پیام",
};

const STOP = new Set([
  "پیدا", "کن", "کنی", "کنم", "بگرد", "جستجو", "جست‌وجو", "سرچ", "رو", "را", "از", "به", "در", "برای",
  "یه", "یک", "اون", "این", "که", "و", "یا", "هم", "هفته", "پیش", "دیروز", "امروز", "ماه", "قبلی", "قدیمی",
  "فایل", "پیام", "یادداشت", "چی", "کدوم", "کجاست", "میخوام", "می‌خوام", "the", "find", "search", "file",
]);

export function searchTerms(query: string): string[] {
  const norm = String(query || "").replace(/[\u200c\u200f\u200e]/g, " ").replace(/[^\p{L}\p{N}\s]/gu, " ").toLowerCase();
  const words = norm.split(/\s+/).map((w) => w.trim()).filter((w) => w.length >= 2 && !STOP.has(w));
  return [...new Set(words)];
}

const textOf = (v: unknown) => String(v ?? "");

function matches(text: string, terms: string[], raw: string): number {
  if (!terms.length) return raw && text.includes(raw) ? 1 : 0;
  const low = text.toLowerCase();
  return terms.reduce((n, term) => n + (low.includes(term) ? 1 : 0), 0);
}

type Candidate = { kind: SearchKind; id: number; title: string; body: string; date: string };

function rank(candidates: Candidate[], query: string): SearchHit[] {
  const terms = searchTerms(query);
  const raw = String(query || "").toLowerCase().replace(/[\u200c\u200f\u200e]/g, " ").trim();
  return candidates
    .map((c) => ({ ...c, score: matches(`${c.title} ${c.body}`, terms, raw) }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || b.date.localeCompare(a.date))
    .slice(0, 8);
}

/** Read only the user's own retained rows. Missing optional tables are ignored. */
export async function searchRetained(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  query: string,
): Promise<SearchHit[]> {
  const out: Candidate[] = [];
  const read = async (table: string, cols: string, map: (row: Record<string, unknown>) => Candidate) => {
    try {
      const { data, error } = await db.from(table).select(cols).eq("telegram_user_id", id)
        .order("id", { ascending: false }).limit(200);
      if (error) {
        console.error("ARCHIVE_READ", table, error.code);
        return;
      }
      for (const row of (data || []) as Array<Record<string, unknown>>) out.push(map(row));
    } catch (e) {
      console.error("ARCHIVE_READ", table, String(e).slice(0, 60));
    }
  };
  await Promise.all([
    read("saeed_ai_notes", "id,body,source_kind,source_ref,message_ref,created_at", (r) => ({
      kind: "note", id: Number(r.id), title: textOf(r.body).split("\n")[0].slice(0, 70),
      body: textOf(r.body).slice(0, 800), date: textOf(r.created_at),
    })),
    read("saeed_ai_tasks", "id,task,done,due_at,created_at", (r) => ({
      kind: "task", id: Number(r.id), title: textOf(r.task).slice(0, 70),
      body: `${r.done ? "انجام‌شده" : "باز"}${r.due_at ? ` — موعد: ${textOf(r.due_at)}` : ""}`,
      date: textOf(r.created_at),
    })),
    read("saeed_ai_reminders", "id,note,remind_at,created_at", (r) => ({
      kind: "reminder", id: Number(r.id), title: textOf(r.note).slice(0, 70),
      body: `زمان: ${textOf(r.remind_at)}`, date: textOf(r.created_at),
    })),
    read("saeed_ai_expenses", "id,description,amount_toman,created_at", (r) => ({
      kind: "expense", id: Number(r.id), title: textOf(r.description).slice(0, 70),
      body: `${Number(r.amount_toman).toLocaleString("fa-IR")} تومان`, date: textOf(r.created_at),
    })),
    read("saeed_ai_memories", "id,fact,source_kind,created_at", (r) => ({
      kind: "memory", id: Number(r.id), title: textOf(r.fact).slice(0, 70),
      body: r.source_kind === "explicit" ? "ثبت صریح" : r.source_kind === "auto" ? "ثبت خودکار" : "منبع نامعلوم (ثبت نشده)",
      date: textOf(r.created_at),
    })),
    read("saeed_ai_shopping", "id,item,done,created_at", (r) => ({
      kind: "shopping", id: Number(r.id), title: textOf(r.item).slice(0, 70),
      body: r.done ? "خریده‌شده" : "باز", date: textOf(r.created_at),
    })),
    read("saeed_ai_watchers", "id,note,active,created_at", (r) => ({
      kind: "watcher", id: Number(r.id), title: textOf(r.note).slice(0, 70),
      body: r.active ? "فعال" : "غیرفعال", date: textOf(r.created_at),
    })),
    read("telegram_chat_messages", "id,role,body,created_at", (r) => ({
      kind: "message", id: Number(r.id), title: (r.role === "model" ? "پاسخ بات: " : "پیام خودت: ") + textOf(r.body).slice(0, 60),
      body: textOf(r.body).slice(0, 800), date: textOf(r.created_at),
    })),
  ]);
  return rank(out, query);
}

export function formatSearchResults(query: string, hits: SearchHit[], tz = "Asia/Tehran") {
  if (!hits.length) {
    return `🔎 برای «${String(query).slice(0, 80)}» چیزی توی محتوای ذخیره‌شده‌ات پیدا نکردم.\n` +
      "فقط یادداشت‌ها، کارها، یادآورها، خرج‌ها، حافظه‌ها و پیام‌های کوتاه‌مدتِ خودت رو می‌گردم؛ به کل تاریخچهٔ تلگرام دسترسی ندارم. " +
      "فایل‌ها هم ماندگار نمی‌شن مگه اینکه به‌صورت یادداشت ذخیره‌شون کرده باشی.";
  }
  const lines = hits.slice(0, 5).map((h, i) => {
    const date = h.date ? formatLocal(new Date(h.date), tz) : "تاریخ ثبت نشده";
    const preview = h.body && h.body !== h.title ? `\n   ${h.body.slice(0, 120).replace(/\n/g, " ")}` : "";
    return `${faDigits(i + 1)}) ${KIND_LABEL[h.kind]} — ${h.title}\n   📅 ${date}${preview}`;
  });
  return `🔎 ${faDigits(Math.min(hits.length, 5))} نتیجهٔ محتمل برای «${String(query).slice(0, 80)}»:\n\n` + lines.join("\n\n") +
    "\n\nیکی رو انتخاب کن تا جزئیاتش رو ببینی. فقط در محتوایی گشتم که بات برای خودت نگه داشته.";
}

export function searchKeyboard(hits: SearchHit[]) {
  const rows = hits.slice(0, 5).map((h, i) => [{
    text: `🔎 نمایش ${faDigits(i + 1)}`,
    callback_data: `find:open:${h.kind}:${h.id}`,
  }]);
  return rows.length ? { inline_keyboard: rows } : undefined;
}

export async function archiveSearch(c: LifeContext, id: number, chat: number, query: string) {
  const tz = await userTimeZone(c.db, id);
  const hits = await searchRetained(c.db, id, query);
  await c.tg("sendMessage", {
    chat_id: chat,
    text: formatSearchResults(query, hits, tz),
    ...(searchKeyboard(hits) ? { reply_markup: searchKeyboard(hits) } : {}),
  });
}

const OPEN_TABLE: Record<SearchKind, { table: string; cols: string }> = {
  note: { table: "saeed_ai_notes", cols: "id,body,source_kind,source_ref,message_ref,created_at" },
  task: { table: "saeed_ai_tasks", cols: "id,task,done,due_at,created_at" },
  reminder: { table: "saeed_ai_reminders", cols: "id,note,remind_at,repeat_rule,created_at" },
  expense: { table: "saeed_ai_expenses", cols: "id,description,amount_toman,created_at" },
  memory: { table: "saeed_ai_memories", cols: "id,fact,source_kind,created_at" },
  shopping: { table: "saeed_ai_shopping", cols: "id,item,done,created_at" },
  watcher: { table: "saeed_ai_watchers", cols: "id,note,active,created_at" },
  message: { table: "telegram_chat_messages", cols: "id,role,body,created_at" },
};

/** A stored reference to the user's own Telegram message: tg:<chat_id>:<message_id>. */
export function parseTelegramRef(ref: unknown): { chatId: number; messageId: number } | null {
  const m = /^tg:(-?\d{1,20}):(\d{1,20})$/.exec(String(ref ?? "").trim());
  if (!m) return null;
  const chatId = Number(m[1]), messageId = Number(m[2]);
  if (!Number.isSafeInteger(chatId) || chatId === 0 || !Number.isSafeInteger(messageId) || messageId <= 0) return null;
  return { chatId, messageId };
}

export async function openSearchHit(c: LifeContext, id: number, chat: number, kind: SearchKind, key: number) {
  const spec = OPEN_TABLE[kind];
  if (!spec) return;
  const { data, error } = await c.db.from(spec.table).select(spec.cols)
    .eq("id", key).eq("telegram_user_id", id).maybeSingle();
  if (error) throw Error("ARCHIVE_OPEN");
  if (!data) {
    await c.send(chat, "این مورد دیگه توی محتوای ذخیره‌شده‌ات نیست (شاید حذف شده یا پیام کوتاه‌مدت منقضی شده).");
    return;
  }
  const tz = await userTimeZone(c.db, id);
  const date = data.created_at ? formatLocal(new Date(data.created_at), tz) : "تاریخ ثبت نشده";
  // If this note points at the user's own Telegram message/file, open that exact
  // message by copying it back to this chat. Never guess or fabricate a link.
  if (kind === "note") {
    const ref = parseTelegramRef(data.message_ref) || parseTelegramRef(data.source_ref);
    if (ref && ref.chatId === chat) {
      try {
        await c.tg("copyMessage", { chat_id: chat, from_chat_id: chat, message_id: ref.messageId });
      } catch (e) {
        console.error("ARCHIVE_OPEN_REF", String(e).slice(0, 60));
        await c.send(chat, "⚠️ پیام/فایل اصلی این یادداشت دیگه در تلگرام در دسترس نیست؛ فقط متن ذخیره‌شده موجوده:\n📅 " + date + "\n\n" + textOf(data.body).slice(0, 3000));
        return;
      }
      // Show the saved note text too, so the user can read it without opening media.
      await c.send(chat, `📝 یادداشت (پیام اصلی هم بالا باز شد)\n📅 ${date}\n\n${textOf(data.body).slice(0, 3000)}`);
      return;
    }
  }
  let title = KIND_LABEL[kind];
  let body = "";
  if (kind === "note") { title = "📝 یادداشت"; body = textOf(data.body); }
  else if (kind === "task") { title = "✅ کار"; body = `${data.task}\nوضعیت: ${data.done ? "انجام‌شده" : "باز"}${data.due_at ? `\nموعد: ${formatLocal(new Date(data.due_at), tz)}` : ""}`; }
  else if (kind === "reminder") { title = "⏰ یادآور"; body = `${data.note}\nزمان: ${formatLocal(new Date(data.remind_at), tz)}`; }
  else if (kind === "expense") { title = "💰 خرج"; body = `${data.description} — ${Number(data.amount_toman).toLocaleString("fa-IR")} تومان`; }
  else if (kind === "memory") { title = "🧠 حافظه"; body = `${data.fact}\nمنبع: ${data.source_kind === "explicit" ? "ثبت صریح خودت" : data.source_kind === "auto" ? "ثبت خودکار" : "منبع نامعلوم (ثبت نشده)"}`; }
  else if (kind === "shopping") { title = "🛒 خرید"; body = `${data.item} (${data.done ? "خریده‌شده" : "باز"})`; }
  else if (kind === "watcher") { title = "🔔 هشدار"; body = `${data.note} (${data.active ? "فعال" : "غیرفعال"})`; }
  else if (kind === "message") {
    title = data.role === "model" ? "💬 پاسخ بات" : "💬 پیام خودت";
    body = textOf(data.body);
  }
  const tail = "\n\n(مرجع معتبر پیام یا فایل اصلی برای این مورد ذخیره نشده؛ فقط همین متن ذخیره‌شده موجوده.)";
  await c.send(chat, `${title}\n📅 ${date}\n\n${body.slice(0, 3500)}${tail}`);
}
