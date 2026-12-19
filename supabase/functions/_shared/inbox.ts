/** Telegram inbox drafts: voice, photo and forwarded content become editable
 *  suggestions (note/task/reminder/expense). Nothing is saved before the user
 *  confirms; ambiguous dates/amounts are flagged, not guessed. Confirm/undo are
 *  idempotent and undo removes only the rows created by that draft. */
import { type LifeContext, showView } from "./life-context.ts";
import { money, parseExpenses } from "./life-expenses.ts";
import { toLatinDigits } from "./life-commands.ts";
import { faDigits } from "./format.ts";
import { localParts, userTimeZone, zonedToUtc } from "./timezone.ts";

export type InboxKind = "note" | "task" | "reminder" | "expense";
export type InboxItem = {
  kind: InboxKind;
  text: string;
  selected: boolean;
  amount_toman?: string;
  remind_at?: string;
  ambiguous?: string;
  saved?: { table: string; id: number; created?: boolean };
};
export type InboxSource = "voice" | "photo" | "forward" | "text";

export const INBOX_IMAGE_PROMPT =
  'Look at this image. If it clearly contains text that reads like a personal note, to-do list, appointment/reminder, or a price/expense line, return minified JSON {"actionable":true,"text":"<verbatim readable text only>"}. Otherwise return {"actionable":false,"text":""}. Never guess unreadable words, numbers or dates; omit uncertain parts.';

const KIND_LABEL: Record<InboxKind, string> = {
  note: "📝 یادداشت", task: "✅ کار", reminder: "⏰ یادآور", expense: "💰 خرج",
};
const SOURCE_LABEL: Record<InboxSource, string> = {
  voice: "🎙 ویس", photo: "🖼 عکس", forward: "↪️ فوروارد", text: "💬 متن",
};

const clean = (s: string) => String(s || "").replace(/\s+/g, " ").trim();

function splitSegments(text: string): string[] {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .split(/\n+|[؛;]+|(?<=[^\d])[.!]+(?=\s|$)|،/u)
    .map(clean)
    .filter((x) => x.length >= 3);
}

type When = { at?: string; hasHint: boolean; ambiguous: boolean; cleaned: string };

/** Conservative Persian time parsing: relative N minutes/hours or explicit day+hour. */
export function parseInboxWhen(raw: string, now: Date, tz: string): When {
  const s = toLatinDigits(String(raw || ""));
  const rel = /(\d{1,3})\s*(دقیقه|ساعت)(?:\s*ی?\s*دیگه|\s*بعد|\s*دیگه‌ای)?/u.exec(s);
  const triggerTime = /ساعت\s*(\d{1,2})(?::(\d{2}))?\s*(صبح|بامداد|ظهر|عصر|شب)?|(\d{1,2})(?::(\d{2}))?\s*(صبح|بامداد|ظهر|عصر|شب)/u;
  const tm = triggerTime.exec(s);
  const dayWord = /پس[‌\s-]*فردا|فردا|امشب|امروز/u.exec(s);
  const hasHint = !!(rel || tm || dayWord);
  if (rel) {
    const n = Number(rel[1]);
    if (n > 0 && n <= 24 * 60) {
      const ms = n * (rel[2] === "ساعت" ? 3600000 : 60000);
      return {
        at: new Date(now.getTime() + ms).toISOString(), hasHint: true, ambiguous: false,
        cleaned: clean(s.replace(rel[0], " ")),
      };
    }
  }
  if (tm) {
    const hRaw = Number(tm[1] ?? tm[4]);
    const mRaw = Number(tm[2] ?? tm[5] ?? 0);
    const period = tm[3] || tm[6] || "";
    let hour = hRaw;
    if (period === "صبح" || period === "بامداد") hour = hRaw === 12 ? 0 : hRaw;
    else if (period === "ظهر") hour = hRaw < 12 ? hRaw + 12 : hRaw;
    else if (period === "عصر" || period === "شب") hour = hRaw < 12 ? hRaw + 12 : hRaw;
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(mRaw) || mRaw < 0 || mRaw > 59) {
      return { hasHint: true, ambiguous: true, cleaned: clean(s.replace(tm[0], " ")) };
    }
    const p = localParts(now, tz);
    const offset = dayWord ? (dayWord[0] === "فردا" ? 1 : dayWord[0] === "امشب" || dayWord[0] === "امروز" ? 0 : 2) : 0;
    const whenDate = zonedToUtc(p.year, p.month, p.day + offset, hour, mRaw, 0, tz);
    if (!dayWord && whenDate.getTime() <= now.getTime() + 30000) {
      return { hasHint: true, ambiguous: true, cleaned: clean(s.replace(tm[0], " ").replace(dayWord?.[0] || "", " ")) };
    }
    if (dayWord && whenDate.getTime() <= now.getTime()) {
      return { hasHint: true, ambiguous: true, cleaned: clean(s.replace(tm[0], " ").replace(dayWord[0], " ")) };
    }
    const cleaned = clean(s.replace(tm[0], " ").replace(dayWord?.[0] || "", " "));
    return { at: whenDate.toISOString(), hasHint: true, ambiguous: false, cleaned };
  }
  if (dayWord) return { hasHint: true, ambiguous: false, cleaned: clean(s.replace(dayWord[0], " ")) };
  return { hasHint: false, ambiguous: false, cleaned: s };
}

