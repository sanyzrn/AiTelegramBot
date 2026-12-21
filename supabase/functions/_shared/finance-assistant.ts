/**
 * Financial assistant: turn a pasted/forwarded bank SMS into a confirmed
 * expense draft, and build a monthly expense card with a daily chart,
 * category breakdown and a comparison alert against the previous month.
 */
import { type LifeContext } from "./life-context.ts";
import { money } from "./life-expenses.ts";
import { sparkline } from "./life-weekly.ts";
import { faDigits } from "./format.ts";
import { localDay, localParts, userTimeZone, zonedToUtc } from "./timezone.ts";

export type BankMessage = { kind: "expense" | "income"; amount: bigint; description: string };

const toLatin = (s: string) =>
  String(s || "").replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

const BANK_WORDS = /(?:بانک|کارت|حساب|شبا|برداشت|واریز|انتقال|مانده|شاپرک|مبلغ)/u;
const DEBIT_WORDS = /(?:برداشت|خرید|پرداخت|کسر|شاپرک)/u;
const CREDIT_WORDS = /(?:واریز|حقوق|به\s+حساب|افتاد\s+به|انتقال\s+به\s+حساب)/u;

/**
 * Pure bank-SMS parser. Returns null unless the text looks like a bank
 * transaction with an explicit currency, so normal expense lines are untouched.
 */
export function parseBankMessage(input: string): BankMessage | null {
  const raw = String(input || "").trim();
  if (!raw || raw.length > 1500) return null;
  const t = toLatin(raw).replace(/[٬،,]/g, "").replace(/\s+/g, " ");
  if (!BANK_WORDS.test(t)) return null;
  const debit = DEBIT_WORDS.test(t);
  const credit = CREDIT_WORDS.test(t);
  if (debit === credit) return null;
  const m = /(?:مبلغ[^0-9]{0,12})?([0-9]+(?:\.[0-9]+)?)\s*(هزار|میلیون)?\s*(تومان|تومن|ریال)/u.exec(t);
  if (!m) return null;
  let value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (m[2] === "هزار") value *= 1000;
  if (m[2] === "میلیون") value *= 1000000;
  if (m[3] === "ریال") value /= 10;
  const amount = Math.round(value);
  // Rial amounts must convert to an exact number of toman.
  if (m[3] === "ریال" && Math.abs(value - amount) > 1e-6) return null;
  if (amount <= 0 || amount >= 1000000000000) return null;
  const expense = debit && !credit;
  const description = expense
    ? /خرید/u.test(t) ? "خرید بانکی" : /پرداخت/u.test(t) ? "پرداخت بانکی" : /برداشت/u.test(t) ? "برداشت بانکی" : "خرید بانکی"
    : "واریز بانکی";
  return { kind: expense ? "expense" : "income", amount: BigInt(amount), description };
}

export const isBankMessage = (text: string) => parseBankMessage(text) !== null;

export type MonthlyInput = {
  now: Date;
  tz: string;
  expenses: Array<{ description: string; amount_toman: string | number; created_at: string }>;
};

const monthLabel = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("fa-IR", { timeZone: tz, month: "long", year: "numeric" }).format(d);

