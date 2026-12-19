/** Followable live answers: real source link and check time are always shown.
 *  Publication/update time is shown only when known and never mixed with the
 *  check time. Stale data is labelled; missing sources never become numbers/links. */
export type LiveSource = {
  title?: string;
  uri: string;
  /** Publication/update time supplied by the source itself, if known. */
  publishedAt?: string | null;
  stale?: boolean;
};

const faTime = (d: Date | number | string, tz = "Asia/Tehran"): string => {
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(+date)) return "";
  return new Intl.DateTimeFormat("fa-IR", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(date);
};

/** One source block with separate check time and (when known) update time. */
/** A link is shown only when it is a real https URL; never invent one. */
export function validSourceUri(uri: unknown): string | null {
  const value = String(uri ?? "").trim();
  return /^https:\/\/[^\s<>"']+$/i.test(value) ? value : null;
}

export function formatLiveSource(source: LiveSource, checkedAt: Date | number = Date.now(), tz = "Asia/Tehran"): string {
  const link = validSourceUri(source.uri);
  const lines = [
    (source.title || "منبع").trim(),
    link || "🔗 منبع معتبر در دسترس نیست (لینکی ثبت نشده)",
    `⏱ زمان بررسی: ${faTime(checkedAt, tz)}`,
  ];
  const published = source.publishedAt ? new Date(source.publishedAt) : null;
  lines.push(published && !isNaN(+published)
    ? `🕒 زمان انتشار/به‌روزرسانی: ${faTime(published, tz)}`
    : "🕒 زمان انتشار/به‌روزرسانی منبع مشخص نیست");
  if (source.stale) lines.push("⚠️ این داده قدیمی است؛ قبل از تصمیم‌گیری دوباره بررسی کن.");
  return lines.join("\n");
}

export function formatLiveSources(
  sources: LiveSource[],
  opts: { checkedAt?: Date | number; tz?: string } = {},
): string {
  const checkedAt = opts.checkedAt ?? Date.now();
  const tz = opts.tz || "Asia/Tehran";
  const valid = sources.filter((s) => s && typeof s === "object");
  if (!valid.length) {
    return "\n\n📚 منابع: منبع معتبری برای این پاسخ ثبت نشده.";
  }
  return "\n\n📚 منابع:\n" + valid.map((s) => formatLiveSource(s, checkedAt, tz)).join("\n\n");
}

/** True when `updatedAt` is unreasonably older than the check time. */
export function isStale(updatedAt: string | number | Date | null | undefined, now: Date | number, maxAgeMs: number): boolean {
  if (!updatedAt) return false;
  const t = updatedAt instanceof Date ? updatedAt.getTime() : typeof updatedAt === "number" ? updatedAt : Date.parse(updatedAt);
  return Number.isFinite(t) && now.valueOf() - t > maxAgeMs;
}

export function checkTimeLabel(now: Date | number = Date.now(), tz = "Asia/Tehran"): string {
  return `⏱ زمان بررسی: ${faTime(now, tz)}`;
}
