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

const PERIOD = "(صبح|بامداد|ظهر|بعد\\s*از\\s*ظهر|عصر|شب)";
/** «ساعت ۹», «ساعت ۹:۳۰», «ساعت ۹ و نیم», «ساعت ۹ شب». */
const WORD_TIME_RE = new RegExp(`(?:^|\\s)ساعت\\s*([0-9]{1,2})(?:[:.]([0-9]{2}))?(\\s*و\\s*نیم)?\\s*${PERIOD}?`, "u");
/** A bare clock time is explicit only with a day part («۸ صبح») or a colon («۸:۳۰»). */
const BARE_TIME_RE = new RegExp(`(?:^|\\s)([0-9]{1,2})(?:[:.]([0-9]{2}))?(\\s*و\\s*نیم)?\\s*${PERIOD}`, "u");
const COLON_TIME_RE = new RegExp(`(?:^|\\s)([0-9]{1,2})[:.]([0-9]{2})(\\s*و\\s*نیم)?\\s*${PERIOD}?(?=\\s|$|[،,؛])`, "u");

type TimeHit = { hour: number; minute: number; period?: string; half: boolean; start: number; end: number };

/** Returns the explicit clock time with its exact span, or null when the time is unclear. */
function findTime(text: string): TimeHit | null {
  let m = WORD_TIME_RE.exec(text);
  if (m) {
    const raw = m[0];
    const start = m.index + raw.indexOf("ساعت");
    return {
      hour: Number(m[1]), minute: m[2] ? Number(m[2]) : 0,
      period: m[4] || undefined, half: !!m[3], start, end: m.index + raw.length,
    };
  }
  m = COLON_TIME_RE.exec(text);
  if (m) {
    const raw = m[0];
    const start = m.index + raw.length - raw.trimStart().length;
    return {
      hour: Number(m[1]), minute: Number(m[2]),
      period: m[4] || undefined, half: !!m[3], start, end: m.index + raw.length,
    };
  }
  m = BARE_TIME_RE.exec(text);
  if (m) {
    const raw = m[0];
    const start = m.index + raw.length - raw.trimStart().length;
    return {
      hour: Number(m[1]), minute: m[2] ? Number(m[2]) : 0,
      period: m[4], half: !!m[3], start, end: m.index + raw.length,
    };
  }
  return null;
}

function applyPeriod(hour: number, period: string | undefined): number | null {
  if (!period) return hour;
  if (period === "صبح" || period === "بامداد") return hour === 12 ? 0 : hour > 12 ? null : hour;
  if (period === "ظهر") return hour >= 1 && hour < 12 ? hour + 12 : hour;
  if (period === "بعد از ظهر" || period === "عصر") return hour < 12 ? hour + 12 : hour;
  if (period === "شب") return hour === 12 ? 0 : hour < 12 ? hour + 12 : hour;
  return hour;
}

/**
 * Pure parser. Returns null when the text is not a weekday/daily recurrence
 * with an explicit time. `tz` is the user's time zone; the first occurrence is
 * always in the future.
 */
export function parseNaturalReminder(input: string, now = new Date(), tz = "Asia/Tehran"): NaturalReminder | null {
  const t = normalizeReminderText(input);
  if (!t || t.length > 400) return null;
  const weekly = new RegExp(`^هر\\s*(?:هفته\\s*)?(${DAY_LIST})(.*)$`, "u").exec(t);
  const daily = /^هر\s*(روز|شب)(.*)$/u.exec(t);
  if (!weekly && !daily) return null;
  const rule: "daily" | "weekly" = weekly ? "weekly" : "daily";
  const rest = (weekly ? weekly[2] : daily![2]) || "";
  // Never guess a missing or ambiguous time: ask through the normal chat path instead.
  const hit = findTime(weekly ? rest : t);
  if (!hit) return null;
  let hour = hit.hour;
  let minute = hit.minute;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (hit.half) {
    if (minute !== 0) return null;
    minute = 30;
  }
  const adjusted = applyPeriod(hour, hit.period || (daily && daily[1] === "شب" ? "شب" : undefined));
  if (adjusted === null || adjusted < 0 || adjusted > 23) return null;
  hour = adjusted;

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

  let note = t.replace(
    weekly ? new RegExp(`^هر\\s*(?:هفته\\s*)?(?:${DAY_LIST})\\s*`, "u") : /^هر\s*(?:روز|شب)\s*/u,
    "",
  );
  // Remove the exact clock-time span that was parsed, never an unrelated number.
  const noteTime = findTime(note);
  if (noteTime) note = note.slice(0, noteTime.start) + " " + note.slice(noteTime.end);
  note = note
    .replace(/^(?:یادم\s*بنداز(?:ی|\s*که)?|بهم\s*بگو(?:\s*که)?|به\s*من\s*یادآوری\s*کن|یادآوری\s*کن|خبرم\s*کن|یادم\s*بیار)\s*/u, "")
    .replace(/^(?:که|به\s+من)\s+/u, "")
    .replace(/[\s،,.:؛-]+$/g, "").replace(/^[\s،,.:؛-]+/g, "").replace(/\s+/g, " ").trim();
  if (!note) note = rule === "weekly" ? "یادآوری هفتگی" : "یادآوری روزانه";
  return { note: note.slice(0, 300), when, rule };
}
