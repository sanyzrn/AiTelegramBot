/** Error-rate and timeout monitoring over the existing saeed_ai_metrics rows.
 *  The deployed schema is version-locked, so no new table or migration is used:
 *  failures already store a short error_code and the provider/model columns. */
import { faDigits } from "./format.ts";

export type MetricLike = {
  status?: string | null;
  provider?: string | null;
  model?: string | null;
  error_code?: string | null;
  created_at?: string | null;
};

export const ALERT_WINDOW_MS = 15 * 60 * 1000;
export const ALERT_COOLDOWN_MS = 10 * 60 * 1000;
export const ALERT_MIN_FAILURES = 3;
export const ALERT_MIN_TIMEOUTS = 2;
export const ERROR_RATE_THRESHOLD = 50;

export const isTimeoutCode = (code: unknown) =>
  /(?:timeout|timed[\s-]*out|deadline|abort)/i.test(String(code || ""));

export type ErrorCategory =
  | "timeout"
  | "auth"
  | "billing"
  | "rate_limit"
  | "upstream"
  | "empty"
  | "search"
  | "config"
  | "media"
  | "storage"
  | "other";

export function errorCategory(code: unknown): ErrorCategory {
  const s = String(code || "");
  if (isTimeoutCode(s)) return "timeout";
  if (/AI_402/.test(s)) return "billing";
  if (/AI_(401|403)|AI_KEY/.test(s)) return "auth";
  if (/429|AI_429|RATE/.test(s)) return "rate_limit";
  if (/AI_5\d\d/.test(s)) return "upstream";
  if (/EMPTY/.test(s)) return "empty";
  if (/SEARCH_/.test(s)) return "search";
  if (/CONFIG|CUSTOM_CONFIG|PREF|BOT_API_POOL|AI_CUSTOM/.test(s)) return "config";
  if (/FILE_|AI_MEDIA|AI_(AUDIO|IMAGE|PDF)_/.test(s)) return "media";
  if (/INSERT|SAVE_ANSWER|QUOTA|SAVE|RETRY|BOOKKEEPING/.test(s)) return "storage";
  return "other";
}

export type ModelHealth = {
  provider: string;
  model: string;
  requests: number;
  attempted: number;
  success: number;
  failed: number;
  unavailable: number;
  running: number;
  errorRate: number;
  timeouts: number;
  timeoutRate: number;
  topErrors: Array<{ code: string; count: number; category: ErrorCategory }>;
};

export type HealthSummary = {
  windowMs: number;
  requests: number;
  attempted: number;
  success: number;
  failed: number;
  unavailable: number;
  running: number;
  errorRate: number;
  timeouts: number;
  timeoutRate: number;
  topErrors: Array<{ code: string; count: number; category: ErrorCategory }>;
  byModel: ModelHealth[];
};

const pct = (part: number, total: number) =>
  total > 0 ? Math.round((part / total) * 1000) / 10 : 0;

type Bucket = {
  provider: string;
  model: string;
  requests: number;
  success: number;
  failed: number;
  unavailable: number;
  running: number;
  timeouts: number;
  errors: Map<string, number>;
};

function emptyBucket(provider: string, model: string): Bucket {
  return {
    provider,
    model,
    requests: 0,
    success: 0,
    failed: 0,
    unavailable: 0,
    running: 0,
    timeouts: 0,
    errors: new Map(),
  };
}

function addRow(bucket: Bucket, row: MetricLike) {
  bucket.requests++;
  const status = String(row.status || "");
  if (status === "success") bucket.success++;
  else if (status === "failed") {
    bucket.failed++;
    const code = String(row.error_code || "UNKNOWN").slice(0, 35);
    bucket.errors.set(code, (bucket.errors.get(code) || 0) + 1);
    if (isTimeoutCode(code)) bucket.timeouts++;
  } else if (status === "unavailable") bucket.unavailable++;
  else if (status === "running") bucket.running++;
}

function finishBucket(b: Bucket): ModelHealth {
  const attempted = b.success + b.failed;
  const topErrors = [...b.errors.entries()]
    .map(([code, count]) => ({ code, count, category: errorCategory(code) }))
    .sort((x, y) => y.count - x.count || x.code.localeCompare(y.code))
    .slice(0, 3);
  return {
    provider: b.provider,
    model: b.model,
    requests: b.requests,
    attempted,
    success: b.success,
    failed: b.failed,
    unavailable: b.unavailable,
    running: b.running,
    errorRate: pct(b.failed, attempted),
    timeouts: b.timeouts,
    timeoutRate: pct(b.timeouts, attempted),
    topErrors,
  };
}

