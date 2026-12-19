/** «تقویم هفته»: the user's reminders and open tasks side by side for the
 *  next seven local days, with a busy-week note. Built from existing tables. */
import { type LifeContext } from "./life-context.ts";
import { faDigits } from "./format.ts";
import { formatLocalTime, localDay, startOfLocalDay, userTimeZone } from "./timezone.ts";

export const BUSY_WEEK_THRESHOLD = 5;

export type CalendarReminder = { note: string; remind_at: string };
export type CalendarTask = { task: string; due_at?: string | null };

/** YYYY-MM-DD shifted by whole days (UTC noon avoids DST edges). */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n, 12)).toISOString().slice(0, 10);
}

function dayLabel(day: string, tz: string): string {
  return new Intl.DateTimeFormat("fa-IR", {
    timeZone: tz, weekday: "long", day: "numeric", month: "long",
  }).format(startOfLocalDay(day, tz));
}

/** Pure agenda text for a fixed `now`, so it is easy to test. */
export function buildAgenda(
  now: Date,
  tz: string,
  reminders: CalendarReminder[],
  tasks: CalendarTask[],
): string {
  const today = localDay(now, tz);
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  const inWeek = new Set(days);
  const startMs = startOfLocalDay(days[0], tz).getTime();
  const endMs = startOfLocalDay(addDays(days[0], 7), tz).getTime();
  const byDay = new Map<string, Array<{ time: string; line: string }>>(days.map((d) => [d, []]));
  let busy = 0;

  for (const r of reminders) {
    const at = new Date(r.remind_at);
    if (isNaN(+at)) continue;
    const ms = at.getTime();
    if (ms < startMs || ms >= endMs) continue;
    const day = localDay(at, tz);
    if (!byDay.has(day)) continue;
    byDay.get(day)!.push({ time: formatLocalTime(at, tz), line: `⏰ ${String(r.note)}` });
    busy++;
  }
  const undated: string[] = [];
  for (const t of tasks) {
    const text = String(t.task || "").trim();
    if (!text) continue;
    const due = t.due_at ? new Date(t.due_at) : null;
    if (due && !isNaN(+due)) {
      const day = localDay(due, tz);
      if (inWeek.has(day)) {
        byDay.get(day)!.push({ time: formatLocalTime(due, tz), line: `✅ ${text}` });
        busy++;
      }
      // A dated task outside this 7-day window is not an undated task.
      continue;
    }
    undated.push(text);
  }

  const sections: string[] = [`📅 تقویم هفته‌ی تو (${faDigits(7)} روز آینده)`];
  for (const day of days) {
    const items = byDay.get(day)!.sort((a, b) => a.time.localeCompare(b.time));
    if (!items.length) continue;
    sections.push(`\n🗓 ${dayLabel(day, tz)}\n` + items.map((x) => `• ${x.time} — ${x.line}`).join("\n"));
  }
  if (busy === 0) sections.push("\nاین هفته تاریخ یا یادآوری ثبت‌شده‌ای نداری؛ خیالت راحت.");
  if (undated.length) {
    sections.push("\n✅ کارهای باز بدون تاریخ:\n" + undated.slice(0, 10).map((x) => `▫️ ${x}`).join("\n"));
  }
  sections.push(
    busy >= BUSY_WEEK_THRESHOLD
      ? `\n📌 ${faDigits(busy)} کار و یادآور توی هفته‌ی آینده داری — هفتهٔ شلوغی داری! یه کم زودتر شروع کن و کارها رو تقسیم کن.`
      : `\n📌 ${faDigits(busy)} مورد توی هفته‌ی آینده داری؛ هفته‌ات هنوز سبکه.`,
  );
  return sections.join("\n");
}

export async function renderCalendar(c: LifeContext, id: number, chat: number) {
  const tz = await userTimeZone(c.db, id);
  const now = new Date();
  const today = localDay(now, tz);
  const start = startOfLocalDay(today, tz).toISOString();
  const end = startOfLocalDay(addDays(today, 7), tz).toISOString();
  const [rems, tasks] = await Promise.all([
    c.db.from("saeed_ai_reminders").select("note,remind_at")
      .eq("telegram_user_id", id).eq("sent", false).eq("canceled", false)
      .gte("remind_at", start).lt("remind_at", end).order("remind_at").limit(50),
    c.db.from("saeed_ai_tasks").select("task,due_at")
      .eq("telegram_user_id", id).eq("done", false).order("id").limit(50),
  ]);
  if (rems.error || tasks.error) throw Error("CALENDAR_READ");
  await c.send(chat, buildAgenda(now, tz, rems.data || [], tasks.data || []));
}
