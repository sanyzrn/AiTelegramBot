/**
 * Minute dispatcher logic (reminders, briefings, alerts, weekly cards, sweep).
 * Pure dependencies are injected so every path is unit-testable without Deno.
 */
import { isProvider, type Provider } from "./bot-config.ts";
import { nextOccurrence, type RepeatRule } from "./repeat.ts";
import { fetchCityWeather, fetchIranMarket, type CityRef, type Fetcher, type Market, type Weather } from "./briefing-sources.ts";
import { composeMorningVoice, dayQuote, type MorningFacts, type VoiceConfig } from "./morning-voice.ts";
import { briefingIntro } from "./briefing-intro.ts";
import { dayRiddle } from "./riddles.ts";
import { escapeHtml } from "./format.ts";
import { formatLocalTime, localDay, localParts, safeTimeZone, startOfLocalDay } from "./timezone.ts";
import { marketTriggered, rainLikely, tempTriggered } from "./life-watchers.ts";
import { buildWeekly } from "./life-weekly.ts";
import { runSweep, shouldSweep } from "./sweep.ts";
import { formatReminder } from "./reminder-tone.ts";
import { formatLiveSource, isStale } from "./live-sources.ts";

export type DispatchDeps = {
  // deno-lint-ignore no-explicit-any
  db: any;
  /** Plain text, optionally with the reminder's inline buttons. */
  send: (chat: number, text: string, reminderId?: number) => Promise<void>;
  /** HTML message (used for the riddle spoiler). */
  sendHtml: (chat: number, html: string) => Promise<void>;
  /** Optional voice-out for the briefing intro, using the same per-user AI credentials. */
  speak?: (chat: number, text: string, voiceCfg?: VoiceConfig) => Promise<void>;
  fetcher?: Fetcher;
  now?: () => Date;
  keys?: { gemini?: string; openrouter?: string; custom?: string };
};

const TEHRAN: CityRef = { lat: 35.6892, lon: 51.389, label: "تهران" };
const DELIVERY_LEASE_MS = 5 * 60 * 1000;
const DELIVERY_RETRY_BACKOFF_MS = 5 * 60 * 1000;

/** Per-tick caches: the market feed and each city's forecast are fetched once, not per user. */
function tickCache(deps: DispatchDeps) {
  const fetcher = deps.fetcher || fetch;
  let market: Promise<Market | null> | null = null;
  const weather = new Map<string, Promise<Weather | null>>();
  const zones = new Map<number, Promise<string>>();
  const access = new Map<number, Promise<boolean>>();
  return {
    market: () => (market ??= fetchIranMarket(fetcher, (deps.now?.() || new Date()).getTime())),
    weather: (city: CityRef) => {
      const key = `${city.lat.toFixed(3)},${city.lon.toFixed(3)}`;
      if (!weather.has(key)) weather.set(key, fetchCityWeather(city, fetcher, (deps.now?.() || new Date()).getTime()));
      return weather.get(key)!;
    },
    zone: (uid: number) => {
      if (!zones.has(uid))
        zones.set(uid, Promise.resolve(deps.db.from("saeed_ai_briefing_preferences").select("timezone").eq("telegram_user_id", uid).maybeSingle())
          .then((r: { data?: { timezone?: string } }) => safeTimeZone(r?.data?.timezone)).catch(() => safeTimeZone(null)));
      return zones.get(uid)!;
    },
    access: (uid: number) => {
      if (!access.has(uid))
        access.set(uid, Promise.resolve(deps.db.from("telegram_bot_user_access").select("enabled").eq("telegram_user_id", uid).maybeSingle())
          .then((r: { data?: { enabled?: boolean } | null; error?: unknown }) => !r?.error && r.data?.enabled !== false)
          .catch(() => false));
      return access.get(uid)!;
    },
  };
}
type Cache = ReturnType<typeof tickCache>;