const REMINDER_TRIGGER = /(?:یادم\s*بنداز|یادآور(?:ی)?|یادم\s*باشه|remind\s+me|یادت\s*باشه)/iu;
const TASK_TRIGGER = /^(?:باید|لطفا|لطفاً|یادم\s*باشه|یادم\s*بنداز)\s+|^(?:بخر|بگیر|زنگ\s*بزن|تماس\s*بگیر|برو|انجام\s*بده|بفرست|بپرس|چک\s*کن|درست\s*کن|تمیز\s*کن)/iu;
const AMBIG_AMOUNT = /(?:حدود|تقریبا|تقریباً|شاید|فکر\s*کنم|نزدیک\s*به|یه\s*کم\s*بیشتر|کمتر)/u;

/** Deterministic extraction for text/voice/OCR text. Never guesses missing data. */
export function extractInboxItems(text: string, now: Date, tz: string): InboxItem[] {
  const items: InboxItem[] = [];
  for (const segment of splitSegments(text)) {
    if (segment.length < 3 || /^[\d\s.,٬،]+$/u.test(segment)) continue;
    const questiony = /[?؟]/u.test(segment) || /^(?:قیمت|چقدر|چند\s*تومان|چیه|کی\s*است)/u.test(segment);
    if (!questiony) {
      const parsed = parseExpenses(segment, { permissive: true });
      if (parsed?.items?.length) {
        for (const it of parsed.items.slice(0, 4)) {
          const ambig = AMBIG_AMOUNT.test(segment);
          items.push({
            kind: "expense",
            text: clean(it.description).slice(0, 200),
            amount_toman: it.amount.toString(),
            selected: !ambig,
            ...(ambig ? { ambiguous: "مبلغ قطعی نیست (کلمهٔ تقریبی دارد)" } : {}),
          });
        }
        continue;
      }
    }
    const trigger = REMINDER_TRIGGER.test(segment);
    const when = parseInboxWhen(segment, now, tz);
    if (!questiony && (trigger || when.hasHint)) {
      const noteText = clean(when.cleaned.replace(REMINDER_TRIGGER, " ").replace(/^(?:که|رو|را)\s+/u, "").replace(/^[\s:：-]+/, "")) ||
        (trigger ? "یادآور" : clean(segment));
      if (when.at) {
        items.push({ kind: "reminder", text: noteText.slice(0, 200), remind_at: when.at, selected: true });
      } else if (trigger) {
        items.push({
          kind: "reminder", text: noteText.slice(0, 200), selected: false,
          ambiguous: "زمان یادآور مشخص نیست؛ حدس نمی‌زنم",
        });
      } else {
        // A day word without an exact hour: keep it as a task, with no invented due time.
        const taskText = clean(segment.replace(/^(?:فردا|امروز|پس[‌\s-]*فردا)\s+/u, ""));
        items.push({ kind: "task", text: (taskText || segment).slice(0, 200), selected: true });
      }
      continue;
    }
    if (questiony) continue;
    const looksTask = TASK_TRIGGER.test(segment) || /^(?:فردا|امروز|پس[‌\s-]*فردا)\s+/u.test(segment);
    const body = clean(segment.replace(/^(?:باید|لطفا|لطفاً)\s+/u, ""));
    if (body.length < 3) continue;
    items.push({
      kind: looksTask ? "task" : "note",
      text: body.slice(0, 300),
      selected: true,
    });
    if (items.length >= 8) break;
  }
  return items.slice(0, 8);
}

