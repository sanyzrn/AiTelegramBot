/** Fun section: fresh AI-first content with a rich offline bank.
 *  No schema changes: freshness comes from the still-recent chat answers plus
 *  an in-isolate rotation list. Pure helpers so everything is unit-testable. */
import { RIDDLES } from "./riddles.ts";

export type FunTool = "joke" | "story" | "horoscope" | "trivia" | "roast";
export const FUN_TOOLS = new Set<string>(["joke", "story", "horoscope", "trivia", "roast"]);
export const isFunTool = (tool: string): tool is FunTool => FUN_TOOLS.has(tool);

/** What the user types to open one of the short button games. */
export function detectFunGame(text: string): "word" | "movie" | "twenty" | null {
  const t = String(text || "").trim();
  if (!t || t.length > 60) return null;
  // Questions about the games are normal chat, not a request to start one.
  if (!t.startsWith("/") && /[?؟]|چطور|چگونه|چیه|چیست|چرا|راهنما|help/i.test(t)) return null;
  if (/(?:حدس\s*(?:کلمه|واژه)|بازی\s*کلمه|\/wordgame|word\s*game)/iu.test(t)) return "word";
  if (/(?:حدس\s*فیلم|فیلم\s*چیست|بازی\s*فیلم|\/moviegame|movie\s*game)/iu.test(t)) return "movie";
  if (/(?:(?:بازی\s*)?۲۱\s*سؤال|(?:بازی\s*)?۲۱\s*سوال|بیست\s*و\s*یک\s*سؤال|بیست\s*و\s*یک\s*سوال|بازی\s*سؤال|\/quiz21|21\s*questions)/iu.test(t)) return "twenty";
  return null;
}