export async function dispatchReminders(deps: DispatchDeps, cache: Cache = tickCache(deps)) {
  const { db } = deps;
  const now = deps.now?.() || new Date();
  const { data, error } = await db.rpc("saeed_ai_claim_due_reminders", { p_limit: 50 });
  if (error) throw Error("REMINDER_CLAIM_" + error.code);
  let sent = 0, failed = 0;
  for (const entry of data || []) {
    const { data: r, error: readError } = await db.from("saeed_ai_reminders")
      .select("id,telegram_user_id,telegram_chat_id,note,remind_at,repeat_rule,repeat_every_hours,repeat_anchor_day,canceled")
      .eq("id", entry.id).eq("status", "processing").maybeSingle();
    if (readError || !r) { failed++; continue; }
    if (r.canceled) {
      // Canceled between claim and read: release it instead of leaving it "processing" forever.
      await db.from("saeed_ai_reminders").update({ status: "sent", sent: true, lease_until: null, delivery_started_at: null }).eq("id", r.id);
      continue;
    }
    if (!await cache.access(Number(r.telegram_user_id))) {
      // The claim RPC normally filters this user. Preserve the reminder if access
      // was revoked between the claim and this read, without burning an attempt.
      await db.from("saeed_ai_reminders").update({
        status: "pending", lease_until: null, delivery_started_at: null,
        attempt_count: Math.max(0, Number(entry.attempt_count) - 1),
      }).eq("id", r.id).eq("status", "processing");
      continue;
    }
    // Compute the next occurrence BEFORE sending: a failure after a successful
    // send used to reset the row to pending and deliver it a second time.
    let next: string | null = null;
    try {
      const tz = await cache.zone(Number(r.telegram_user_id));
      next = nextOccurrence(String(r.remind_at), r.repeat_rule as RepeatRule,
        r.repeat_every_hours === null ? null : Number(r.repeat_every_hours),
        r.repeat_anchor_day === null ? null : Number(r.repeat_anchor_day), now, tz);
    } catch (e) {
      console.error("REMINDER_NEXT", r.id, e instanceof Error ? e.message : "UNKNOWN");
    }
    try {
      await deps.send(Number(r.telegram_chat_id), formatReminder(String(r.note)), Number(r.id));
    } catch (e) {
      failed++;
      const reason = e instanceof Error ? e.message.slice(0, 100) : "UNKNOWN";
      await db.from("saeed_ai_reminders").update({
        status: Number(entry.attempt_count) >= 5 ? "failed" : "pending", lease_until: null,
        delivery_started_at: null, last_error: reason,
      }).eq("id", entry.id).eq("status", "processing").eq("canceled", false);
      console.error("REMINDER_DELIVERY", entry.id, reason);
      continue;
    }
    // Delivered: never revert to pending. Retry the acknowledgement a few times.
    // The claim RPC keeps delivery_started_at set until this patch commits. If
    // every acknowledgement fails, the row is quarantined rather than reclaimed
    // after its lease and delivered a second time.
    const patch = next ? {
      remind_at: next, sent: false, status: "pending", attempt_count: 0,
      sent_at: now.toISOString(), lease_until: null, delivery_started_at: null, last_error: null,
    } : { sent: true, status: "sent", sent_at: now.toISOString(), lease_until: null, delivery_started_at: null, last_error: null };
    let acked = false;
    for (let attempt = 0; attempt < 3 && !acked; attempt++) {
      const { data: updated, error: saveError } = await db.from("saeed_ai_reminders")
        .update(patch).eq("id", r.id).eq("status", "processing").select("id");
      acked = !saveError && !!updated?.length;
    }
    if (!acked) console.error("REMINDER_ACK", r.id);
    sent++;
  }
  return { claimed: (data || []).length, sent, failed };
}

/** The morning voice follows the same provider/model settings as the user's chat AI.
 * A BYOK user gets ONLY their own provider key here: no fallback to bot-owned keys.
 */
