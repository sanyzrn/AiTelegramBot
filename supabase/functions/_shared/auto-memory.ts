/** Smart automatic memory: save important everyday facts (family names,
 *  interests, dislikes) from normal chat into the existing saeed_ai_memories
 *  table, so later replies already know them. Deterministic, no AI call, and
 *  best effort: it never throws into the chat path. */
import { MAX_MEMORIES, looksTimed } from "./life-memories.ts";

const FAMILY_LABELS: Record<string, string> = {
  "دخترم": "دخترش",
  "پسرم": "پسرش",
  "بچه‌م": "بچه‌اش",
  "بچه‌ام": "بچه‌اش",
  "بچهم": "بچه‌اش",
  "فرزندم": "فرزندش",
  "همسرم": "همسرش",
  "زنم": "همسرش",
  "شوهرم": "همسرش",
  "مامانم": "مامانش",
  "بابام": "باباش",
  "خواهرم": "خواهرش",
  "برادرم": "برادرش",
};

const EN_FAMILY: Record<string, string> = {
  daughter: "دخترش",
  son: "پسرش",
  wife: "همسرش",
  husband: "همسرش",
  kid: "بچه‌اش",
  child: "بچه‌اش",
  mom: "مامانش",
  mother: "مامانش",
  dad: "باباش",
  father: "باباش",
  sister: "خواهرش",
  brother: "برادرش",
};

/** Words that look like a name in the pattern but are not names. */
const BAD_NAMES = new Set([
  "خوب", "خوبم", "بد", "مریض", "کوچیک", "کوچک", "بزرگ", "خواب", "بیدار", "اینجا", "اونجا",
  "رفت", "رفته", "اومده", "داره", "نداره", "نیست", "هست", "شد", "بود", "میشه", "نمیشه",
  "بودم", "هستم", "دارم", "خسته", "گرسنه", "گشنه", "خوشحال", "ناراحت", "تنها", "دانشجو", "معلم",
]);