export function inboxPreview(c: LifeContext, id: number, chat: number, row: Record<string, unknown>) {
  const items = (Array.isArray(row.items) ? row.items : []) as InboxItem[];
  const tz = row.timezone;
  const source = SOURCE_LABEL[String(row.source_kind) as InboxSource] || "📥 ورودی";
  const lines: string[] = [`🗂 پیش‌نویس صندوق ورودی (${source}) — هنوز هیچی ثبت نشده`];
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
  if (!items.length) lines.push("موردی برای پیشنهاد پیدا نشد.");
  items.forEach((it, i) => {
    const mark = it.saved ? "☑️" : it.selected && !it.ambiguous ? "✅" : "⬜️";
    let detail = `${KIND_LABEL[it.kind]} — ${it.text}`;
    if (it.kind === "expense" && it.amount_toman) detail += ` — ${money(BigInt(it.amount_toman))}`;
    if (it.kind === "reminder" && it.remind_at) {
      try {
        detail += ` — ⏰ ${new Intl.DateTimeFormat("fa-IR", {
          timeZone: typeof tz === "string" ? tz : undefined,
          month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
        }).format(new Date(it.remind_at))}`;
      } catch { detail += ` — ⏰ ${it.remind_at}`; }
    }
    lines.push(`${faDigits(i + 1)}) ${mark} ${detail}`);
    if (it.ambiguous) lines.push(`   ⚠️ ${it.ambiguous} (تا اصلاح یا رد کردنش ثبت نمی‌شه)`);
    if (!it.saved) {
      keyboard.push([
        { text: it.selected ? "⬜️ حذف از انتخاب" : "✅ انتخاب", callback_data: `inbox:toggle:${row.id}:${i}` },
        { text: "✏️ ویرایش", callback_data: `inbox:edit:${row.id}:${i}` },
      ]);
    }
  });
  const validSelected = items.filter((x) => x.selected && !x.ambiguous && !x.saved).length;
  if (row.status === "pending" || row.status === "processing") {
    if (row.status === "processing") {
      lines.push("\n⚠️ ثبت قبلی کامل نشد. دوباره تأیید کن؛ هیچ موردی دوبار ثبت نمی‌شه.");
    }
    lines.push("\nفقط موارد تیک‌خورده با تأیید تو ثبت می‌شن؛ بقیه دست‌نخورده می‌مونن.");
    keyboard.push([{ text: `✅ ثبت ${faDigits(validSelected)} مورد`, callback_data: `inbox:ok:${row.id}` }]);
    keyboard.push([{ text: "❌ انصراف", callback_data: `inbox:no:${row.id}` }]);
  } else if (row.status === "done") {
    const saved = items.filter((x) => x.saved);
    lines.push(`\n✅ ${faDigits(saved.length)} مورد از همین پیش‌نویس ثبت شد.`);
    keyboard.push([{ text: "↩️ واگرد همین ثبت", callback_data: `inbox:undo:${row.id}` }]);
  } else if (row.status === "undone") {
    lines.push("\n↩️ ثبت این پیش‌نویس واگرد شد؛ فقط مواردی که همین پیش‌نویس ساخته بود پاک شدن.");
  } else if (row.status === "canceled") {
    lines.push("\n❌ این پیش‌نویس لغو شد؛ چیزی ثبت نشد.");
  }
  void id; void chat;
  return {
    text: lines.join("\n"),
    ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  };
}

async function draftRow(c: LifeContext, id: number, key: number) {
  const { data, error } = await c.db.from("saeed_ai_inbox_pending")
    .select("id,telegram_user_id,telegram_chat_id,source_kind,source_text,items,editing_index,status,preview_message_id,expires_at")
    .eq("id", key).eq("telegram_user_id", id).maybeSingle();
  if (error) throw Error("INBOX_READ");
  return data as Record<string, unknown> | null;
}

export async function renderInboxDraft(c: LifeContext, id: number, chat: number, key: number, messageId?: number) {
  const row = await draftRow(c, id, key);
  if (!row) {
    await c.send(chat, "این پیش‌نویس صندوق ورودی پیدا نشد.");
    return;
  }
  const tz = await userTimeZone(c.db, id);
  row.timezone = tz;
  const view = inboxPreview(c, id, chat, row);
  const mid = messageId || (row.preview_message_id ? Number(row.preview_message_id) : undefined);
  await showView(c, { chat_id: chat, ...view }, mid);
}