export async function morningVoiceConfig(
  deps: Pick<DispatchDeps, "db" | "keys">,
  userId?: number,
): Promise<VoiceConfig> {
  try {
    const { data, error } = await deps.db.from("telegram_bot_config").select("setting_key,setting_value");
    if (error || !data) return {};
    const x = new Map<string, string>((data || []).map((v: { setting_key: string; setting_value: string }) => [String(v.setting_key), String(v.setting_value)]));
    const explicit = x.get("provider");
    let prefer: Provider = explicit === "openrouter" || explicit === "custom" ? explicit : "gemini";
    let geminiKey = deps.keys?.gemini || "";
    let openrouterKey = deps.keys?.openrouter || "";
    let customKey = deps.keys?.custom || "";
    let customModel = x.get("custom_model") || "";
    let customBaseUrl = x.get("custom_base_url") || "";
    let geminiModel = x.get("model") || "";
    let openrouterModel = x.get("openrouter_model") || "";
    let personalActive = false;

    if (userId && Number.isSafeInteger(userId) && userId > 0) {
      try {
        const { data: personal, error: personalError } = await deps.db.rpc("nexa_user_api_get", { p_user_id: userId });
        const row = Array.isArray(personal) ? personal[0] : personal;
        const provider = isProvider(row?.provider) ? row.provider : null;
        const key = typeof row?.api_key === "string" ? row.api_key.trim() : "";
        if (!personalError && provider && key) {
          personalActive = true;
          prefer = provider;
          geminiKey = provider === "gemini" ? key : "";
          openrouterKey = provider === "openrouter" ? key : "";
          customKey = provider === "custom" ? key : "";
          customModel = provider === "custom" ? String(row?.model || "") : "";
          customBaseUrl = provider === "custom" ? String(row?.base_url || "") : "";
        }
      } catch {
        // No personal credential (or an older test DB): use the bot-wide config.
      }
    }
    if (!personalActive) {
      // Morning briefings must use the same selected server credential as chat.
      // BYOK users above never see or consume this bot-owned pool.
      const { data: chosen, error: chosenError } = await deps.db.rpc("nexa_admin_api_active");
      if (chosenError) throw Error("BOT_API_POOL_READ");
      const row = Array.isArray(chosen) ? chosen[0] : chosen;
      if (row) {
        const provider = isProvider(row.provider) ? row.provider : null;
        const key = typeof row.api_key === "string" ? row.api_key.trim() : "";
        if (!provider || !key || !String(row.model || "").trim()) throw Error("BOT_API_POOL_INVALID");
        prefer = provider;
        geminiKey = provider === "gemini" ? key : "";
        openrouterKey = provider === "openrouter" ? key : "";
        customKey = provider === "custom" ? key : "";
        if (provider === "gemini") geminiModel = row.model;
        if (provider === "openrouter") openrouterModel = row.model;
        customModel = provider === "custom" ? String(row.model) : "";
        customBaseUrl = provider === "custom" ? String(row.base_url || "") : "";
      }
    }
    // Provider-first: the active provider is the only one ever called.
    if (prefer === "custom") { geminiKey = ""; openrouterKey = ""; }

    return {
      geminiKey: geminiKey || undefined,
      openrouterKey: openrouterKey || undefined,
      geminiModel: geminiModel || undefined,
      openrouterModel: openrouterModel || undefined,
      customKey: customKey || undefined,
      customModel: customModel || undefined,
      customBaseUrl: customBaseUrl || undefined,
      prefer,
    };
  } catch {
    return {};
  }
}