const QUESTION = /[?؟]|(?:چیه|چیست|چرا|چطور|کیه|چقدر|کجا|آیا)/u;
const NO_MEMORY = /(?:فراموش\s*کن|(?:ذخیره|ثبت|سیو|اسِیو|حفظ|اضافه)[\s‌]*(?:ش|اش|شو|شون|اینو|اونو|م|ت)?[\s‌]*نکن|یاد[مت]\s*نباشه|به\s*حافظه\s*نسپار|forget\s+(?:this|that)|(?:don'?t|do\s+not)\s+(?:save|remember|store))/iu;
/** Negative clauses («... نیستم», «... ندارم», «نمی‌کنم») must not become positive facts. */
const NEGATION = /(?:نیستم|نیستی|نیست|نیستیم|نیستید|نیستند|نیستش|نبودم|نبود|نشدم|نمی‌?شم|نمی‌?شوم|نمی‌?کنم|نمی‌?خورم|نمی‌?رم|نمی‌?دارم|ندارم|نداره|ندارد|نیام)(?=$|[\s.!،,؛:])/u;
/** Quotes and examples are content the user is talking about, not facts about them. */
const QUOTED_OR_EXAMPLE = /«[^»]+»|"[^"]+"|“[^”]+”|‘[^’]+’|(?:^|\n)\s*>|(?:مثلاً|مثلا|مثال|برای\s*مثال|به\s*عنوان\s*مثال|برای\s*نمونه|for\s+example|for\s+instance|e\.g\.)/iu;
const OWN_COMMAND = /^(?:\/|یادت\s*(?:باشه|بمونه)|حافظه|به\s*خاطر\s*بسپار|remember\s+that)/iu;
const VERB_START = /^(?:برم|بخورم|ببینم|بخوابم|بخرم|باشم|بشوم|بکنم|کنم|بدم|بگیرم|بگم|بزنم|بشنوم|بخونم|بفهمم|ببینمت|بخندم|برقصم|بگردم|بپزم|بشورم|بشینم|پاشم)/u;
const SELF_OBJECT = /^(?:تو|شما|من|منم|نکسا|nexa|خودت|همه|هیچی|هیچکس|این|اون|you|me|him|her|them|it)$/iu;

const clean = (s: string) =>
  String(s || "").replace(/\s+/g, " ").replace(/^[\s«"'“:،-]+|[\s»"'”!.؟?:،-]+$/g, "").trim();

function addName(out: string[], label: string | undefined, rawName: string) {
  const name = clean(rawName);
  if (!label || name.length < 2 || name.length > 20 || BAD_NAMES.has(name) || /[\d0-9]/.test(name)) return;
  const fact = `اسم ${label} ${name} است`;
  if (!out.includes(fact)) out.push(fact);
}

function familyNameFacts(text: string): string[] {
  const out: string[] = [];
  const labels = Object.keys(FAMILY_LABELS).join("|");
  const explicit = new RegExp(
    `(?:اسم|نام)\\s+(${labels})\\s*(?:رو|را|:)?\\s*([آ-یءئA-Za-z][آ-یءئA-Za-z‌]{1,19})(?![آ-یءئA-Za-z‌])`,
    "u",
  );
  const m1 = explicit.exec(text);
  if (m1) {
    addName(out, FAMILY_LABELS[m1[1]], m1[2]);
    return out;
  }
  const direct = new RegExp(
    `(?:^|[\\s،,.])(?:${labels})\\s+(?:اسمش\\s+)?([آ-یءئA-Za-z][آ-یءئA-Za-z‌]{1,19})\\s*(?:هست|است|ست|ـه|ه)(?=$|[\\s،,.!؟?])`,
    "u",
  );
  const m2 = direct.exec(text);
  if (m2) {
    const rel = new RegExp(`(?:${labels})`, "u").exec(text);
    if (rel) addName(out, FAMILY_LABELS[rel[0]], m2[1]);
  }
  const mEn = /\bmy\s+(daughter|son|wife|husband|kid|child|mom|mother|dad|father|sister|brother)'?s?\s+name\s+is\s+([A-Za-z]{2,20})/i.exec(text);
  if (mEn) addName(out, EN_FAMILY[mEn[1].toLowerCase()], mEn[2]);
  return out;
}

function addInterest(out: string[], object: string, template: string) {
  const obj = clean(object).replace(/^(?:من|منم)\s+/u, "");
  if (obj.length < 2 || obj.length > 30) return;
  if (SELF_OBJECT.test(obj) || VERB_START.test(obj) || QUESTION.test(obj)) return;
  if (/دوست\s*دارم|دوست\s*داره|خوشم|بدم|علاقه|عاشق/u.test(obj)) return;
  const fact = template.replace("{}", obj);
  if (!out.includes(fact)) out.push(fact);
}

function dislikeFacts(text: string): string[] {
  const out: string[] = [];
  const dislike = /(?:^|[،,.]\s*)(?:من\s+)?(?:از\s+)?(.{2,28}?)\s+(?:بدم\s*میاد|بدم\s*می‌آید|بدم\s+می‌آد|خوشم\s+نمیاد|خوشم\s+نمی‌آید|متنفرم)(?=$|[.!،,])/u.exec(text);
  if (dislike) addInterest(out, dislike[1], "از {} خوشش نمی‌آید");
  return out;
}

function interestFacts(text: string): string[] {
  const out: string[] = [...dislikeFacts(text)];
  const like = /(?:^|[،,.]\s*)(?:من\s+)?(.{2,28}?)\s*(?:رو|را)?\s*(?:خیلی\s+|واقعاً?\s+)?(?:دوست\s*دارم|دوس\s*دارم)(?=$|[.!،,؛])/u.exec(text);
  if (like) addInterest(out, like[1], "{} را دوست دارد");
  const love = /(?:^|[،,.]\s*)(?:من\s+)?عاشق\s+(.{2,28}?)(?:\s*(?:هستم|ام|‌ام|م))(?=$|[.!،,])/u.exec(text);
  if (love) addInterest(out, love[1], "{} را خیلی دوست دارد");
  const into = /(?:^|[،,.]\s*)(?:من\s+)?به\s+(.{2,28}?)\s+علاقه\s*(?:دارم|داره|مندم)(?=$|[.!،,])/u.exec(text);
  if (into) addInterest(out, into[1], "به {} علاقه دارد");
  const en = /\bI\s+(?:really\s+)?(?:like|love|enjoy)\s+([A-Za-z][A-Za-z\s]{1,28}?)(?=$|[.!])/i.exec(text);
  if (en) addInterest(out, en[1], "{} را دوست دارد");
  return out;
}

const PET_LABELS: Record<string, string> = {
  "گربه": "گربه‌اش", "سگ": "سگش", "پرنده": "پرنده‌اش", "ماشین": "ماشینش", "خونه": "خانه‌اش", "خانه": "خانه‌اش",
};

/** «اسم گربه‌م پشمک» / «اسم ماشینم پژو» → pet or car name. */
function petNameFacts(text: string): string[] {
  const out: string[] = [];
  const m = /(?:^|[،,.]\s*)(?:اسم\s+)?(گربه|سگ|پرنده|ماشین|خونه|خانه)‌?م\s+([آ-یءئA-Za-z][آ-یءئA-Za-z‌]{1,19})(?=$|[.!،,؛])/u.exec(text);
  if (m) addName(out, PET_LABELS[m[1]], m[2]);
  return out;
}

const JOBS = "مهندس|دکتر|پزشک|معلم|دبیر|استاد|پرستار|دانشجو|برنامه‌نویس|خلبان|وکیل|حسابدار|خبرنگار|آشپز|راننده|کارمند|مدیر|فروشنده|بازاری|مغازه‌دار|پژوهشگر|طراح|عکاس|نویسنده|مترجم";

/** Origin, job and age statements («اهل تبریزم», «شغلم مهندسه», «۳۰ سالمه»). */
function profileFacts(text: string): string[] {
  const out: string[] = [];
  const push = (fact: string) => { if (!out.includes(fact)) out.push(fact); };
  const origin = /(?:^|[،,.]\s*)(?:من\s+)?اهل\s+([آ-یءئA-Za-z][آ-یءئA-Za-z‌]{1,19}?)(?:\s*(?:هستم|ام|‌ام)|م)(?=$|[.!،,؛\s])/u.exec(text);
  if (origin) push(`اهل ${clean(origin[1])} است`);
  const job1 = /(?:^|[،,.]\s*)(?:شغلم|کارم|شغل\s+من)\s+([آ-یءئA-Za-z][آ-یءئA-Za-z\s‌]{1,30}?)\s*(?:است|هست|ست)?(?=$|[.!،,؛])/u.exec(text);
  if (job1) push(`شغلش ${clean(job1[1])} است`);
  const job2 = new RegExp(`(?:^|[،,.]\\s*)من\\s+(${JOBS})\\s*(?:هستم|ام|‌ام|م)(?=$|[.!،,؛])`, "u").exec(text);
  if (job2) push(`شغلش ${job2[1]} است`);
  const age = /(?:^|[،,.]\s*)(?:من\s+)?([0-9۰-۹]{1,2})\s*سال(?:ه)?\s*(?:هستم|ام|‌ام|م)ه?(?=$|[.!،,؛])/u.exec(text);
  if (age) {
    const n = Number(age[1].replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d))));
    if (n >= 5 && n <= 120) push(`سنش ${age[1]} سال است`);
  }
  return out;
}

