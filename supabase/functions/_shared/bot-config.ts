/** Runtime model/provider configuration from telegram_bot_config, cached per isolate. */
import { pickSearchModel } from "./web-search.ts";

export type Provider = "gemini" | "openrouter" | "custom";
export const isProvider = (v: unknown): v is Provider => v === "gemini" || v === "openrouter" || v === "custom";

export type BotConfig = {
  provider: Provider;
  gemini: string;
  openrouter: string;
  /** Custom OpenAI-compatible provider: model id and base URL (https://host/v1). */
  custom: string;
  customBaseUrl: string;
  search: string;
  daily: number;
  /** Google Search grounding for ordinary chat; admin-switchable, off by
   *  default. Explicit live-fact questions already route to the «آنلاین» tool
   *  with sources; grounding every ordinary message adds latency and cost.
   *  Only effective while Gemini is the active provider. */
  chatSearch: boolean;
};

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_OPENROUTER_MODEL = "google/gemma-4-26b-a4b-it:free";
/** The slice of BotConfig every request adapter needs. */
export type ProviderCfg = Pick<BotConfig, "provider" | "gemini" | "openrouter"> & {
  custom?: string;
  customBaseUrl?: string;
  search?: string;
};

const TTL_MS = 30000;
let cache: { at: number; value: BotConfig } | null = null;

/**
 * An explicit `provider` row always wins. When it is missing (fresh install),
 * the hint picks whichever provider actually has a key configured, so the bot
 * never boots into a provider it cannot call.
 */
export function parseBotConfig(
  rows: Array<{ setting_key: string; setting_value: string }>,
  hint: { preferProvider?: "gemini" | "openrouter" } = {},
): BotConfig {
  const x = new Map(rows.map((v) => [v.setting_key, v.setting_value]));
  const daily = Number(x.get("daily_limit") ?? 40);
  const explicit = x.get("provider");
  const provider = isProvider(explicit)
    ? explicit
    : (hint.preferProvider === "gemini" ? "gemini" : "openrouter");
  return {
    provider,
    gemini: x.get("model") || DEFAULT_GEMINI_MODEL,
    openrouter: x.get("openrouter_model") || DEFAULT_OPENROUTER_MODEL,
    custom: x.get("custom_model") || "",
    customBaseUrl: x.get("custom_base_url") || "",
    search: pickSearchModel(x.get("search_model") || x.get("model")),
    daily: Number.isFinite(daily) ? daily : 40,
    chatSearch: x.get("chat_search") === "on",
  };
}

/** A 30-second cache removes several config round trips from every request. */
// deno-lint-ignore no-explicit-any
export async function readBotConfig(
  db: any,
  now = Date.now(),
  hint: { preferProvider?: "gemini" | "openrouter" } = {},
): Promise<BotConfig> {
  if (cache && now - cache.at < TTL_MS) return { ...cache.value };
  const { data, error } = await db.from("telegram_bot_config").select("setting_key,setting_value");
  if (error) throw Error("CONFIG");
  const value = parseBotConfig(data || [], hint);
  cache = { at: now, value };
  return { ...value };
}

export function clearBotConfigCache() {
  cache = null;
}