export async function dispatchBriefings(deps: DispatchDeps, cache: Cache = tickCache(deps)) {
  const { db } = deps;
  const { data, error } = await db.rpc("saeed_ai_claim_briefings", { p_limit: 6 });
  if (error) throw Error("BRIEF_CLAIM_" + error.code);
  let sent = 0, failed = 0;
  for (const item of data || []) {
    const uid = Number(item.telegram_user_id), chat = Number(item.telegram_chat_id);
    const voiceCfg = await morningVoiceConfig(deps, uid);
    const now = deps.now?.() || new Date();
    let delivered = false;
    try {
      const { data: p, error: prefError } = await db.from("saeed_ai_briefing_preferences")
        .select("enabled,timezone,city,city_lat,city_lon,city_label,voice").eq("telegram_user_id", uid).maybeSingle();
      if (prefError) throw Error("BRIEF_PREF");
      if (!p?.enabled || !await cache.access(uid)) {
        // Do not leave a claimed row quarantined merely because its owner opted
        // out or was disabled. Nothing was generated or delivered.
        await db.from("saeed_ai_briefing_preferences")
          .update({ lease_until: null, delivery_started_at: null }).eq("telegram_user_id", uid);
        continue;
      }
      const tz = safeTimeZone(p.timezone);
      const [tasks, rems, expenses] = await Promise.all([
        db.from("saeed_ai_tasks").select("task").eq("telegram_user_id", uid).eq("done", false).order("id").limit(6),
        db.from("saeed_ai_reminders").select("note,remind_at").eq("telegram_user_id", uid).eq("sent", false).eq("canceled", false).order("remind_at").limit(25),
        db.from("saeed_ai_expenses").select("amount_toman").eq("telegram_user_id", uid).gte("created_at", new Date(now.getTime() - 86400000).toISOString()).limit(200),
      ]);
      if (tasks.error || rems.error || expenses.error) throw Error("BRIEF_READ");
      const day = String(item.local_day);
      const start = startOfLocalDay(day, tz).getTime();
      const todayRems = (rems.data || []).filter((r: { remind_at: string }) => {
        const at = new Date(r.remind_at).getTime();
        return at >= start && at < start + 86400000;
      }).slice(0, 7);
      const total = (expenses.data || []).reduce((sum: bigint, x: { amount_toman: string | number }) => sum + BigInt(x.amount_toman), 0n);
      const city: CityRef = p.city_lat !== null && p.city_lat !== undefined && p.city_lon !== null && p.city_lon !== undefined
        ? { lat: Number(p.city_lat), lon: Number(p.city_lon), label: String(p.city_label || "شهر تو") } : TEHRAN;
      const dayLabel = new Intl.DateTimeFormat("fa-IR", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(now);
      const [weather, market] = await Promise.all([cache.weather(city), cache.market()]);
      // Six users per claim: weather/market 6.5s (shared per tick) + shared AI deadline 7s + Telegram send
      // per user, with headroom for database IO, stay below the five-minute lease.
      const facts: MorningFacts = {
        dayLabel, cityLabel: city.label,
        weather: weather?.values ? { ...weather.values } : null,
        tasks: (tasks.data || []).map((x: { task: string }) => String(x.task)),
        reminders: todayRems.map((r: { note: string; remind_at: string }) => ({ note: String(r.note), time: formatLocalTime(new Date(r.remind_at), tz) })),
        expense: total > 0n ? total.toLocaleString("fa-IR") + " تومان" : null,
        marketKnown: !!market,
      };
      const voice = await composeMorningVoice(voiceCfg, facts, deps.fetcher || fetch);
      // briefingIntro supplies the deterministic fallbackIntro without repeating the sourced weather.
      const intro = briefingIntro(voice, facts);
      const { signoff } = dayQuote(day);
      const body = [
        `☀️ صبح‌نامه ${dayLabel}`,
        intro,
        todayRems.length ? "⏰ یادآورهای امروز:\n" + todayRems.map((x: { note: string; remind_at: string }) => "• " + x.note + "، " + formatLocalTime(new Date(x.remind_at), tz)).join("\n") : "",
        (tasks.data || []).length ? "✅ کارهای باز:\n" + (tasks.data || []).map((x: { task: string }) => "• " + x.task).join("\n") : "",
        total > 0n ? `💰 خرج ثبت‌شده ۲۴ ساعت گذشته${(expenses.data || []).length === 200 ? " (۲۰۰ مورد اخیر)" : ""}: ${total.toLocaleString("fa-IR")} تومان` : "",
        weather?.line || "🌤 آب‌وهوا: منبع معتبر فعلاً در دسترس نیست.",
        market?.line || "",
        signoff,
        "اگه دوست نداشتی، فقط بگو «صبح‌نامه خاموش» 🌙",
      ].filter(Boolean).join("\n\n");
      await deps.send(chat, body);
      delivered = true;
      let acked = false;
      for (let attempt = 0; attempt < 3 && !acked; attempt++) {
        const { data: updated, error: saveError } = await db.from("saeed_ai_briefing_preferences")
          .update({ last_sent_day: day, lease_until: null, delivery_started_at: null })
          .eq("telegram_user_id", uid).eq("enabled", true).select("telegram_user_id");
        acked = !saveError && !!updated?.length;
      }
      // delivery_started_at remains set if the database cannot acknowledge a
      // known Telegram success, so an expired lease cannot resend the briefing.
      if (!acked) console.error("BRIEF_ACK", uid);
      sent++;
      // Extras never fail the (already delivered) briefing.
      const riddle = dayRiddle(day);
      try {
        await deps.sendHtml(chat, `🎲 چالش امروز: ${escapeHtml(riddle.question)}\nجواب: <tg-spoiler>${escapeHtml(riddle.answer)}</tg-spoiler>`);
      } catch (e) {
        console.error("BRIEF_RIDDLE", uid, e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN");
      }
      // Voice-out is the dedicated Gemini TTS engine: with OpenRouter active
      // there is no hidden Gemini call — the briefing stays text-only.
      if (p.voice && deps.speak && voiceCfg.prefer === "gemini") {
        try {
          await deps.speak(chat, intro + " " + signoff, voiceCfg);
        } catch (e) {
          console.error("BRIEF_VOICE", uid, e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN");
        }
      }
    } catch (e) {
      failed++;
      if (!delivered) {
        // A known pre-delivery failure may retry, but not on every minute of the
        // send window. An ambiguous post-delivery failure stays quarantined.
        await db.from("saeed_ai_briefing_preferences").update({
          lease_until: new Date(now.getTime() + DELIVERY_RETRY_BACKOFF_MS).toISOString(), delivery_started_at: null,
        }).eq("telegram_user_id", uid);
      }
      console.error("BRIEF_DELIVERY", uid, e instanceof Error ? e.message.slice(0, 80) : "UNKNOWN");
    }
  }
  return { claimed: (data || []).length, sent, failed };
}

type WatcherState = { id: number; lease_until?: string | null; delivery_started_at?: string | null };

/** Lease without consuming the alert. An in-flight marker is never reclaimed automatically. */
async function claimWatcher(db: DispatchDeps["db"], w: WatcherState, now: Date): Promise<string | null> {
  if (w.delivery_started_at || (w.lease_until && Date.parse(w.lease_until) > now.getTime())) return null;
  const startedAt = now.toISOString();
  let claim = db.from("saeed_ai_watchers").update({
    lease_until: new Date(now.getTime() + DELIVERY_LEASE_MS).toISOString(), delivery_started_at: startedAt,
  }).eq("id", w.id).eq("active", true).is("delivery_started_at", null);
  claim = w.lease_until ? claim.eq("lease_until", w.lease_until) : claim.is("lease_until", null);
  const { data, error } = await claim.select("id");
  if (error) console.error("WATCH_CLAIM", w.id, String(error.code || "UNKNOWN"));
  return !error && data?.length ? startedAt : null;
}

async function finishWatcher(db: DispatchDeps["db"], id: number, startedAt: string, patch: Record<string, unknown>) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await db.from("saeed_ai_watchers").update({
      ...patch, lease_until: null, delivery_started_at: null,
    }).eq("id", id).eq("delivery_started_at", startedAt).select("id");
    if (!error && data?.length) return true;
  }
  return false;
}

async function releaseWatcher(db: DispatchDeps["db"], id: number, startedAt: string, now: Date) {
  await db.from("saeed_ai_watchers").update({
    lease_until: new Date(now.getTime() + DELIVERY_RETRY_BACKOFF_MS).toISOString(), delivery_started_at: null,
  }).eq("id", id).eq("delivery_started_at", startedAt);
}

/** Market alerts every 10 minutes and rain alerts at 07:00 local time. At most once per alert. */
export async function dispatchWatchers(deps: DispatchDeps, cache: Cache = tickCache(deps)) {
  const { db } = deps;
  const now = deps.now?.() || new Date();
  let fired = 0;
  if (now.getUTCMinutes() % 10 === 0) {
    const { data: market, error } = await db.from("saeed_ai_watchers").select("id,telegram_user_id,telegram_chat_id,kind,threshold,note,lease_until,delivery_started_at")
      .eq("active", true).in("kind", ["usd_above", "usd_below", "gold_above", "gold_below"]).limit(200);
    if (error) throw Error("WATCH_READ");
    if ((market || []).length) {
      const marketData = await cache.market();
      const quote = marketData?.values;
      for (const w of market || []) {
        if (!quote || !marketTriggered(w.kind, Number(w.threshold), quote)) continue;
        if (!await cache.access(Number(w.telegram_user_id))) continue;
        const startedAt = await claimWatcher(db, w, now);
        if (!startedAt) continue;
        const value = w.kind.startsWith("usd") ? quote.usd : quote.gold;
        const tz = await cache.zone(Number(w.telegram_user_id));
        const prov = marketData
          ? "\n" + formatLiveSource({
            title: "منبع: Navasan-API، غیررسمی", uri: marketData.source, publishedAt: marketData.updatedAt,
            stale: isStale(marketData.updatedAt, now, 6 * 3600000),
          }, now, tz)
          : "";
        try {
          await deps.send(Number(w.telegram_chat_id), `🔔 هشدار: ${w.note}!\nنرخ فعلی: ${Number(value).toLocaleString("fa-IR")} تومان (منبع: Navasan-API، غیررسمی)` + prov);
        } catch (e) {
          await releaseWatcher(db, w.id, startedAt, now);
          console.error("WATCH_SEND", w.id, e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN");
          continue;
        }
        const acked = await finishWatcher(db, w.id, startedAt, { active: false, fired_at: now.toISOString() });
        if (!acked) console.error("WATCH_ACK", w.id);
        fired++;
      }
    }
  }
  const { data: rain, error: rainError } = await db.from("saeed_ai_watchers")
    .select("id,telegram_user_id,telegram_chat_id,kind,threshold,note,recurring,target_day,last_fired_day,lease_until,delivery_started_at")
    .eq("active", true).in("kind", ["rain", "temp_below", "temp_above"]).limit(200);
  if (rainError) throw Error("WATCH_READ");
  for (const w of rain || []) {
    const uid = Number(w.telegram_user_id);
    const tz = await cache.zone(uid);
    const local = localParts(now, tz);
    const today = localDay(now, tz);
    if (w.target_day && today > w.target_day) {
      await db.from("saeed_ai_watchers").update({ active: false }).eq("id", w.id);
      continue;
    }
    if (local.hour !== 7 || (w.target_day && today !== w.target_day) || w.last_fired_day === today) continue;
    if (!await cache.access(uid)) continue;
    const { data: p } = await db.from("saeed_ai_briefing_preferences").select("city_lat,city_lon,city_label").eq("telegram_user_id", uid).maybeSingle();
    const city: CityRef = p?.city_lat != null && p?.city_lon != null ? { lat: Number(p.city_lat), lon: Number(p.city_lon), label: String(p.city_label || "شهر تو") } : TEHRAN;
    // Generate and validate the forecast before leasing or consuming any state.
    const weather = await cache.weather(city);
    if (!weather?.values) continue;
    const isTemp = w.kind === "temp_above" || w.kind === "temp_below";
    if (isTemp ? !tempTriggered(w.kind, Number(w.threshold), weather.values.temp) : !rainLikely(weather.values.rain)) continue;
    const startedAt = await claimWatcher(db, w, now);
    if (!startedAt) continue;
    try {
      await deps.send(
        Number(w.telegram_chat_id),
        (isTemp
          ? `🌡 ${w.note}\nدمای فعلی ${city.label}: ${Math.round(weather.values.temp).toLocaleString("fa-IR")}° (منبع: Open-Meteo)\n`
          : `☔ ${w.note}\nاحتمال بارش امروز در ${city.label}: ${Math.round(weather.values.rain).toLocaleString("fa-IR")}٪ (منبع: Open-Meteo)\n`) +
          formatLiveSource({
            title: "منبع: Open-Meteo", uri: weather.source, publishedAt: weather.updatedAt,
            stale: isStale(weather.updatedAt, now, 6 * 3600000),
          }, now, tz),
      );
    } catch (e) {
      await releaseWatcher(db, w.id, startedAt, now);
      console.error("WATCH_SEND", w.id, e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN");
      continue;
    }
    const acked = await finishWatcher(db, w.id, startedAt, {
      last_fired_day: today, ...(!isTemp && w.target_day ? { active: false } : {}),
    });
    if (!acked) console.error("WATCH_ACK", w.id);
    fired++;
  }
  return { fired };
}

/** «خلاصه هفته» on Friday 20:00 local time for users who opted in. */
export async function dispatchWeekly(deps: DispatchDeps, cache: Cache = tickCache(deps)) {
  const { db } = deps;
  const now = deps.now?.() || new Date();
  const { data, error } = await db.from("saeed_ai_briefing_preferences")
    .select("telegram_user_id,telegram_chat_id,timezone,last_weekly_day,weekly_lease_until,weekly_delivery_started_at").eq("weekly_enabled", true).limit(500);
  if (error) throw Error("WEEKLY_READ");
  let sent = 0;
  for (const p of data || []) {
    if (sent >= 10) break;
    const tz = safeTimeZone(p.timezone);
    const local = localParts(now, tz);
    const today = localDay(now, tz);
    if (local.weekday !== 5 || local.hour !== 20 || p.last_weekly_day === today) continue;
    if (p.weekly_delivery_started_at || (p.weekly_lease_until && Date.parse(p.weekly_lease_until) > now.getTime())) continue;
    if (!await cache.access(Number(p.telegram_user_id))) continue;
    let startedAt: string | null = null;
    let delivered = false;
    try {
      // Build first: a source/read failure must not consume this week's card.
      const card = await buildWeekly({ db, tg: async () => undefined, send: async () => undefined }, Number(p.telegram_user_id), now);
      startedAt = now.toISOString();
      let claim = db.from("saeed_ai_briefing_preferences").update({
        weekly_lease_until: new Date(now.getTime() + DELIVERY_LEASE_MS).toISOString(),
        weekly_delivery_started_at: startedAt,
      }).eq("telegram_user_id", p.telegram_user_id).eq("weekly_enabled", true).is("weekly_delivery_started_at", null);
      claim = p.last_weekly_day ? claim.eq("last_weekly_day", p.last_weekly_day) : claim.is("last_weekly_day", null);
      claim = p.weekly_lease_until ? claim.eq("weekly_lease_until", p.weekly_lease_until) : claim.is("weekly_lease_until", null);
      const { data: claimed, error: claimError } = await claim.select("telegram_user_id");
      if (claimError || !claimed?.length) { startedAt = null; continue; }
      await deps.send(Number(p.telegram_chat_id), card + "\n\nخاموش‌کردن: «خلاصه هفته خاموش»");
      delivered = true;
      let acked = false;
      for (let attempt = 0; attempt < 3 && !acked; attempt++) {
        const { data: updated, error: saveError } = await db.from("saeed_ai_briefing_preferences").update({
          last_weekly_day: today, weekly_lease_until: null, weekly_delivery_started_at: null,
        }).eq("telegram_user_id", p.telegram_user_id).eq("weekly_delivery_started_at", startedAt).select("telegram_user_id");
        acked = !saveError && !!updated?.length;
      }
      if (!acked) console.error("WEEKLY_ACK", p.telegram_user_id);
      sent++;
    } catch (e) {
      // Release the lease only when delivery did not happen; a failed ack after
      // a successful send must stay quarantined instead of resending the card.
      if (startedAt && !delivered) {
        await db.from("saeed_ai_briefing_preferences").update({
          weekly_lease_until: new Date(now.getTime() + DELIVERY_RETRY_BACKOFF_MS).toISOString(), weekly_delivery_started_at: null,
        }).eq("telegram_user_id", p.telegram_user_id).eq("weekly_delivery_started_at", startedAt);
      }
      console.error("WEEKLY_SEND", p.telegram_user_id, e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN");
    }
  }
  return { sent };
}

/** One dispatcher tick: every section is isolated so one failure cannot starve the others. */
export async function runTick(deps: DispatchDeps) {
  const cache = tickCache(deps);
  const result: Record<string, unknown> = {};
  const sections: Array<[string, () => Promise<unknown>]> = [
    ["reminders", () => dispatchReminders(deps, cache)],
    ["briefings", () => dispatchBriefings(deps, cache)],
    ["watchers", () => dispatchWatchers(deps, cache)],
    ["weekly", () => dispatchWeekly(deps, cache)],
  ];
  let ok = true;
  for (const [name, run] of sections) {
    try {
      result[name] = await run();
    } catch (e) {
      ok = false;
      result[name] = { error: e instanceof Error ? e.message.slice(0, 60) : "UNKNOWN" };
      console.error("DISPATCH", name, result[name]);
    }
  }
  const now = deps.now?.() || new Date();
  if (shouldSweep(now)) result.sweep_failed = await runSweep(deps.db, now.getTime());
  return { ok, ...result };
}
