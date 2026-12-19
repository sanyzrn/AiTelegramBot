/** Gateway binding of the shared provider-aware grounded search (see _shared/web-search.ts). */
import { groundedSearch as grounded, searchMessage } from "../../_shared/web-search.ts";
import type { ProviderCfg } from "../../_shared/bot-config.ts";
import type { AiKeys } from "../../_shared/ai.ts";
import type { Fetcher } from "../../_shared/telegram.ts";

/** The ACTIVE provider decides the search transport; the caller supplies that user's keys. */
export function groundedSearch(
  query: string,
  system: string,
  cfg: ProviderCfg,
  keys: AiKeys,
  fetcher: Fetcher = fetch,
  opts: { timeZone?: string } = {},
) {
  return grounded(query, system, cfg, keys, fetcher, opts);
}

export { searchMessage };