export async function createInboxDraft(
  c: LifeContext, id: number, chat: number,
  sourceKind: InboxSource, sourceText: string, items: InboxItem[],
  opts: { sourceMessageId?: number } = {},
): Promise<number | null> {
  if (!items.length) return null;
  const { data, error } = await c.db.from("saeed_ai_inbox_pending").insert({
    telegram_user_id: id, telegram_chat_id: chat, source_kind: sourceKind,
    source_message_id: opts.sourceMessageId ?? null,
    source_text: String(sourceText || "").slice(0, 4000),
    items, status: "pending",
    expires_at: new Date(Date.now() + 24 * 3600000).toISOString(),
  }).select("id").maybeSingle();
  if (error || !data?.id) throw Error("INBOX_SAVE");
  const row = await draftRow(c, id, Number(data.id));
  if (row) {
    row.timezone = await userTimeZone(c.db, id);
    const sent = await c.tg("sendMessage", { chat_id: chat, ...inboxPreview(c, id, chat, row) });
    if (sent?.message_id) {
      const { error: idError } = await c.db.from("saeed_ai_inbox_pending")
        .update({ preview_message_id: Number(sent.message_id) })
        .eq("id", data.id).eq("telegram_user_id", id);
      if (idError) console.error("INBOX_PREVIEW_ID", idError.code);
    }
  }
  return Number(data.id);
}

/** Build a draft from free text (voice transcript / forwarded text). False when nothing useful found. */
export async function proposeInboxFromText(
  c: LifeContext, id: number, chat: number, text: string,
  sourceKind: InboxSource, opts: { sourceMessageId?: number; now?: Date } = {},
): Promise<boolean> {
  const tz = await userTimeZone(c.db, id);
  const items = extractInboxItems(text, opts.now || new Date(), tz);
  if (!items.length) return false;
  await createInboxDraft(c, id, chat, sourceKind, text, items, opts);
  return true;
}

