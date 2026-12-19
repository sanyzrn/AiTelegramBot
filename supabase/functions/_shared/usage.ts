/** Daily token/cost accounting and the pre-request cost guard.
 *  Uses the existing saeed_ai_metrics token columns and created_at index, so no
 *  schema change is needed. Users with a personal API key (and the admin) are
 *  exempt, like the existing daily message quota. */
import { faDigits } from "./format.ts";
import { localDay, startOfLocalDay } from "./timezone.ts";
import type { Provider } from "./bot-config.ts";

export type UsagePrice = { inputPerM: number; outputPerM: number };
export type UsagePrices = Record<Provider, UsagePrice>;

export const DEFAULT_DAILY_TOKEN_LIMIT = 500_000;
export const DEFAULT_DAILY_COST_LIMIT_USD = 1;
/** Rough estimates per million tokens; override with the env vars below. */
export const DEFAULT_PRICES: UsagePrices = {
  gemini: { inputPerM: 0.15, outputPerM: 0.6 },
  openrouter: { inputPerM: 0.3, outputPerM: 1.2 },
  custom: { inputPerM: 0.5, outputPerM: 1.5 },
};

/** Safe in Node tests too: reads Deno.env only when it exists. */
function envValue(name: string): string {
  try {
    const deno = (globalThis as unknown as {
      Deno?: { env?: { get?: (key: string) => string | undefined } };
    }).Deno;
    return deno?.env?.get?.(name) || "";
  } catch {
    return "";
  }
}

