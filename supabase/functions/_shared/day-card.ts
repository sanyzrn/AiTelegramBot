/** «روز من»: one compact card with important tasks and today's reminders.
 *  Actions refresh the same card; edits fall back to a fresh message via showView. */
import { type LifeContext, showView } from "./life-context.ts";
import { formatLocalTime, localDay, localParts, startOfLocalDay, userTimeZone, zonedToUtc } from "./timezone.ts";

export type DayTask = { id: number; task: string; done?: boolean; priority?: number | null; due_at?: string | null };
export type DayReminder = { id: number; note: string; remind_at: string };

function timeOf(iso: string | null | undefined, tz: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(+d) ? "" : formatLocalTime(d, tz);
}

/** Next local day at the same wall-clock time (or 09:00 when there was no due time). */
export function nextLocalDay(iso: string | null | undefined, tz: string): string {
  const d = iso ? new Date(iso) : null;
  const base = d && !isNaN(+d) ? d : new Date();
  const p = localParts(base, tz);
  if (!d || isNaN(+d)) return zonedToUtc(p.year, p.month, p.day + 1, 9, 0, 0, tz).toISOString();
  return zonedToUtc(p.year, p.month, p.day + 1, p.hour, p.minute, p.second, tz).toISOString();
}

/** Pure card renderer for a fixed local day. */
export function buildDayCard(now: Date, tz: string, tasks: DayTask[], reminders: DayReminder[]) {
  const today = localDay(now, tz);
  const open = tasks.filter((t) => !t.done && String(t.task || "").trim());
  const important = open.filter((t) => Number(t.priority) === 1 || (t.due_at && localDay(new Date(t.due_at), tz) === today));
  const todayRems = reminders.filter((r) => {
    const at = new Date(r.remind_at);
    return !isNaN(+at) && localDay(at, tz) === today;
  }).sort((a, b) => a.remind_at.localeCompare(b.remind_at));

  const dayLabel = new Intl.DateTimeFormat("fa-IR", {
    timeZone: tz, weekday: "long", day: "numeric", month: "long",
  }).format(now);
  const lines: string[] = [`☀️ روز من — ${dayLabel}`];
  const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];

  if (important.length) {
    lines.push("🏆 کارهای مهم:");
    for (const t of important) {
      const due = t.due_at && localDay(new Date(t.due_at), tz) === today ? timeOf(t.due_at, tz) : "";
      lines.push(`• ${due ? due + " — " : ""}${String(t.task).slice(0, 80)}`);
      keyboard.push([
        { text: "✅ انجام شد", callback_data: `day:tdone:${t.id}` },
        { text: "📅 فردا", callback_data: `day:tmorrow:${t.id}` },
      ]);
    }
  }
  if (todayRems.length) {
    lines.push("⏰ یادآورهای امروز:");
    for (const r of todayRems) {
      lines.push(`• ${timeOf(r.remind_at, tz)} — ${String(r.note).slice(0, 80)}`);
      keyboard.push([{ text: "⏰ ۱۰ دقیقه بعد", callback_data: `day:rsnooze:${r.id}` }]);
    }
  }
  if (!important.length && !todayRems.length) {
    lines.push("امروز کار مهم یا یادآور ثبت‌شده‌ای نداری؛ یه نفس راحت بکش ☕");
  }
  return { text: lines.join("\n"), keyboard };
}

export async function renderDayCard(c: LifeContext, id: number, chat: number, messageId?: number, now = new Date()) {
  const tz = await userTimeZone(c.db, id);
  const today = localDay(now, tz);
  const start = startOfLocalDay(today, tz).toISOString();
  const p = localParts(now, tz);
  const endIso = zonedToUtc(p.year, p.month, p.day + 1, 0, 0, 0, tz).toISOString();
  const [tasks, reminders] = await Promise.all([
    c.db.from("saeed_ai_tasks").select("id,task,done,priority,due_at")
      .eq("telegram_user_id", id).eq("done", false).order("id").limit(50),
    c.db.from("saeed_ai_reminders").select("id,note,remind_at")
      .eq("telegram_user_id", id).eq("sent", false).eq("canceled", false)
      .gte("remind_at", start).lt("remind_at", endIso).order("remind_at").limit(20),
  ]);
  if (tasks.error || reminders.error) throw Error("DAY_CARD_READ");
  const card = buildDayCard(now, tz, tasks.data || [], reminders.data || []);
  await showView(c, {
    chat_id: chat,
    text: card.text,
    ...(card.keyboard.length ? { reply_markup: { inline_keyboard: card.keyboard } } : {}),
  }, messageId);
}

export async function dayCardCallback(
  c: LifeContext,
  id: number,
  chat: number,
  action: "tdone" | "tmorrow" | "rsnooze",
  key: number,
  messageId?: number,
  now = Date.now(),
) {
  const at = new Date(now);
  const tz = await userTimeZone(c.db, id);
  if (action === "tdone") {
    const { data, error } = await c.db.from("saeed_ai_tasks")
      .update({ done: true, done_at: at.toISOString() })
      .eq("id", key).eq("telegram_user_id", id).eq("done", false).select("id");
    if (error) throw Error("DAY_TASK_DONE");
    void data;
  } else if (action === "tmorrow") {
    const { data: row, error: readError } = await c.db.from("saeed_ai_tasks")
      .select("id,due_at").eq("id", key).eq("telegram_user_id", id).eq("done", false).maybeSingle();
    if (readError) throw Error("DAY_TASK_READ");
    if (row) {
      const p = localParts(at, tz);
      const tomorrowIso = zonedToUtc(p.year, p.month, p.day + 1, 9, 0, 0, tz).toISOString();
      const tomorrowDay = localDay(new Date(tomorrowIso), tz);
      // A repeated tap (or a task already moved to tomorrow) is a no-op, never another day.
      if (!row.due_at || localDay(new Date(row.due_at), tz) !== tomorrowDay) {
        let query = c.db.from("saeed_ai_tasks")
          .update({ due_at: tomorrowIso })
          .eq("id", key).eq("telegram_user_id", id).eq("done", false);
        query = row.due_at ? query.eq("due_at", row.due_at) : query.is("due_at", null);
        const { error } = await query.select("id");
        if (error) throw Error("DAY_TASK_MOVE");
      }
    }
  } else {
    const { data: row, error: readError } = await c.db.from("saeed_ai_reminders")
      .select("id,remind_at,day_snooze_at").eq("id", key).eq("telegram_user_id", id)
      .eq("sent", false).eq("canceled", false).maybeSingle();
    if (readError) throw Error("DAY_REM_READ");
    const lastSnooze = row?.day_snooze_at ? Date.parse(String(row.day_snooze_at)) : NaN;
    if (row && !(Number.isFinite(lastSnooze) && now - lastSnooze < 5000)) {
      const oldMs = Date.parse(String(row.remind_at));
      const newAt = new Date(Math.max(now, Number.isFinite(oldMs) ? oldMs : now) + 10 * 60000).toISOString();
      const { error } = await c.db.from("saeed_ai_reminders")
        .update({ remind_at: newAt, day_snooze_at: new Date(now).toISOString() })
        .eq("id", key).eq("telegram_user_id", id).eq("remind_at", row.remind_at)
        .eq("sent", false).eq("canceled", false).select("id");
      if (error) throw Error("DAY_REM_SNOOZE");
    }
  }
  await renderDayCard(c, id, chat, messageId, at);
}
