/** Fresh-information routing: questions about current news/models/prices and
 *  their short follow-ups go to the existing grounded search tool. Normal chat
 *  stays on the ordinary chat path. */
const normalize = (text: string) =>
  String(text || "")
    .replace(/[\u200c\u200e\u200f]/g, " ")
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/\s+/g, " ")
    .trim();

const FRESH =
  /(?:^|[^\p{L}])(?:جدید(?:ترین|ه|ست)?|تازه(?:ترین|ه|ست)?|آخرین|اخیر(?:ترین)?|به\s*روز(?:شده)?|امروز|الان|فعلی|latest|new(?:est)?|recent|today|current)(?=$|[^\p{L}])/iu;

const QUESTION =
  /[?؟]|چطور(?:ه|ن|ین| است)|چطوری(?:ه)?|چی(?:ه|ست|ه؟)|چی\s+شد(?:ه)?|چه\s+خبر|کدوم(?:ش|شون|و|ه)?|کدام(?:ش|شون)?|کیه|چنده|چند\s*تا|چی\s+دار(?:ه|یم|ن)|what(?:'s|\s+is)\s+(?:the\s+)?(?:latest|new|recent|current)|which\s+one|how\s+is/iu;

const TOPIC =
  /مدل|نسخه|محصول|دستگاه|گجت|گوشی|موبایل|لپ\s*تاپ|تبلت|رایانه|کامپیوتر|هوش\s*مصنوعی|هوشمصنوعی|تراشه|پردازنده|نرم\s*افزار|اپلیکیشن|شرکت|بازار|قیمت|نرخ|ارز|دلار|یورو|طلا|سکه|بورس|سهام|خودرو|ماشین|فیلم|سریال|بازی|آهنگ|آلبوم|کتاب|انتخابات|برنده|نتیجه|امتیاز|لیگ|مسابقه|فوتبال|والیبال|بسکتبال|تیم|جام|جنگ|توافق|قانون|مصوبه|تعرفه|تحریم|فناوری|تکنولوژی|گوگل|google|gemini|جمنای|اپل|apple|سامسونگ|samsung|مایکروسافت|microsoft|اوپن\s*ای\s*آی|openai|متا|meta|تسلا|tesla|ماسک|هوا|آب\s*و\s*هوا|زلزله|سیل|قطار|هواپیما|اینترنت|شبکه|امنیت|سیاست|اقتصاد|ورزش|هنر|سینما|موسیقی|سلامت|درمان|واکسن|دانشگاه|مدرسه|حقوق|بیمه|مالیات|خبر|اخبار|رویداد|اتفاق|عرضه|رونمایی|انتشار|آپدیت|به\s*روزرسانی|version|model|product|release|update|news|price|phone|game|movie|series|election|result|score|weather|gpt|chatgpt|claude|llama|deepseek/iu;

/** True for a question about fresh news/models/prices/dates, not ordinary chat. */
export function isFreshInfoQuestion(text: string): boolean {
  const t = normalize(text);
  if (!t || t.length > 500) return false;
  if (/^(?:حالم|دلم|اعصابم)\s*بده|^(?:خسته|نگران|غمگین|تنها)م?$/iu.test(t)) return false;
  return FRESH.test(t) && QUESTION.test(t) && TOPIC.test(t);
}

const FOLLOW_UP =
  /(?:^|\s)(?:مثلاً?|مثلا|برای\s*مثال|مثال|یکی(?:ش|شو|شون|شونو|رو|دیگه)?|یکیش(?:و|ون)?|کدوم(?:ش|شون|و)?|کدومه|بیشتر|ادامه|دیگه|بازم|چند\s*تا|چندتا|چی\s*دیگه|لینک(?:ش|شو)?|منبع(?:ش|شو)?|جزئیات|توضیح\s*بده|بیشتر\s*توضیح|یعنی\s*چی|one\s+more|for\s+example|more\s+details?|which\s+one)(?=$|[\s،,؟?!.])/iu;

/** Short continuation like «مثلاً یکی رو بگو» that depends on the previous turn. */
export function isFollowUpQuestion(text: string): boolean {
  const t = normalize(text).replace(/[.!؟?]+$/g, "").trim();
  if (!t || t.length > 140) return false;
  if (/^(?:حالم|دلم|اعصابم)\s*بده/iu.test(t)) return false;
  return (
    FOLLOW_UP.test(t) ||
    /(?:یکی|یکیش|یکیشون)[^\n]{0,25}(?:بگو|بذار|مثال)/iu.test(t)
  );
}

type HistoryTurn = { role: string; parts: Array<{ text?: string }> };

/** True only when this follow-up continues a fresh-info/search turn. */
export function needsSearchFollowUp(history: HistoryTurn[], query: string): boolean {
  if (!isFollowUpQuestion(query)) return false;
  const prevUser = [...history].reverse().find((t) => t.role === "user" && t.parts?.[0]?.text);
  const lastModel = [...history].reverse().find((t) => t.role === "model" && t.parts?.[0]?.text);
  if (prevUser && isFreshInfoQuestion(prevUser.parts[0].text || "")) return true;
  return !!lastModel && /📚 منابع:|⏱ زمان بررسی/.test(lastModel.parts[0].text || "");
}