export async function inboxCallback(
  c: LifeContext, id: number, chat: number, action: string, key: number, idx: number,
  messageId?: number, now = Date.now(),
) {
  const row = await draftRow(c, id, key);
  if (!row) {
    if (messageId) await showView(c, { chat_id: chat, text: "این پیش‌نویس صندوق ورودی پیدا نشد یا متعلق به تو نیست.", reply_markup: { inline_keyboard: [] } }, messageId);
    else await c.send(chat, "این پیش‌نویس صندوق ورودی پیدا نشد یا متعلق به تو نیست.");
    return;
  }
  const expired = Date.parse(String(row.expires_at)) <= now;
  const status = String(row.status);
  if (expired || status === "canceled" || status === "undone") {
    const view = expired
      ? { chat_id: chat, text: "⌛ این پیش‌نویس منقضی شده؛ چیزی ازش ثبت نکردم.", reply_markup: { inline_keyboard: [] } }
      : { chat_id: chat, ...inboxPreview(c, id, chat, { ...row, timezone: await userTimeZone(c.db, id) }) };
    await showView(c, view, messageId || (row.preview_message_id ? Number(row.preview_message_id) : undefined));
    return;
  }

  if (action === "toggle" && Number.isInteger(idx)) {
    const items = [...(row.items as InboxItem[])];
    const item = items[idx];
    if (!item || status !== "pending") return;
    items[idx] = { ...item, selected: !item.selected };
    const { error } = await c.db.from("saeed_ai_inbox_pending")
      .update({ items, updated_at: new Date().toISOString() })
      .eq("id", key).eq("telegram_user_id", id).eq("status", "pending");
    if (error) throw Error("INBOX_TOGGLE");
    await renderInboxDraft(c, id, chat, key, messageId);
    return;
  }

  if (action === "edit" && Number.isInteger(idx)) {
    const items = row.items as InboxItem[];
    if (status !== "pending" || !items[idx]) return;
    const { error } = await c.db.from("saeed_ai_inbox_pending")
      .update({ editing_index: idx, updated_at: new Date().toISOString() })
      .eq("id", key).eq("telegram_user_id", id).eq("status", "pending");
    if (error) throw Error("INBOX_EDIT_FLAG");
    const { error: prefError } = await c.db.from("telegram_bot_preferences").upsert({
      telegram_user_id: id, pending_tool: "inbox_edit", pending_ref: key, updated_at: new Date().toISOString(),
    }, { onConflict: "telegram_user_id" });
    if (prefError) throw Error("INBOX_EDIT_PREF");
    await c.send(chat, `✏️ متن جدید مورد ${faDigits(idx + 1)} رو بفرست یا /cancel رو بزن:\n«${items[idx].text}»`);
    return;
  }

  if (action === "no") {
    const { data, error } = await c.db.from("saeed_ai_inbox_pending")
      .update({ status: "canceled", updated_at: new Date().toISOString() })
      .eq("id", key).eq("telegram_user_id", id).eq("status", "pending").select("id");
    if (error) throw Error("INBOX_CANCEL");
    if (data?.length) await renderInboxDraft(c, id, chat, key, messageId);
    return;
  }

  if (action === "ok") {
    // One database transaction claims the draft, inserts every selected item and
    // marks it done. A failure or disconnect rolls back: no partial rows, no
    // stuck "processing" draft, and a retry is safe without duplicates.
    const items = [...(row.items as InboxItem[])];
    let result: Record<string, unknown> | null = null;
    try {
      const { data, error } = await c.db.rpc("saeed_ai_inbox_confirm", {
        p_id: key, p_user_id: id, p_chat_id: chat, p_items: items,
        p_now: new Date(now).toISOString(),
      });
      if (error) throw error;
      if (data && typeof data === "object" && !Array.isArray(data)) result = data as Record<string, unknown>;
      else if (Array.isArray(data) && data[0] && typeof data[0] === "object") result = data[0] as Record<string, unknown>;
      if (!result) throw Error("INBOX_CONFIRM_EMPTY");
    } catch (e) {
      console.error("INBOX_CONFIRM", String(e).slice(0, 60));
      await c.send(chat, "⚠️ ثبت کامل انجام نشد؛ هیچ موردی ذخیره نشد. دوباره دکمهٔ ثبت رو بزن.");
      return;
    }
    const rpcStatus = String(result.status || "");
    if (rpcStatus === "missing") {
      if (messageId) await showView(c, { chat_id: chat, text: "این پیش‌نویس صندوق ورودی پیدا نشد یا متعلق به تو نیست.", reply_markup: { inline_keyboard: [] } }, messageId);
      else await c.send(chat, "این پیش‌نویس صندوق ورودی پیدا نشد یا متعلق به تو نیست.");
      return;
    }
    if (rpcStatus === "expired") {
      await showView(c, {
        chat_id: chat, text: "⌛ این پیش‌نویس منقضی شده؛ چیزی ازش ثبت نکردم.", reply_markup: { inline_keyboard: [] },
      }, messageId || (row.preview_message_id ? Number(row.preview_message_id) : undefined));
      return;
    }
    if (rpcStatus === "processing") {
      await c.send(chat, "⏳ ثبت این پیش‌نویس همین الان در حال انجامه؛ چند لحظه بعد دوباره نگاه کن.");
      return;
    }
    if (rpcStatus === "undone" || rpcStatus === "canceled") {
      await renderInboxDraft(c, id, chat, key, messageId);
      return;
    }
    if (rpcStatus !== "done") {
      await c.send(chat, "⚠️ این پیش‌نویس دیگه قابل ثبت نیست.");
      return;
    }
    const skipped = Array.isArray(result.skipped) ? result.skipped.map((x) => String(x)) : [];
    await renderInboxDraft(c, id, chat, key, messageId);
    if (skipped.length) {
      await c.send(chat, `⚠️ ${faDigits(skipped.length)} مورد ثبت نشد:\n• ${skipped.join("\n• ")}`);
    }
    return;
  }

  if (action === "undo") {
    if (status !== "done") {
      await renderInboxDraft(c, id, chat, key, messageId);
      return;
    }
    // One transaction deletes exactly the rows recorded in this draft and marks
    // it undone. A repeated tap is a no-op; a failure deletes nothing.
    try {
      const { data, error } = await c.db.rpc("saeed_ai_inbox_undo", { p_id: key, p_user_id: id });
      if (error) throw error;
      const result = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
      if (!result || !result.status) throw Error("INBOX_UNDO_EMPTY");
      if (result.status === "missing") {
        if (messageId) await showView(c, { chat_id: chat, text: "این پیش‌نویس صندوق ورودی پیدا نشد یا متعلق به تو نیست.", reply_markup: { inline_keyboard: [] } }, messageId);
        else await c.send(chat, "این پیش‌نویس صندوق ورودی پیدا نشد یا متعلق به تو نیست.");
        return;
      }
    } catch (e) {
      console.error("INBOX_UNDO", String(e).slice(0, 60));
      await c.send(chat, "⚠️ واگرد کامل انجام نشد؛ هیچ موردی پاک نشد. دوباره دکمهٔ واگرد رو بزن.");
      return;
    }
    await renderInboxDraft(c, id, chat, key, messageId);
  }
}

