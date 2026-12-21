/** Optional, no-key daily briefing sources. Never label stale/unknown market data live. */
export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type Weather = { line: string; source: string; updatedAt: string; values?: { temp: number; low: number; high: number; rain: number; clothing: string } };
export type Market = { line: string; source: string; updatedAt: string; values?: { usd?: number; gold?: number } };
/** A verified city: geocoded coordinates plus a human-readable label. */
export type CityRef = { lat: number; lon: number; label: string; timezone?: string };
const weatherSource = 'https://open-meteo.com/';
const marketSource = 'https://github.com/HosseinOdd/Navasan-API';
const rawBase = 'https://raw.githubusercontent.com/HosseinOdd/Navasan-API/main/data/';
const fa = (n: number) => n.toLocaleString('fa-IR', { maximumFractionDigits: 1 });
const faStamp = (d: Date | number | string, tz = 'Asia/Tehran'): string => {
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(+date)) return '';
  return new Intl.DateTimeFormat('fa-IR', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(date);
};
const fresh = (stamp: unknown, now: number, maxAgeMs: number): number | null => {
  const ts = Number(stamp);
  if (!Number.isFinite(ts) || ts < 1700000000) return null;
  const ms = ts * 1000;
  return ms <= now + 120000 && ms >= now - maxAgeMs ? ms : null;
};
async function json(url: string, fetcher: Fetcher): Promise<any> {
  const r = await fetcher(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6500) });
  if (!r.ok) throw new Error(`SOURCE_HTTP_${r.status}`);
  const body = await r.text();
  if (body.length > 250000) throw new Error('SOURCE_OVERSIZED');
  return JSON.parse(body);
}
/** Resolve a free-text city name via the no-key Open-Meteo geocoder (Persian results). */
export async function geocodeCity(name: string, fetcher: Fetcher = fetch): Promise<CityRef | null> {
  const query = String(name || '').trim().replace(/\s+/g, ' ').replace(/^[«"']+|[»"']+$/g, '');
  if (query.length < 2 || query.length > 60 || /[<>{}$\\]/.test(query)) return null;
  try {
    const params = new URLSearchParams({ name: query, count: '1', language: 'fa', format: 'json' });
    const j = await json(`https://geocoding-api.open-meteo.com/v1/search?${params}`, fetcher);
    const hit = Array.isArray(j?.results) ? j.results[0] : null;
    if (!hit || typeof hit.name !== 'string' || !hit.name.trim()) return null;
    const lat = Number(hit.latitude), lon = Number(hit.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    const parts = [hit.name.trim(), typeof hit.admin1 === 'string' && hit.admin1.trim() ? hit.admin1.trim() : '',
      typeof hit.country === 'string' && hit.country.trim() && hit.country.trim() !== hit.name.trim() ? hit.country.trim() : '']
      .filter(Boolean).filter((x, i, a) => a.indexOf(x) === i);
    const timezone = typeof hit.timezone === 'string' && hit.timezone ? hit.timezone : undefined;
    return { lat, lon, label: parts.join('، ').slice(0, 80), ...(timezone ? { timezone } : {}) };
  } catch { return null; }
}
/** Clothing tip derived only from verified forecast numbers — never from a guess. */
export function clothingTip(low: number, high: number, rain: number): string {
  const tip = low < 5 ? 'لباس خیلی گرم، کت ضخیم' : low < 12 ? 'کت یا هودی سبک' : high >= 30 ? 'لباس خنک و نخی' : 'لباس معمولی و راحت';
  return rain >= 45 ? `${tip}؛ چتر هم یادت نره` : tip;
}
/** Weather for any verified city; Tehran is the explicit default until a user picks one. */
export async function fetchCityWeather(city: CityRef, fetcher: Fetcher = fetch, now = Date.now()): Promise<Weather | null> {
  try {
    const params = new URLSearchParams({
      latitude: String(city.lat), longitude: String(city.lon),
      current: 'temperature_2m,weather_code',
      daily: 'temperature_2m_max,temperature_2m_min,precipitation_probability_max',
      forecast_days: '1', timezone: 'auto',
    });
    const j = await json(`https://api.open-meteo.com/v1/forecast?${params}`, fetcher);
    const tz = typeof j?.timezone === 'string' ? j.timezone : '';
    if (!tz) return null;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
    if (j?.daily?.time?.[0] !== today) return null;
    // Missing/null values must not become 0 (a guessed reading would fire alerts).
    const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v));
    const low = num(j.daily.temperature_2m_min?.[0]);
    const high = num(j.daily.temperature_2m_max?.[0]);
    const rain = num(j.daily.precipitation_probability_max?.[0]);
    const temp = num(j.current?.temperature_2m);
    if (![low, high, rain, temp].every(Number.isFinite) || low < -80 || high > 65 || low > high || rain < 0 || rain > 100) return null;
    const label = String(city.label || 'شهر تو').slice(0, 80);
    const updatedRaw = String(j.current?.time || '');
    const updatedMs = Date.parse(updatedRaw);
    const stale = Number.isFinite(updatedMs) && now - updatedMs > 6 * 3600000;
    return {
      line: `🌤 هوای ${label}: الان ${fa(temp)}°، از ${fa(low)}° تا ${fa(high)}°؛ احتمال بارش تا ${fa(rain)}٪. پیشنهاد: ${clothingTip(low, high, rain)}.\nمنبع هوا: Open-Meteo (پیش‌بینی، نه مشاهده قطعی)\n🔗 ${weatherSource}\n⏱ زمان بررسی: ${faStamp(now, tz)}` +
        (Number.isFinite(updatedMs) ? `\n🕒 زمان به‌روزرسانی داده: ${faStamp(updatedMs, tz)}` : '\n🕒 زمان به‌روزرسانی داده منبع مشخص نیست') +
        (stale ? '\n⚠️ دادهٔ هوا قدیمی است؛ قبل از تصمیم دوباره بررسی کن.' : ''),
      source: weatherSource, updatedAt: updatedRaw || today,
      values: { temp, low, high, rain, clothing: clothingTip(low, high, rain) },
    };
  } catch { return null; }
}
const TEHRAN: CityRef = { lat: 35.6892, lon: 51.3890, label: 'تهران' };
export async function fetchTehranWeather(fetcher: Fetcher = fetch, now = Date.now()): Promise<Weather | null> {
  return fetchCityWeather(TEHRAN, fetcher, now);
}
/** The feed is unofficial and may stop refreshing. Per-quote timestamps are mandatory. */
export async function fetchIranMarket(fetcher: Fetcher = fetch, now = Date.now()): Promise<Market | null> {
  try {
    const [fiat, gold] = await Promise.all([json(rawBase + 'fiat.json', fetcher), json(rawBase + 'gold.json', fetcher)]);
    const usd = fiat?.usd;
    const gold18 = gold?.['18ayar'];
    const usdTime = fresh(usd?.date, now, 24 * 3600000);
    const goldTime = fresh(gold18?.date, now, 24 * 3600000);
    // This Navasan feed publishes USD/IRR and 18K gold quotes in toman. Never guess or silently convert again.
    const usdValue = Number(usd?.value), goldValue = Number(gold18?.value);
    const lines: string[] = [];
    const times: number[] = [];
    const values: { usd?: number; gold?: number } = {};
    if (usdTime && Number.isFinite(usdValue) && Number.isInteger(usdValue) && usdValue > 1000 && usdValue < 10000000) {
      lines.push(`💵 دلار بازار: ${fa(usdValue)} تومان`); times.push(usdTime); values.usd = usdValue;
    }
    if (goldTime && Number.isFinite(goldValue) && Number.isInteger(goldValue) && goldValue > 100000 && goldValue < 1000000000) {
      lines.push(`🥇 هر گرم طلای ۱۸ عیار: ${fa(goldValue)} تومان`); times.push(goldTime); values.gold = goldValue;
    }
    if (!lines.length) return null;
    const oldest = Math.min(...times);
    const stamp = new Date(oldest).toLocaleString('fa-IR', { timeZone: 'Asia/Tehran', dateStyle: 'short', timeStyle: 'short' });
    const stale = now - oldest > 6 * 3600000;
    return {
      line: `${lines.join('\n')}\n🕒 زمان قدیمی‌ترین نرخ: ${stamp} (تهران)؛ منبع: Navasan-API، غیررسمی و صرفاً اطلاع‌رسانی\n🔗 ${marketSource}\n⏱ زمان بررسی: ${faStamp(now)}` +
        (stale ? '\n⚠️ این نرخ‌ها قدیمی هستند (بیش از ۶ ساعت از انتشارشون گذشته)؛ قبل از تصمیم دوباره بررسی کن.' : ''),
      source: marketSource, updatedAt: new Date(oldest).toISOString(), values,
    };
  } catch { return null; }
}
/** Fetch independent inputs concurrently: one outage must not erase the other section. */
export async function briefingExternalSections(fetcher: Fetcher = fetch, now = Date.now(), city: CityRef | null = null): Promise<string> {
  const [weather, market] = await Promise.all([fetchCityWeather(city || TEHRAN, fetcher, now), fetchIranMarket(fetcher, now)]);
  return [weather?.line || '🌤 آب‌وهوا: منبع معتبر فعلاً در دسترس نیست.', market?.line || '💰 قیمت ارز و طلا: نرخ تازه و قابل‌تأیید در دسترس نیست.'].join('\n\n');
}