function numEnv(name: string, fallback: number): number {
  const raw = envValue(name).trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function usagePolicy(overrides?: {
  tokenLimit?: number;
  costLimitUsd?: number;
  prices?: UsagePrices;
}): { tokenLimit: number; costLimitUsd: number; prices: UsagePrices } {
  return {
    tokenLimit: overrides?.tokenLimit ??
      numEnv("DAILY_TOKEN_LIMIT", DEFAULT_DAILY_TOKEN_LIMIT),
    costLimitUsd: overrides?.costLimitUsd ??
      numEnv("DAILY_COST_LIMIT_USD", DEFAULT_DAILY_COST_LIMIT_USD),
    prices: overrides?.prices ?? {
      gemini: {
        inputPerM: numEnv("PRICE_GEMINI_INPUT_PER_M", DEFAULT_PRICES.gemini.inputPerM),
        outputPerM: numEnv("PRICE_GEMINI_OUTPUT_PER_M", DEFAULT_PRICES.gemini.outputPerM),
      },
      openrouter: {
        inputPerM: numEnv("PRICE_OPENROUTER_INPUT_PER_M", DEFAULT_PRICES.openrouter.inputPerM),
        outputPerM: numEnv("PRICE_OPENROUTER_OUTPUT_PER_M", DEFAULT_PRICES.openrouter.outputPerM),
      },
      custom: {
        inputPerM: numEnv("PRICE_CUSTOM_INPUT_PER_M", DEFAULT_PRICES.custom.inputPerM),
        outputPerM: numEnv("PRICE_CUSTOM_OUTPUT_PER_M", DEFAULT_PRICES.custom.outputPerM),
      },
    },
  };
}

/** Estimated USD for one provider's tokens (rough, env-overridable). */
export function estimateCostUsd(
  provider: string,
  model: string,
  input: number,
  output: number,
  prices?: UsagePrices,
): number {
  void model;
  const p = prices || usagePolicy().prices;
  const key: Provider = provider === "gemini" || provider === "custom" ? provider : "openrouter";
  const price = p[key] || { inputPerM: 0, outputPerM: 0 };
  const i = Math.max(0, Number(input || 0) || 0);
  const o = Math.max(0, Number(output || 0) || 0);
  return (i * price.inputPerM + o * price.outputPerM) / 1_000_000;
}

export type UsageRow = {
  provider?: string | null;
  model?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  status?: string | null;
  created_at?: string | null;
};

export type UsageSnapshot = {
  day: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  tokenLimit: number;
  costLimitUsd: number;
  tokenRatio: number;
  costRatio: number;
  ratio: number;
  allowed: boolean;
  warning: boolean;
  exempt: boolean;
  unavailable: boolean;
};

/** Pure snapshot from rows already scoped to one user and one Tehran day. */
export function usageSnapshot(
  rows: UsageRow[],
  opts: {
    now?: number;
    prices?: UsagePrices;
    tokenLimit?: number;
    costLimitUsd?: number;
    exempt?: boolean;
  } = {},
): UsageSnapshot {
  const now = opts.now ?? Date.now();
  const day = localDay(new Date(now), "Asia/Tehran");
  const policy = usagePolicy({
    tokenLimit: opts.tokenLimit,
    costLimitUsd: opts.costLimitUsd,
    prices: opts.prices,
  });
  let inputTokens = 0,
    outputTokens = 0,
    costUsd = 0;
  for (const row of rows || []) {
    const input = Math.max(0, Number(row.input_tokens || 0) || 0);
    const output = Math.max(0, Number(row.output_tokens || 0) || 0);
    inputTokens += input;
    outputTokens += output;
    costUsd += estimateCostUsd(
      String(row.provider || "openrouter"),
      String(row.model || ""),
      input,
      output,
      policy.prices,
    );
  }
  const tokens = inputTokens + outputTokens;
  const tokenRatio = policy.tokenLimit > 0 ? tokens / policy.tokenLimit : 0;
  const costRatio = policy.costLimitUsd > 0 ? costUsd / policy.costLimitUsd : 0;
  const ratio = Math.max(tokenRatio, costRatio);
  const off = policy.tokenLimit <= 0 && policy.costLimitUsd <= 0;
  const exempt = !!opts.exempt || off;
  const allowed = exempt ||
    ((policy.tokenLimit <= 0 || tokens < policy.tokenLimit) &&
      (policy.costLimitUsd <= 0 || costUsd < policy.costLimitUsd));
  return {
    day,
    tokens,
    inputTokens,
    outputTokens,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    tokenLimit: policy.tokenLimit,
    costLimitUsd: policy.costLimitUsd,
    tokenRatio,
    costRatio,
    ratio,
    allowed,
    warning: !exempt && allowed && ratio >= 0.8,
    exempt,
    unavailable: false,
  };
}

/** Snapshot for a failed usage read: never treated as zero usage. */
export function usageUnavailableSnapshot(now = Date.now()): UsageSnapshot {
  const day = localDay(new Date(now), "Asia/Tehran");
  const policy = usagePolicy();
  return {
    day,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    tokenLimit: policy.tokenLimit,
    costLimitUsd: policy.costLimitUsd,
    tokenRatio: 0,
    costRatio: 0,
    ratio: 0,
    allowed: false,
    warning: false,
    exempt: false,
    unavailable: true,
  };
}

/** Rows for this user from the start of today (Asia/Tehran). */
export async function readDailyUsage(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  now = Date.now(),
): Promise<UsageRow[]> {
  const day = localDay(new Date(now), "Asia/Tehran");
  const since = startOfLocalDay(day, "Asia/Tehran").toISOString();
  const { data, error } = await db
    .from("saeed_ai_metrics")
    .select("provider,model,input_tokens,output_tokens,status,created_at")
    .eq("telegram_user_id", id)
    .gte("created_at", since)
    .limit(5000);
  if (error) {
    console.error("USAGE_READ", error.code);
    throw Error("USAGE_READ");
  }
  return (data || []) as UsageRow[];
}

/** Check whether this user may start another admin-key AI request.
 *  Personal BYOK users and the admin are exempt and skip the DB read. */
export async function checkUsage(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  opts: {
    personal?: boolean;
    admin?: boolean;
    now?: number;
    prices?: UsagePrices;
  } = {},
): Promise<UsageSnapshot> {
  const now = opts.now ?? Date.now();
  if (opts.personal || opts.admin) {
    return usageSnapshot([], { now, prices: opts.prices, exempt: true });
  }
  let rows: UsageRow[];
  try {
    rows = await readDailyUsage(db, id, now);
  } catch (usageError) {
    console.error("USAGE_CHECK", usageError instanceof Error ? usageError.message.slice(0, 80) : "ERR");
    return usageUnavailableSnapshot(now);
  }
  return usageSnapshot(rows, { now, prices: opts.prices });
}

/** User-facing message when the daily token/cost cap is reached. */
export function usageLimitMessage(s: UsageSnapshot): string {
  const parts: string[] = [];
  if (s.tokenLimit > 0 && s.tokens >= s.tokenLimit)
    parts.push(`${faDigits(s.tokens.toLocaleString("en-US"))} توکن`);
  if (s.costLimitUsd > 0 && s.costUsd >= s.costLimitUsd)
    parts.push(`$${s.costUsd.toFixed(2)} هزینه تخمینی`);
  return (
    `⚠️ سقف مصرف امروزت پر شد (${parts.join(" · ") || "سقف روزانه"}). فردا دوباره در خدمتم. 😊\n` +
    "اگه API شخصی خودت رو وصل کنی، محدودیت مصرف نداری."
  );
}

const warned = new Set<string>();

/** One near-limit warning per user per day (best effort per isolate). */
export function claimUsageWarning(userId: number, day: string): boolean {
  const key = `${userId}:${day}`;
  if (warned.has(key)) return false;
  warned.add(key);
  return true;
}

/** Temporary message when usage cannot be read: no paid request is started. */
export function usageUnavailableMessage(): string {
  return (
    "⚠️ الان نمی‌تونم آمار مصرف امروزت رو بخونم؛ برای اینکه چیزی از سهمیه‌ات کم نشه، " +
    "درخواست رو شروع نکردم. چند لحظه بعد دوباره امتحان کن. 🙏"
  );
}

/** Short warning sent once when usage crosses 80% of the daily cap. */
export function usageWarningMessage(s: UsageSnapshot): string {
  const pct = Math.min(100, Math.round(s.ratio * 100));
  return (
    `⚠️ مصرف امروزت به ${faDigits(pct)}٪ سقف رسید (${faDigits(s.tokens.toLocaleString("en-US"))} توکن · $${s.costUsd.toFixed(3)} تخمینی). ` +
    "مراقب باش سهمیه‌ات وسط کار تموم نشه."
  );
}