/** Aggregate metrics rows into overall and per provider/model error rates. */
export function aggregateHealth(
  rows: MetricLike[],
  now = Date.now(),
  windowMs = 86400000,
): HealthSummary {
  const all = emptyBucket("all", "all");
  const models = new Map<string, Bucket>();
  const since = now - windowMs;
  for (const row of rows || []) {
    if (row.created_at) {
      const t = Date.parse(String(row.created_at));
      if (Number.isFinite(t) && t < since) continue;
    }
    addRow(all, row);
    const provider = String(row.provider || "unknown");
    const model = String(row.model || "unknown");
    const key = provider + "::" + model;
    let bucket = models.get(key);
    if (!bucket) {
      bucket = emptyBucket(provider, model);
      models.set(key, bucket);
    }
    addRow(bucket, row);
  }
  const byModel = [...models.values()]
    .map(finishBucket)
    .sort((a, b) => b.failed - a.failed || b.attempted - a.attempted || a.model.localeCompare(b.model));
  const overall = finishBucket(all);
  return {
    windowMs,
    requests: overall.requests,
    attempted: overall.attempted,
    success: overall.success,
    failed: overall.failed,
    unavailable: overall.unavailable,
    running: overall.running,
    errorRate: overall.errorRate,
    timeouts: overall.timeouts,
    timeoutRate: overall.timeoutRate,
    topErrors: overall.topErrors,
    byModel,
  };
}

/** Persian lines for the admin «آمار و خطاها» report. */
export function healthReportLines(h: HealthSummary): string {
  if (!h.failed && !h.timeouts)
    return `✅ خطای ثبت‌شده در ۲۴ ساعت اخیر: ۰${h.unavailable ? ` · متوقف با سقف مصرف: ${faDigits(h.unavailable)}` : ""}`;
  const lines = [
    `🚨 سلامت خطاها (۲۴ ساعت اخیر): ${faDigits(h.failed)} ناموفق از ${faDigits(h.attempted)} (${faDigits(h.errorRate)}٪) · تایم‌اوت ${faDigits(h.timeouts)} (${faDigits(h.timeoutRate)}٪)${h.unavailable ? ` · سقف مصرف ${faDigits(h.unavailable)}` : ""}`,
  ];
  for (const m of h.byModel.slice(0, 6)) {
    if (!m.failed && !m.unavailable) continue;
    const top = m.topErrors[0];
    lines.push(
      `• ${m.provider} · ${m.model}: ${faDigits(m.failed)} خطا از ${faDigits(m.attempted)} (${faDigits(m.errorRate)}٪) · تایم‌اوت ${faDigits(m.timeouts)}${top ? ` · ${top.code}×${faDigits(top.count)}` : ""}`,
    );
  }
  return lines.join("\n");
}

const lastAlert = new Map<string, number>();

/** Tests use this to isolate alert cooldown state. */
export function resetAlertCooldown() {
  lastAlert.clear();
}

export type NotifyAdmin = (text: string) => Promise<unknown>;

/** Alert the admin when the active provider/model starts failing or timing out.
 *  Never throws and never blocks the user's error reply. */
export async function maybeAlertAdminFailure(
  // deno-lint-ignore no-explicit-any
  db: any,
  opts: {
    provider: string;
    model: string;
    reason: string;
    notify: NotifyAdmin;
    now?: number;
  },
): Promise<boolean> {
  const now = opts.now ?? Date.now();
  const provider = opts.provider || "unknown";
  const model = opts.model || "unknown";
  const key = provider + "::" + model;
  if (now - (lastAlert.get(key) || 0) < ALERT_COOLDOWN_MS) return false;
  try {
    const since = new Date(now - ALERT_WINDOW_MS).toISOString();
    const { data, error } = await db
      .from("saeed_ai_metrics")
      .select("status,provider,model,error_code,created_at")
      .eq("provider", provider)
      .eq("model", model)
      .gte("created_at", since)
      .limit(500);
    if (error) return false;
    const rows = (data || []).filter(
      (r: MetricLike) => String(r.provider || "") === provider && String(r.model || "") === model,
    );
    const h = aggregateHealth(rows, now, ALERT_WINDOW_MS);
    const spike =
      (h.failed >= ALERT_MIN_FAILURES && h.errorRate >= ERROR_RATE_THRESHOLD) ||
      h.timeouts >= ALERT_MIN_TIMEOUTS;
    if (!spike) return false;
    lastAlert.set(key, now);
    const top = h.topErrors[0];
    const msg =
      `🚨 هشدار خطای Nexa\n🤖 ${provider} · ${model}\n` +
      `⚠️ ${faDigits(h.failed)} خطا از ${faDigits(h.attempted)} درخواست (${faDigits(h.errorRate)}٪) در ۱۵ دقیقه اخیر\n` +
      `⏱ تایم‌اوت: ${faDigits(h.timeouts)}\n` +
      `${top ? `🔎 بیشترین خطا: ${top.code} ×${faDigits(top.count)}\n` : ""}` +
      `🔔 آخرین خطا: ${String(opts.reason || "").slice(0, 40)}`;
    await opts.notify(msg);
    return true;
  } catch {
    return false;
  }
}
