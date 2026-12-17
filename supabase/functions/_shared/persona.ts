/** Natural-language personality modes for Nexa.
 *  A persona maps to one of the existing tone values in telegram_bot_preferences,
 *  so no schema change or new column is needed; the existing tone guides in
 *  tone.ts give each persona its voice. */

export type Persona = { tone: string; key: string; label: string; emoji: string };

export const PERSONAS: Record<string, Persona> = {
  friendly: { tone: "friendly", key: "friendly", label: "دوستانه و خودمانی", emoji: "😊" },
  formal: { tone: "formal", key: "formal", label: "رسمی و مؤدبانه", emoji: "👔" },
  romantic: { tone: "romantic", key: "romantic", label: "عاشقانه و شاعرانه", emoji: "❤️" },
  professional: { tone: "professional", key: "professional", label: "مربی و حرفه‌ای", emoji: "🎯" },
  creative: { tone: "creative", key: "creative", label: "خلاق و متفاوت", emoji: "🎨" },
  witty: { tone: "witty", key: "witty", label: "طنز و شوخ", emoji: "😄" },
  mystic: { tone: "mystic", key: "mystic", label: "شاعر و عارف", emoji: "🪷" },
};

/** Words a user can say after «حالت» / «شخصیت» / «mode» (without ZWNJ). */
const WORDS: Record<string, keyof typeof PERSONAS> = {
  دوستانه: "friendly", خودمانی: "friendly", عادی: "friendly", معمولی: "friendly",
  پیشفرض: "friendly", friendly: "friendly", normal: "friendly",
  رسمی: "formal", جدی: "formal", محترمانه: "formal", formal: "formal",
  عاشقانه: "romantic", رمانتیک: "romantic", عشق: "romantic", romantic: "romantic",
  مربی: "professional", کاوچ: "professional", کوچ: "professional", حرفه‌ای: "professional",
  حرفهای: "professional", تخصصی: "professional", coach: "professional", professional: "professional",
  خلاق: "creative", خلاقانه: "creative", هنرمند: "creative", هنری: "creative", creative: "creative",
  طنز: "witty", طناز: "witty", شوخ: "witty", شوخطبع: "witty", بامزه: "witty",
  باحال: "witty", خندهدار: "witty", witty: "witty", funny: "witty",
  شاعر: "mystic", شاعرانه: "mystic", عارف: "mystic", عارفانه: "mystic",
  مولانا: "mystic", صوفی: "mystic", mystic: "mystic", poetic: "mystic",
};

const ACTION =
  /(?:فعال|روشن|عوض|تغییر|کن|بشو|شو|بذار|بگذار|برو|برگرد|بزن)/u;

function normalize(text: string): string {
  return String(text || "")
    .replace(/[\u200c\u200e\u200f]/g, "")
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .trim();
}

/** Detect «حالت شاعر»، «شخصیت مربی کن»، «mode coach»، «برگرد به حالت عادی»… */
export function detectPersonaCommand(text: string): Persona | null {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 70 || raw.startsWith("/")) return null;
  const clean = normalize(raw).replace(/[.!؟?]+$/g, "").trim();
  if (!clean) return null;
  const body = clean.replace(
    /^(?:لطفا\s+|یه\s+لحظه\s+|بگو\s+|میخوام\s+(?:که\s+)?)?(?:برگرد\s+به\s+|برو\s+به\s+|وارد\s+|بذار\s+رو\s+|بگذار\s+رو\s+)?/iu,
    "",
  );
  const m =
    /(?:^|\s)(?:حالت|شخصیت|پرسونا|mode|persona)\s*(?:رو\s*)?(?:به\s*)?[«"'“]?([\p{L}\d-]+)[»"'”]?/iu
      .exec(body);
  if (!m) return null;
  const word = normalize(m[1]).toLowerCase();
  const key = WORDS[word];
  if (!key) return null;
  // Short chat that merely mentions a word («حالت شاعر چیه؟») is a question,
  // not a switch: require the whole message to be a command-like phrase.
  const hasAction = ACTION.test(body);
  const rest = body
    .replace(m[0], " ")
    .replace(/(?:رو\s*)?(?:فعال|روشن|عوض|تغییر|کن|بشو|شو|بذار|بگذار|برو|برگرد|بزن)/gu, " ")
    .replace(/[.!؟?،,]/g, " ")
    .trim();
  if (rest) return null;
  const startsAsCommand =
    /^(?:حالت|شخصیت|پرسونا|mode|persona)/iu.test(body);
  if (!startsAsCommand && !hasAction) return null;
  return PERSONAS[key] || null;
}

export function personaAppliedMessage(persona: Persona): string {
  return `🎭 حالت شخصیت روی ${persona.emoji} «${persona.label}» تنظیم شد.\nهر وقت خواستی برگردی، فقط بگو «حالت عادی».`;
}

export const PERSONA_HELP =
  "🎭 حالت‌های شخصیت: شاعر، طنز، مربی (coach)، رسمی، عاشقانه، خلاق، دوستانه.\nمثلاً بگو «حالت شاعر» یا «حالت مربی»؛ برای برگشت بگو «حالت عادی».";