export function normalizeFunText(text: string): string {
  return String(text || "")
    .replace(/[\u200c]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.!؟?:،,؛؛"'«»]+/g, "")
    .trim()
    .toLowerCase();
}

/** True when a new answer repeats or closely copies a recent one. */
export function isFunDuplicate(text: string, recent: string[]): boolean {
  const n = normalizeFunText(text);
  if (n.length < 8) return false;
  const head = n.slice(0, 90);
  return recent.some((r) => {
    const m = normalizeFunText(r);
    if (m.length < 8) return false;
    return m === n || m.includes(n) || n.includes(m) || m.includes(head) || n.includes(m.slice(0, 90));
  });
}

/** Rotate within one isolate; the DB-side recent list covers other isolates. */
const USED = new Map<string, string[]>();
export function rememberFun(userId: number | string, tool: string, text: string) {
  const key = `${userId}:${tool}`;
  const list = USED.get(key) || [];
  const item = normalizeFunText(text).slice(0, 120);
  if (item && !list.includes(item)) list.push(item);
  USED.set(key, list.slice(-25));
}
export function funUsed(userId: number | string, tool: string): string[] {
  return [...(USED.get(userId + ":" + tool) || [])];
}
export function resetFunUsed() {
  USED.clear();
}

function seedHash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Pick a deterministic-but-varied index while skipping recent/used items. */
export function pickIndex<T>(items: T[], keyOf: (x: T) => string, avoid: string[], seed: string): number {
  if (!items.length) return -1;
  const blocked = new Set(avoid.map(normalizeFunText).filter(Boolean));
  const clean = items.map((x) => normalizeFunText(keyOf(x)));
  const start = seedHash(seed) % items.length;
  for (let step = 0; step < items.length; step++) {
    const i = (start + step) % items.length;
    const c = clean[i];
    if (!c || blocked.has(c)) continue;
    if (!avoid.some((a) => {
      const n = normalizeFunText(a);
      return n.length > 0 && (n.includes(c) || c.includes(n));
    })) return i;
  }
  return start;
}

export const JOKE_BANK: string[] = [
  "به دوستم گفتم چرا اینقدر خوش‌شانسی؟ گفت شکر می‌خورم. گفتم خب منم شکر می‌خورم! گفت تو باید نمک بخوری، شکر مال منو خورد 😄",
  "همسایه‌مون یه سگ داره که هر شب زنگ در رو می‌زنه. بهش گفتم سگت چرا زنگ می‌زنه؟ گفت فکر می‌کنه پستچیه، نامه‌ها رو می‌بره 😂",
  "رفتم رستوران گفتم غذای امروزتون چیه؟ گفتن همین که داریم. گفتم خب اون چیه؟ گفتن باقی‌مونده‌ی دیروز 🍛",
  "به اینترنت خونه گفتم سرعتت کنده، گفت از کجا می‌دونی؟ گفتم تا پیامم برسه به تو، من پیر شدم 📶",
  "معلم ریاضی گفت دو به اضافه‌ی دو چند می‌شه؟ گفتم اگه محضری باشه چهار، اگه تو خونه باشه پنج تا نون سنگک 😅",
  "داشتم رژیم می‌گرفتم. صبحانه نان و پنیر، ناهار سالاد، شام... یه نگاه به یخچال کردم، رژیم رفت تعطیلات 🍰",
  "گربه‌م روی کیبورد راه می‌ره و یه متن می‌نویسه که هیچ‌کس نمی‌خونتش. ازش پرسیدم چی نوشتی؟ گفت قرارداد اجاره خونه 🐱",
  "به دوستم گفتم چرا همیشه دیر می‌رسی؟ گفت: «عجله ندارم، فقط زمان از من جلوتره!» ⏰",
  "ماشین‌م خیلی قدیمیه. بهش گفتم یه استارت بزن، گفت من موزه‌ام، به من دست نزن! 🚗",
  "گوشیم گفت حافظه‌ام پره. گفتم خب عکس‌ها رو پاک کن. گفت نه، اونا خاطراتن، تو رو پاک می‌کنم 📱",
  "مامانم گفت چرا اتاقت نامرتبه؟ گفتم این نظم خلاقانه‌ست. گفت خلاقیت محترمه ولی جوراب‌هات زیر میزه 😂",
  "یه بار تصمیم گرفتم زود بخوابم. ساعت ۹ شب رفتم رختخواب، ساعت ۲ نصف شب داشتم فیلم می‌دیدم... تازه روزم شروع شده بود 🌙",
  "دوستم گفت چرا قهوه می‌خوری؟ گفتم که بیدار شم. گفت مگه خواب بودی؟ گفتم نه ولی دارم رزرو می‌کنم برای شب ☕",
  "رفتم کلاس آشپزی. گفتن امروز سوپ درست می‌کنیم. من یه قابلمه آب جوش آوردم. گفتن این چیه؟ گفتم سوپ شفاف 😅",
  "پسرم گفت بابا چرا اینقدر سؤال می‌ پرسی؟ گفتم از کی یاد گرفتم؟ گفت از خودت، همین الان هم یه سؤال پرسیدی 🤔",
];

export const STORY_BANK: string[] = [
  "**کلید گمشده**\nپیرمرد هر روز صبح کلیدش را در جیب چپ می‌گذاشت و هر غروب در جیب راست می‌گشت. همسایه‌ها می‌خندیدند. یک روز نوه‌اش پرسید: «چرا از اول در جیب راست نمی‌گذاری؟» پیرمرد لبخند زد: «چون هر روز صبح یه دلیل دارم برای فکر کردن به این‌که چیزی دارم که نباید گمش کنم.» نوه ساکت ماند. از آن روز به بعد، هر دو در جیب راست می‌گشتند و حالا هم دوتایی می‌خندیدند.",
  "**نانوای شب‌ها**\nنانوای محله هر شب، آخرین نان داغ را برای خودش کنار می‌گذاشت و صبح به گربه‌ی دم در می‌داد. گربه هر روز سر وقت می‌آمد و نان را می‌خورد. یک شب باران شدید آمد و نانوا نتوانست نان بپزد. صبح صدای پنجه‌ی گربه روی در بود؛ گربه‌ای که نان نمی‌خواست، فقط آمده بود بگوید خیالت راحت، امشب هم می‌آیم. نانوا خندید و از فردا آخرین نان را دو تا کرد.",
  "**آینه‌ی همسایه**\nدخترک هر روز وقتی از مدرسه برمی‌گشت به آینه‌ی قاب گرفته‌ی راهرو سلام می‌کرد. مادرش گفت: «آینه جواب نمی‌ده.» دخترک گفت: «جواب می‌ده، فقط آرومه.» سال‌ها بعد دختر از خانه رفت. مادر جلوی آینه ایستاد و سلام کرد. تصویر پیرزنی را دید که لبخند می‌زد و آرام گفت: «دیر کردی، ولی سلامم رو می‌رسونم.» مادر برای اولین بار فهمید آینه واقعاً جواب می‌دهد؛ فقط به کسانی که راهش می‌دهند.",
  "**ساعت باران**\nساعت دیواری کلاس از دیروز عقب مانده بود. دانش‌آموزها به معلم گفتند. معلم نگاهش کرد و گفت: «امروز بارونیه؛ شاید ساعت هم خسته‌ست.» بچه‌ها خندیدند. زنگ آخر که شد، معلم اجازه داد ده دقیقه زودتر بروند. دختری که چتر نداشت، زیر باران ماند و پسر همکلاسی‌اش چترش را نصف کرد. فردا ساعت را درست کردند، اما آن روز عقب‌مانده بهانه‌ی خوبی شد برای یک دوستی تازه.",
  "**سرنوشت یک بسته**\nبسته‌ی کوچکی به پستی سپرده شد که فقط یک کلمه رویش بود: «خوشحالی». رهگذرانی که آن را می‌دیدند، هر کدام حدس می‌زدند داخلش چیست. راننده‌ی تاکسی آهنگ گذاشت، نامه‌رسان دلش گرم شد و پسربچه‌ای که پاکتش را گرفت، در آن پر از کاغذرنگی بود. او آن‌ها را به شیشه‌ی پنجره‌های کوچه چسباند. تا شب، تمام کوچه می‌دانست یک بسته‌ی گمشده می‌تواند آدم‌ها را بیدار نگه دارد.",
];

export const ROAST_BANK: string[] = [
  "حاجی، تو با این سرعت تایپ کردن، حتی کیبورد هم داره دعا می‌کنه یه بار جوابت رو تا آخر بخونه! 😏\n\nولی راستش رو بخوای، تو تنها کسی هستی که وسط اینهمه پیام، هنوز حرفی برای گفتن دارد. ✨",
  "به من گفتی «یه چیزی بگو بخندم». خودم خندیدم؛ تو چرا هنوز جدی نشسته‌ای؟ 😅\n\nشوخی کردم! آدمی با این حوصله، معلومه دلش دریاست. 💙",
  "تنها چیزی که از صبح به بعد مرتب کرده‌ای، لیست چیزهایی است که باید مرتب کنی! 😂\n\nولی قبول کن این‌جوری نکته‌بین هستی و این خودش یه استعدادِ نادره. 👏",
  "تو با کلمه «بعداً» شیرین‌تر از همه کارها رو انجام می‌دی؛ من که دارم کیف می‌کنم! 😎\n\nراستی، حالا که اینجایی، یه چیز رو همین الان انجام بده؛ قول می‌دم حالش خوبه.",
  "اگر تنبلی مدرک داشت، تو با نمره‌ی بیست قبول می‌شدی؛ ولی با این شوخ‌طبعی، حداقلش اینه که سر جلسه همه رو می‌خندوندی. 😄\n\nشوخیه! تو از اونایی هستی که با یه پیام، روز آدم رو بهتر می‌کنی. 🌟",
  "نکته‌ی منحصر به فرد تو اینه که همزمان هم حرفی داری، هم حوصله داری، هم یادت می‌ره چی می‌خواستی بگی! 😅\n\nباور کن این «فراموشی خلاقانه» فقط مال هنرمنداست. 🎨",
];

/** Horoscope fallback templates: [title, mood, lucky, tip]. */
const HOROSCOPE_TEMPLATES: Array<[string, string, string, string]> = [
  ["✨ روزی که آسمون بهت چشمک می‌زنه", "امروز حال دلت مثل خورشید بعد از بارونه؛ اگه یه قدم بیرون بزنی، یه خبر خوب می‌تونه سر راهت باشه.", "یه فنجون چای دم‌کرده کنار پنجره", "کار مهمت رو به صبح عقب ننداز؛ تو همین الان هم بیشتر از دیروز حاضری."],
  ["🌤 نسیم آروم امروز", "یه گفت‌وگوی کوتاه امروز می‌تونه حال یه نفر رو کامل عوض کنه؛ حرف‌هات انرژی خوبی داره.", "تقویمت رو باز کن و یه کار کوچیک رو تیک بزن", "به جای عجله، امروز فقط یه قدم بردار و ازش لذت ببر."],
  ["🔥 حال و هوای یک شروع تازه", "احتمالاً یه ایده‌ی قدیمی دوباره به ذهنت می‌رسه؛ بهش گوش کن، شاید وقتش رسیده.", "یه وسیله‌ی روی میزت رو مرتب کن", "امروز وقت خوبیه که به کسی که دلتنگشی پیام بدی."],
  ["🌙 روز آروم و درون‌نگر", "امروز شاید دلت بخواد ساکت‌تر باشه؛ اشکالی نداره، مسیر خودت رو برو و به خودت احترام بذار.", "یه موسیقی بی‌کلام قدیمی", "شب زودتر بخواب؛ فردا ذهنت روشن‌تره."],
  ["🎈 شادی سر راهت کمین کرده", "یه اتفاق کوچیک امروز حال تو و اطرافیانت رو بهتر می‌کنه؛ حواست به این لحظه باشه.", "یه خوراکی دلخواه برای عصرونه", "لبخندت رو امروز به یه غریبه هم هدیه بده."],
  ["🍀 یه قدم بزن و ببین", "امروز شاید چیزی که دنبالش می‌گردی همون‌جایی باشه که اصلاً توجه نمی‌کردی؛ به اطراف نگاه کن.", "مسیر همیشگیت رو یه بار عوض کن", "به شهودت اعتماد کن، ولی باز هم تصمیمت رو بنویس."],
  ["🧭 ستاره‌ها حرف قشنگی دارن", "امروز روز خوبیه برای یاد گرفتن یه چیز کوچیک تازه؛ کنجکاو باش و سؤال بپرس.", "یه ویدیوی کوتاه آموزشی", "به خودت قول بده امشب حداقل یه صفحه از یه کتاب بخونی."],
  ["💛 آسمون امروز با تو همراهه", "انرژی خوبی دور و برته؛ اگه از صبح یه کار کوچیک رو شروع کنی، روزت با حس رضایت تموم می‌شه.", "به کسی که دوستش داری بگو قدرش رو می‌دونی", "شب با یک خاطره‌ی خوب سرت رو روی بالش بذار."],
];

export function pickHoroscopeBank(seed: string, prompt = "", avoid: string[] = []): string {
  const keyOf = (x: [string, string, string, string]) => x[0];
  let idx = pickIndex(HOROSCOPE_TEMPLATES, keyOf, [...avoid, ...funUsed(seed, "horoscope")], seed + "h");
  if (idx < 0) idx = 0;
  const [title, mood, lucky, tip] = HOROSCOPE_TEMPLATES[idx];
  const sign = /(?:حمل|ثور|جوزا|سرطان|اسد|سنبله|میزان|عقرب|قوس|جدی|دلو|حوت)/u.exec(prompt)?.[0];
  const head = `🔮 فال امروز${sign ? " " + sign : ""}`;
  return `${head}\n**${title}**\n${mood}\n🍀 شانس امروز: ${lucky}\n💡 نکته: ${tip}\n\n(فقط برای دلخوشی؛ آینده‌ت رو خودت می‌سازی 😊)`;
}

export interface WordGame {
  answer: string;
  clues: [string, string, string];
  options: string[];
  correct: number;
}
export interface MovieGame {
  answer: string;
  clues: [string, string, string];
  options: string[];
  correct: number;
}

const WORD_GAME_BANK: Array<{ answer: string; clues: [string, string, string] }> = [
  { answer: "کتاب", clues: ["از کاغذ ساخته می‌شه", "می‌تونی توش گم بشی", "کتابخونه پر از اونه"] },
  { answer: "چتر", clues: ["وقتی بارون میاد یادت میاد", "یه دسته داره", "می‌شه باز و بسته‌اش کرد"] },
  { answer: "آینه", clues: ["خودت رو توش می‌بینی", "پشتش یه لایه‌ی نقره‌ایه", "روی دیوار یا دستشویی‌ست"] },
  { answer: "قاشق", clues: ["برای خوردن سوپ لازمی", "فلزیه", "کنار چنگال روی میزه"] },
  { answer: "هواپیما", clues: ["بال داره ولی پرنده نیست", "توی آسمون پرواز می‌کنه", "بلیت می‌خواد"] },
  { answer: "چای", clues: ["دم می‌کنی", "قوری می‌خواد", "داغ می‌نوشی"] },
  { answer: "ساعت", clues: ["عقربه داره", "روی دیوار یا مچ دستته", "زمان رو نشون می‌ده"] },
  { answer: "کوه", clues: ["بلنده", "بالاش برف می‌نشینه", "برای بالا رفتنش باید کوهنوردی کرد"] },
  { answer: "باران", clues: ["از ابر میاد", "چتر لازم داری", "زمین رو خیس می‌کنه"] },
  { answer: "پنیر", clues: ["لبنیاته", "صبحونه با نون و گردو", "سوراخ سوراخه"] },
  { answer: "قطار", clues: ["ریل می‌خواد", "ایستگاه داره", "واگن‌هاش به هم وصلن"] },
  { answer: "تخم‌مرغ", clues: ["پوستش شکننده‌ست", "می‌شه آبپز یا نیمروش کرد", "مرغ می‌سازدش"] },
  { answer: "ماه", clues: ["شب‌ها توی آسمون می‌بینیش", "شکلش عوض می‌شه", "دور زمین می‌چرخه"] },
  { answer: "دوچرخه", clues: ["دو تا چرخ داره", "پدال داره", "با رکاب زدن راه می‌ره"] },
];

const MOVIE_GAME_BANK: Array<{ answer: string; clues: [string, string, string] }> = [
  { answer: "تایتانیک", clues: ["کشتی غرق‌شده", "عشق جک و رز", "با بازی دی‌کاپریو"] },
  { answer: "پدرخوانده", clues: ["خانواده‌ی مافیا", "با بازی مارلون براندو", "پیشنهاد غیرقابل‌رد"] },
  { answer: "شرک", clues: ["دیو سبز", "خر و گربه‌ی سخنگو", "توی باتلاق زندگی می‌کنه"] },
  { answer: "دزدان دریایی کاراییب", clues: ["جک اسپارو", "کشتی سیاه مروارید", "قطب‌نما"] },
  { answer: "هری پاتر", clues: ["مدرسه‌ی هاگوارتز", "عینک گرد", "عصای جادویی"] },
  { answer: "جنگ ستارگان", clues: ["شمشیر نوری", "دارت ویدر", "کهکشانی دور، دور"] },
  { answer: "شیر شاه", clues: ["سیمبا", "موفاسا", "تیمون و پومبا"] },
  { answer: "ماتریکس", clues: ["قرص قرمز و آبی", "نئو", "جهان مجازی"] },
  { answer: "فروزن", clues: ["السا و آنا", "آدم‌برفی اولاف", "قدرت یخی"] },
  { answer: "بازگشت به آینده", clues: ["ماشین زمان دلواری", "مارتی مک‌فلای", "دکتر براون"] },
  { answer: "جوراسیک پارک", clues: ["دایناسور", "جزیره‌ی مرموز", "پارک تفاوتی"] },
  { answer: "وال-ای", clues: ["ربات کوچیک", "زباله‌های زمین", "فضاپیمای آکسیوم"] },
];

/** Deterministic shuffle using the seed (no Math.random so tests are stable). */
export function seededShuffle<T>(items: T[], seed: string): T[] {
  const out = [...items];
  let state = seedHash(seed) || 1;
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function buildChoiceGame(
  bank: Array<{ answer: string; clues: [string, string, string] }>,
  kind: "word" | "movie",
  seed: string,
  avoid: string[],
): WordGame | MovieGame {
  const blocked = new Set(avoid.map(normalizeFunText));
  const fresh = bank.filter((x) => !blocked.has(normalizeFunText(x.answer)));
  const pool = fresh.length ? fresh : bank;
  const idx = seedHash(seed + kind) % pool.length;
  const chosen = pool[idx];
  const others = bank.filter((x) => x.answer !== chosen.answer).map((x) => x.answer);
  const decoys = seededShuffle(others, seed + "d" + kind).slice(0, 3);
  const options = seededShuffle([chosen.answer, ...decoys], seed + "o" + kind);
  return {
    answer: chosen.answer,
    clues: [...chosen.clues] as [string, string, string],
    options,
    correct: options.indexOf(chosen.answer),
  };
}

export function createWordGame(seed: string, avoid: string[] = []): WordGame {
  return buildChoiceGame(WORD_GAME_BANK, "word", seed, avoid) as WordGame;
}
export function createMovieGame(seed: string, avoid: string[] = []): MovieGame {
  return buildChoiceGame(MOVIE_GAME_BANK, "movie", seed, avoid) as MovieGame;
}

/** Fallback for 21 questions: tagged items and fixed yes/no attribute questions. */
export type TwentyItem = { item: string; tags: [number, number, number, number, number, number] };
export const TWENTY_QUESTIONS: Array<{ question: string; attr: number }> = [
  { question: "آیا خوردنیه؟", attr: 0 },
  { question: "آیا زنده‌ست؟", attr: 1 },
  { question: "آیا معمولاً توی خونه پیدا می‌شه؟", attr: 2 },
  { question: "آیا برق لازم داره؟", attr: 3 },
  { question: "آیا می‌شه پوشیدش؟", attr: 4 },
  { question: "آیا از یه کتاب کوچیک‌تره؟", attr: 5 },
];
export const TWENTY_BANK: TwentyItem[] = [
  { item: "سیب", tags: [1, 0, 1, 0, 0, 1] },
  { item: "نون", tags: [1, 0, 1, 0, 0, 1] },
  { item: "گربه", tags: [0, 1, 1, 0, 0, 0] },
  { item: "فیل", tags: [0, 1, 0, 0, 0, 0] },
  { item: "موبایل", tags: [0, 0, 1, 1, 0, 1] },
  { item: "یخچال", tags: [0, 0, 1, 1, 0, 0] },
  { item: "کفش", tags: [0, 0, 1, 0, 1, 0] },
  { item: "کلاه", tags: [0, 0, 1, 0, 1, 1] },
  { item: "دوچرخه", tags: [0, 0, 0, 0, 0, 0] },
  { item: "مداد", tags: [0, 0, 1, 0, 0, 1] },
  { item: "قاشق", tags: [0, 0, 1, 0, 0, 1] },
  { item: "درخت", tags: [0, 1, 0, 0, 0, 0] },
  { item: "پیتزا", tags: [1, 0, 1, 0, 0, 0] },
  { item: "ماشین", tags: [0, 0, 0, 1, 0, 0] },
];

/** Best matching item for the fallback 21-questions tree. */
export function guessTwentyItem(answers: Array<number | null>): string {
  const pool = seededShuffle(TWENTY_BANK, "twenty-guess");
  let best = pool[0], bestScore = -1;
  for (const cand of pool) {
    let score = 0;
    answers.forEach((ans, i) => {
      if (ans === null || ans === undefined) return;
      const attr = TWENTY_QUESTIONS[i]?.attr;
      if (attr === undefined) return;
      if (cand.tags[attr] === ans) score++;
    });
    if (score > bestScore) {
      best = cand;
      bestScore = score;
    }
  }
  return best.item;
}

/** Offline fallback text for a fun tool, avoiding recent and used items. */
export function pickFunBank(
  tool: FunTool,
  opts: { userId?: number | string; prompt?: string; recent?: string[]; seed?: string } = {},
): string {
  const recent = opts.recent || [];
  const used = opts.userId !== undefined ? funUsed(opts.userId, tool) : [];
  const avoid = [...recent, ...used];
  const seed = String(opts.seed ?? (Math.random().toString(36).slice(2) + Date.now()));
  if (tool === "trivia") {
    const items = RIDDLES.map(([q, a]) => `${q}\nپاسخ: ${a}`);
    const idx = pickIndex(items, (x) => x, avoid, seed);
    return items[idx]?.trim() || "چیه که هرچی ازش برداری بزرگ‌تر می‌شه؟\nپاسخ: چاله";
  }
  if (tool === "horoscope") return pickHoroscopeBank(seed, opts.prompt || "", avoid);
  const bank = tool === "joke" ? JOKE_BANK : tool === "story" ? STORY_BANK : ROAST_BANK;
  const idx = pickIndex(bank, (x) => x, avoid, seed);
  return bank[Math.max(0, idx)];
}

/** AI prompt for each fun tool. Keeps output fresh using earlier answers. */
export function funPrompt(tool: FunTool, input: string, avoid: string[] = [], seed = ""): string {
  const base: Record<FunTool, string> = {
    horoscope:
      "Write a playful, warm daily horoscope in Persian that is obviously just for fun: a catchy one-line title, 3-4 short lines (mood, a small lucky moment, a tiny tip), 2-4 fitting emojis. Positive and specific-feeling, never real predictions or advice about health, money, relationships or big decisions. Zodiac sign or vibe from the user (empty = pick one and say which): ",
    trivia:
      "Ask exactly ONE clever, original Persian riddle or brain-teaser of medium difficulty that has one clear answer. Strict output format: the question (1-3 lines, one fitting emoji allowed), then a new line that starts with پاسخ: followed by the short answer and a one-line explanation. Nothing else. Topic hint (empty = free choice): ",
    story:
      "Write an original Persian micro-story under 1100 characters: a short bold title, a vivid opening line, one concrete sensory detail, natural dialogue if it helps, and a clever twist in the final line. No clichés, no moral lecture at the end. Theme (empty = surprise the user): ",
    joke:
      "Tell ONE fresh, clever, short Persian joke that lands in the last line (everyday Iranian life, tech, or wordplay work well). Clean and smart: no ethnic, gender, religious, political or appearance mockery. No explanation after the punchline. Topic hint (empty = free): ",
    roast:
      "Write a playful Persian roast of 4-6 short punchy lines: witty, warm-hearted and obviously joking, never cruel; no jabs about appearance, family, money, health or tragedy. End with one sincere, specific compliment. Target (empty = the user's habit of chatting with a bot all day): ",
  };
  const avoidBlock = avoid.length
    ? `\n\nIMPORTANT: earlier items already shown to this user are listed below. Do NOT repeat them or write anything closely similar; choose a clearly different topic, structure and wording.\n${avoid.slice(0, 6).map((x, i) => `${i + 1}. ${String(x).replace(/\s+/g, " ").slice(0, 140)}`).join("\n")}`
    : "";
  return base[tool] + (input || "") + avoidBlock + (seed ? `\n\nVariation seed (use only for inspiration, never mention it): ${seed}` : "");
}