/** Pure extractor: up to two canonical facts from one user message. */
export function extractAutoFacts(text: string): string[] {
  const raw = String(text || "").trim();
  if (raw.length < 4 || raw.length > 800) return [];
  if (OWN_COMMAND.test(raw) || NO_MEMORY.test(raw)) return [];
  // Check for a question on the raw text, before splitting or stripping ?/؟.
  if (QUESTION.test(raw)) return [];
  if (QUOTED_OR_EXAMPLE.test(raw)) return [];
  const facts: string[] = [];
  for (const segment of raw.split(/[\n.!؟?]+/u).map((s) => s.trim()).filter(Boolean)) {
    if (QUESTION.test(segment)) continue;
    // A negated clause may still state a dislike, but never a positive fact.
    const candidates = NEGATION.test(segment)
      ? dislikeFacts(segment)
      : [...familyNameFacts(segment), ...petNameFacts(segment), ...profileFacts(segment), ...interestFacts(segment)];
    for (const candidate of candidates) {
      const fact = clean(candidate);
      if (fact.length < 3 || fact.length > 300 || looksTimed(fact)) continue;
      if (!facts.includes(fact)) facts.push(fact);
    }
  }
  return facts.slice(0, 2);
}

/** One value per slot: a correction replaces the old fact instead of contradicting it. */
function factKey(fact: string): string | null {
  const name = /^اسم\s+(\S+)\s/u.exec(fact);
  if (name) return "اسم " + name[1];
  if (/^شغلش\s/u.test(fact)) return "شغل";
  if (/^سنش\s/u.test(fact)) return "سن";
  if (/^اهل\s/u.test(fact)) return "اهل";
  return null;
}