/** Consume the next text message for an inbox item edit. */
export async function handleInboxEditInput(c: LifeContext, id: number, chat: number, text: string): Promise<boolean> {
  const { data: pref, error } = await c.db.from("telegram_bot_preferences")
    .select("pending_tool,pending_ref").eq("telegram_user_id", id).maybeSingle();
  if (error) throw Error("INBOX_EDIT_PREF");
  if (pref?.pending_tool !== "inbox_edit") return false;
  const key = Number(pref.pending_ref);
  const clear = () => c.db.from("telegram_bot_preferences").upsert({
    telegram_user_id: id, pending_tool: "chat", pending_ref: null, updated_at: new Date().toISOString(),
  }, { onConflict: "telegram_user_id" });
  if (/^\/(?:cancel|لغو)$/iu.test(text.trim())) {
    await clear();
    await c.send(chat, "باشه، ویرایش لغو شد؛ پیش‌نویس دست‌نخورده موند.");
    return true;
  }
  const row = await draftRow(c, id, key);
  if (!row || row.status !== "pending" || Date.parse(String(row.expires_at)) <= Date.now()) {
    await clear();
    await c.send(chat, "⌛ این پیش‌نویس دیگه قابل ویرایش نیست.");
    return true;
  }
  const idx = Number(row.editing_index);
  const items = [...(row.items as InboxItem[])];
  const cur = items[idx];
  if (!cur) { await clear(); return true; }
  const tz = await userTimeZone(c.db, id);
  const updatedText = clean(text).slice(0, 300);
  if (!updatedText) {
    await c.send(chat, "متن خالی قبول نیست؛ دوباره بفرست یا /cancel رو بزن.");
    return true;
  }
  let next: InboxItem = { ...cur, text: updatedText, selected: true, ambiguous: undefined };
  if (cur.kind === "expense") {
    const parsed = parseExpenses(updatedText, { permissive: true });
    if (!parsed?.items?.length) {
      await c.send(chat, "برای خرج، مبلغ و توضیح رو با هم و واضح بفرست؛ مثلاً «ناهار ۲۰۰ هزار تومان». چیزی عوض نشد.");
      return true;
    }
    const it = parsed.items[0];
    next = {
      ...next, text: clean(it.description).slice(0, 200), amount_toman: it.amount.toString(),
      ...(AMBIG_AMOUNT.test(updatedText) ? { ambiguous: "مبلغ قطعی نیست (کلمهٔ تقریبی دارد)", selected: false } : {}),
    };
  } else if (cur.kind === "reminder") {
    const when = parseInboxWhen(updatedText, new Date(), tz);
    if (!when.at) {
      await c.send(chat, "زمان دقیق یادآور رو نفهمیدم؛ مثلاً «فردا ساعت ۸ جلسه» یا «۲۰ دقیقه دیگه زنگ بزن». چیزی عوض نشد.");
      return true;
    }
    const noteText = clean(when.cleaned.replace(REMINDER_TRIGGER, " ").replace(/^(?:که|رو|را)\s+/u, "")) || "یادآور";
    next = { ...next, text: noteText.slice(0, 200), remind_at: when.at };
  }
  items[idx] = next;
  const { error: updateError } = await c.db.from("saeed_ai_inbox_pending")
    .update({ items, editing_index: null, updated_at: new Date().toISOString() })
    .eq("id", key).eq("telegram_user_id", id).eq("status", "pending");
  if (updateError) throw Error("INBOX_EDIT_SAVE");
  await clear();
  await renderInboxDraft(c, id, chat, key, row.preview_message_id ? Number(row.preview_message_id) : undefined);
  return true;
}

export function inboxSavedSummary(items: InboxItem[]): string {
  const saved = items.filter((x) => x.saved);
  return saved.map((x) => `${KIND_LABEL[x.kind]} ${x.text}`).join("، ");
}
