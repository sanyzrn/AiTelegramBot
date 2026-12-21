/** Natural-language recurring reminders without a model call:
 *  «هر پنجشنبه ساعت ۹», «هر روز ۸ صبح», «هر شب ساعت ۱۱». */
import { localParts, zonedToUtc } from "./timezone.ts";

export type NaturalReminder = { note: string; when: Date; rule: "daily" | "weekly" };

const toLatin = (s: string) =>
  String(s || "").replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

const DAYS: Record<string, number> = {
  "یکشنبه": 0, "یک‌شنبه": 0, "یک شنبه": 0,
  "دوشنبه": 1, "دو‌شنبه": 1, "دو شنبه": 1,
  "سه‌شنبه": 2, "سه شنبه": 2,
  "چهارشنبه": 3, "چهار شنبه": 3,
  "پنجشنبه": 4, "پنج‌شنبه": 4, "پنج شنبه": 4,
  "جمعه": 5,
  "شنبه": 6,
};
const DAY_LIST = "یک‌شنبه|یک شنبه|یکشنبه|دو‌شنبه|دو شنبه|دوشنبه|سه‌شنبه|سه شنبه|چهارشنبه|چهار شنبه|پنج‌شنبه|پنج شنبه|پنجشنبه|جمعه|شنبه";

/** Normalize «ي/ك» and digits, collapse spaces. */
export function normalizeReminderText(input: string): string {
  return toLatin(String(input || "").normalize("NFKC").replace(/[ي]/g, "ی").replace(/[ك]/g, "ک"))
    .replace(/\s+/g, " ").trim();
}

const TIME_RE = /(?:ساعت\s*)?([0-9]{1,2})(?:[:.]([0-9]{2}))?\s*(و\s*نیم)?\s*(صبح|بامداد|ظهر|بعد\s*از\s*ظهر|عصر|شب)?/u;

function applyPeriod(hour: number, period: string | undefined): number | null {
  if (!period) return hour;
  if (period === "صبح" || period === "بامداد") return hour === 12 ? 0 : hour;
  if (period === "ظهر") return hour >= 1 && hour < 12 ? hour + 12 : hour;
  if (period === "بعد از ظهر" || period === "عصر") return hour < 12 ? hour + 12 : hour;
  if (period === "شب") return hour === 12 ? 0 : hour < 12 ? hour + 12 : hour;
  return hour;
}

/**
 * Pure parser. Returns null when the text is not a weekday/daily recurrence.
 * `tz` is the user's time zone; the first occurrence is always in the future.
 */
export function parseNaturalReminder(input: string, now = new Date(), tz = "Asia/Tehran"): NaturalReminder | null {
  const t = normalizeReminderText(input);
  if (!t || t.length > 400) return null;
  const weekly = new RegExp(`^هر\\s*(?:هفته\\s*)?(${DAY_LIST})(.*)$`, "u").exec(t);
  const daily = /^هر\s*(روز|شب)(.*)$/u.exec(t);
  if (!weekly && !daily) return null;
  const rule: "daily" | "weekly" = weekly ? "weekly" : "daily";
  const rest = (weekly ? weekly[2] : daily![2]) || "";
  // A weekday reminder must name its time; otherwise «هر شنبه...» could be chat.
  const timeInRest = /ساعت/u.test(rest) ? TIME_RE.exec(rest) : null;
  if (weekly && !timeInRest) return null;
  // For daily reminders the time may appear anywhere in the message.
  const timeM = timeInRest || TIME_RE.exec(t);
  let hour = timeM ? Number(timeM[1]) : daily && daily![1] === "شب" ? 21 : 8;
  const minute = timeM && timeM[2] ? Number(timeM[2]) : 0;
  if (timeM && timeM[3]) {
    if (minute !== 0) return null;
    if (minute + 30 >= 60) hour += 1;
  }
  const period = timeM?.[4] || (daily && daily[1] === "شب" ? "شب" : undefined);
  if (timeM || period) {
    const adjusted = applyPeriod(hour, period);
    if (adjusted === null) return null;
    hour = adjusted;
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  const lp = localParts(now, tz);
  let when: Date;
  if (weekly) {
    const target = DAYS[weekly[1]];
    if (target === undefined) return null;
    let add = (target - lp.weekday + 7) % 7;
    when = zonedToUtc(lp.year, lp.month, lp.day + add, hour, minute, 0, tz);
    if (when.getTime() <= now.getTime()) {
      add += 7;
      when = zonedToUtc(lp.year, lp.month, lp.day + add, hour, minute, 0, tz);
    }
  } else {
    when = zonedToUtc(lp.year, lp.month, lp.day, hour, minute, 0, tz);
    if (when.getTime() <= now.getTime()) when = zonedToUtc(lp.year, lp.month, lp.day + 1, hour, minute, 0, tz);
  }

  let note = t
    .replace(weekly ? new RegExp(`^هر\\s*(?:هفته\\s*)?(?:${DAY_LIST})\\s*`, "u") : /^هر\s*(?:روز|شب)\s*/u, "")
    .replace(/(?:ساعت\s*)?[0-9]{1,2}(?:[:.][0-9]{2})?\s*(?:و\s*نیم)?\s*(?:صبح|بامداد|ظهر|بعد\s*از\s*ظهر|عصر|شب)?/u, " ")
    .replace(/^(?:یادم\s*بنداز(?:ی|\s*که)?|بهم\s*بگو(?:\s*که)?|به\s*من\s*یادآوری\s*کن|یادآوری\s*کن|خبرم\s*کن|یادم\s*بیار)\s*/u, "")
    .replace(/^(?:که|به\s+من)\s+/u, "")
    .replace(/[\s،,.:؛-]+$/g, "").replace(/^[\s،,.:؛-]+/g, "").replace(/\s+/g, " ").trim();
  if (!note) note = rule === "weekly" ? "یادآوری هفتگی" : "یادآوری روزانه";
  return { note: note.slice(0, 300), when, rule };
}