/** Save extracted facts, skipping duplicates and respecting the 30-fact cap. */
export async function rememberAutoFacts(
  // deno-lint-ignore no-explicit-any
  db: any,
  id: number,
  text: string,
): Promise<string[]> {
  try {
    const extracted = extractAutoFacts(text);
    if (!extracted.length) return [];
    // Within one message the newest value for a slot wins.
    const facts: string[] = [];
    for (const f of extracted) {
      const k = factKey(f);
      if (k) {
        const old = facts.findIndex((x) => factKey(x) === k);
        if (old >= 0) facts.splice(old, 1);
      }
      facts.push(f);
    }
    const { data, error } = await db.from("saeed_ai_memories").select("id,fact")
      .eq("telegram_user_id", id).limit(MAX_MEMORIES);
    if (error) return [];
    const rows = (data || []) as { id: number; fact: string }[];
    const existing = new Set(rows.map((x) => String(x.fact)));
    const stale = rows.filter((row) => {
      const rowKey = factKey(String(row.fact));
      return rowKey !== null && facts.some((f) => factKey(f) === rowKey && f !== String(row.fact));
    });
    const kept = rows.length - stale.length;
    const room = Math.max(0, MAX_MEMORIES - kept);
    const fresh = facts.filter((f) => !existing.has(f)).slice(0, room);
    // Save the new value before removing the old one: if the save fails the
    // previous fact must stay untouched (no lost fact, no half-applied edit).
    if (fresh.length) {
      const { error: saveError } = await db.from("saeed_ai_memories")
        .upsert(fresh.map((fact) => ({ telegram_user_id: id, fact, source_kind: "auto", source_ref: "chat" })), { onConflict: "telegram_user_id,fact", ignoreDuplicates: true });
      if (saveError) return [];
    }
    if (stale.length) {
      const { error: deleteError } = await db.from("saeed_ai_memories").delete()
        .eq("telegram_user_id", id).in("id", stale.map((x) => x.id));
      if (deleteError) {
        // Roll back the new rows so the old value stays the only fact for this slot.
        if (fresh.length) {
          const { error: rollbackError } = await db.from("saeed_ai_memories").delete()
            .eq("telegram_user_id", id).eq("source_kind", "auto").in("fact", fresh);
          if (rollbackError) console.error("MEMORY_ROLLBACK", rollbackError.code);
        }
        return [];
      }
    }
    if (!fresh.length) return [];
    return fresh;
  } catch {
    return [];
  }
}