/** Pure renderer: uses only the rows it is given, no hidden "now". */
export function renderMonthly(x: MonthlyInput): string {
  const p = localParts(x.now, x.tz);
  const monthStart = zonedToUtc(p.year, p.month, 1, 0, 0, 0, x.tz);
  const prevYear = p.month === 1 ? p.year - 1 : p.year;
  const prevMonth = p.month === 1 ? 12 : p.month - 1;
  const prevStart = zonedToUtc(prevYear, prevMonth, 1, 0, 0, 0, x.tz);
  // Same wall-clock moment in the previous month, clamped to that month's end.
  // Wall-clock (not elapsed ms) keeps the cutoff correct across DST changes.
  const prevLastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
  const prevCutDate = p.day > prevLastDay
    ? monthStart
    : zonedToUtc(prevYear, prevMonth, p.day, p.hour, p.minute, p.second, x.tz);
  const prevCut = Math.min(prevCutDate.getTime(), monthStart.getTime());

  const current: MonthlyInput["expenses"] = [];
  const previous: MonthlyInput["expenses"] = [];
  for (const e of x.expenses) {
    const at = new Date(e.created_at).getTime();
    if (!Number.isFinite(at)) continue;
    if (at >= monthStart.getTime()) current.push(e);
    else if (at >= prevStart.getTime() && at < prevCut) previous.push(e);
  }
  const sum = (list: MonthlyInput["expenses"]) =>
    list.reduce((s, e) => s + BigInt(e.amount_toman), 0n);
  const curTotal = sum(current);
  const prevTotal = sum(previous);
  if (!current.length) {
    return `📊 گزارش ماهانه — ${monthLabel(x.now, x.tz)}\n💰 این ماه هنوز خرجی ثبت نکردی.\nبا «خرج‌هام» یا «گزارش ماهانه» هر وقت خواستی ببین.`;
  }

  const dayOfMonth = p.day;
  const perDay = Array.from({ length: Math.max(1, Math.min(dayOfMonth, 31)) }, () => 0);
  const byCategory = new Map<string, bigint>();
  for (const e of current) {
    const idx = Number(String(localDay(new Date(e.created_at), x.tz)).split("-")[2]) - 1;
    if (idx >= 0 && idx < perDay.length) perDay[idx] += Number(e.amount_toman);
    const cat = String(e.description || "").trim().split(/\s+/u)[0] || "سایر";
    byCategory.set(cat, (byCategory.get(cat) || 0n) + BigInt(e.amount_toman));
  }
  const top = [...byCategory.entries()]
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .slice(0, 5);
  const pct = prevTotal > 0n ? Math.round(Number(((curTotal - prevTotal) * 100n) / prevTotal)) : null;
  let alert = "";
  if (curTotal > prevTotal) {
    alert = prevTotal > 0n
      ? `⚠️ این ماه بیشتر از ماه قبل خرج کردی: ${faDigits(Math.abs(pct ?? 0))}٪ بیشتر (${money(curTotal - prevTotal)} بیشتر).`
      : "⚠️ این ماه بیشتر از ماه قبل خرج کردی؛ ماه قبل تا همین روز خرجی ثبت نشده بود.";
  } else if (curTotal < prevTotal) {
    alert = `👌 این ماه کمتر از ماه قبل خرج کردی: ${faDigits(Math.abs(pct ?? 0))}٪ کمتر.`;
  } else {
    alert = "👌 خرج این ماهت با ماه قبل تا همین روز برابر بوده.";
  }
  return [
    `📊 گزارش ماهانه — ${monthLabel(x.now, x.tz)}`,
    `💰 خرج این ماه: ${money(curTotal)} (${faDigits(current.length)} مورد)`,
    `${sparkline(perDay)}  (از روز ۱ تا امروز)`,
    top.map(([cat, amount]) => {
      const share = curTotal > 0n ? Math.round(Number((amount * 100n) / curTotal)) : 0;
      return `• ${cat}: ${money(amount)} (${faDigits(share)}٪)`;
    }).join("\n"),
    `📅 ماه قبل تا همین روز: ${money(prevTotal)}`,
    alert,
  ].filter(Boolean).join("\n");
}

export async function buildMonthly(c: LifeContext, id: number, now = new Date()): Promise<string> {
  const tz = await userTimeZone(c.db, id);
  const p = localParts(now, tz);
  const prevYear = p.month === 1 ? p.year - 1 : p.year;
  const prevMonth = p.month === 1 ? 12 : p.month - 1;
  const prevStart = zonedToUtc(prevYear, prevMonth, 1, 0, 0, 0, tz);
  const { data, error } = await c.db.from("saeed_ai_expenses")
    .select("description,amount_toman,created_at").eq("telegram_user_id", id)
    .gte("created_at", prevStart.toISOString()).order("created_at", { ascending: false }).limit(1000);
  if (error) throw Error("MONTHLY_READ");
  return renderMonthly({ now, tz, expenses: data || [] });
}

export async function monthlyCommand(c: LifeContext, id: number, chat: number): Promise<void> {
  await c.send(chat, await buildMonthly(c, id));
}
