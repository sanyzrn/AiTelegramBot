/** Consecutive-day usage streak and milestone celebrations.
 *  Days are read from the existing saeed_ai_metrics rows (status = success),
 *  so no schema change is needed. Celebrations are best effort per isolate. */
import { faDigits } from "./format.ts";
import { localDay } from "./timezone.ts";

export const STREAK_MILESTONES = [7, 30, 100, 365] as const;
const DAY_MS = 86400000;

/** Previous calendar day for a YYYY-MM-DD string (UTC noon avoids DST edges). */
export function previousDay(day: string): string {
  const t = Date.parse(day + "T12:00:00Z");
  if (!Number.isFinite(t)) return "";
  return new Date(t - DAY_MS).toISOString().slice(0, 10);
}

/** Consecutive days ending today, or ending yesterday until today's first use. */
export function computeStreak(days: string[], today: string): number {
  const set = new Set((days || []).filter(Boolean));
  if (!set.size || !today) return 0;
  let cursor = set.has(today) ? today : previousDay(today);
  let streak = 0;
  while (cursor && set.has(cursor)) {
    streak++;
    cursor = previousDay(cursor);
  }
  return streak;
}

/** Success days from metric rows, as YYYY-MM-DD in the given zone. */
export function successDays(
  rows: Array<{ created_at?: string | null; status?: string | null }>,
  tz = "Asia/Tehran",
): string[] {
  const days = new Set<string>();
  for (const r of rows || []) {
    if (r.status && r.status !== "success") continue;
    const t = Date.parse(String(r.created_at || ""));
    if (Number.isFinite(t)) days.add(localDay(new Date(t), tz));
  }
  return [...days];
}

export function milestoneMessage(streak: number): string {
  if (streak >= 365)
    return `🏆 یک سال کامل، ${faDigits(streak)} روز پیاپی با نکسا! دیگه رسماً عضو خانواده‌ای. 🎉`;
  if (streak >= 100)
    return `💯 ${faDigits(streak)} روز پیاپی با نکسا! سه‌رقمی شدی؛ یه جشن حسابی لازمه. 🎉🎊`;
  if (streak >= 30)
    return `🎊 یک ماه کامل، ${faDigits(streak)} روز پیاپی با نکسا! عادتت حسابی شکل گرفته. 🔥`;
  return `🔥 ${faDigits(streak)} روز پیاپی با نکسا! هفتهٔ اول رو کامل کردی؛ ادامه بده. 🎉`;
}

const seen = new Set<string>();

/** Tests isolate the in-memory once-per-day check. */
export function resetStreakClaims() {
  seen.clear();
}

/**
 * After a successful reply, celebrate when the user reaches a streak milestone.
 * Runs at most once per user per Tehran day per isolate; never throws.
 */
export async function maybeCelebrateStreak(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  send: (text: string) => Promise<unknown>,
  now = Date.now(),
): Promise<number> {
  const today = localDay(new Date(now), "Asia/Tehran");
  const key = `${id}:${today}`;
  if (seen.has(key)) return 0;
  if (seen.size > 5000) seen.clear();
  seen.add(key);
  try {
    const since = new Date(now - 400 * DAY_MS).toISOString();
    const { data, error } = await db
      .from("saeed_ai_metrics")
      .select("created_at,status")
      .eq("telegram_user_id", id)
      .eq("status", "success")
      .gte("created_at", since)
      .limit(5000);
    if (error) return 0;
    const streak = computeStreak(successDays(data || []), today);
    if ((STREAK_MILESTONES as readonly number[]).includes(streak)) {
      await send(milestoneMessage(streak));
    }
    return streak;
  } catch {
    return 0;
  }
}
