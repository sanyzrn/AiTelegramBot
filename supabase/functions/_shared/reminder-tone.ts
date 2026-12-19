/** Reminder delivery wording that follows the type of task:
 *  important meetings stay serious, exercise is motivational and medicine is kind. */

export type ReminderKind = "meeting" | "exercise" | "medicine" | "general";

/** Classify a reminder note into a tone category (most specific first). */
export function reminderKind(note: string): ReminderKind {
  const n = String(note || "");
  if (/(?:قرص|دارو|ویتامین|مکمل|آمپول|قطره|اسپری|نسخه|دوا|ویتامین)/iu.test(n)) return "medicine";
  if (/(?:ورزش|باشگاه|پیاده[‌\s-]*روی|دویدن|تمرین|یوگا|شنا|بدنسازی|دوچرخه|طناب|حرکات\s*کششی|پیاده‌روی)/iu.test(n)) return "exercise";
  if (/(?:جلسه|قرار|مصاحبه|امتحان|آزمون|کنفرانس|ارائه|پرزنتیشن|دفاع|دکتر|پزشک|سفر|پرواز|قطار|مدرسه|کلاس|اداری)/iu.test(n)) return "meeting";
  return "general";
}

/** Final reminder message text. General reminders keep the classic wording. */
export function formatReminder(note: string, kind?: ReminderKind): string {
  const text = String(note ?? "");
  switch (kind || reminderKind(text)) {
    case "meeting":
      return `⏰ یادآور مهم: ${text}\nاین مورد رو جدی بگیر؛ آماده و متمرکز برو جلو.`;
    case "exercise":
      return `💪 یادآور ورزش: ${text}\nپاشو و شروع کن؛ حتی چند دقیقه هم از صفر بهتره. تو می‌تونی! 🔥`;
    case "medicine":
      return `💊 یادآور دارو: ${text}\nحواست به خودت باشه عزیزم؛ همین الان یادت نره 🤍`;
    default:
      return `⏰ یادآور: ${text}`;
  }
}
