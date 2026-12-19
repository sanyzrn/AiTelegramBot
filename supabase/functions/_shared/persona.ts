/** Natural-language personality modes for Nexa.
 *  A persona maps to one of the four user-facing tones stored on the existing
 *  telegram_bot_preferences.tone column (no schema change); tone.ts gives each
 *  saved key its full voice guide. */

export type Persona = { tone: string; key: string; label: string; emoji: string };

export const PERSONAS: Record<string, Persona> = {
  friendly: { tone: "friendly", key: "friendly", label: "شوخ، بازیگوش و خلاق", emoji: "😄" },
  romantic: { tone: "romantic", key: "romantic", label: "عاشقانه و صمیمی", emoji: "❤️" },
  formal: { tone: "formal", key: "formal", label: "رسمی و تخصصی", emoji: "👔" },
  creative: { tone: "creative", key: "creative", label: "بداخلاق و بی‌ادب", emoji: "😤" },
};

/** Words a user can say after «حالت» / «شخصیت» / «mode» (without ZWNJ). */
const WORDS: Record<string, keyof typeof PERSONAS> = {
  دوستانه: "friendly", خودمانی: "friendly", عادی: "friendly", معمولی: "friendly",
  پیشفرض: "friendly", شوخ: "friendly", شوخطبع: "friendly", طنز: "friendly", طناز: "friendly",
  بامزه: "friendly", باحال: "friendly", خندهدار: "friendly", بازیگوش: "friendly",
  خلاق: "friendly", خلاقانه: "friendly", هنرمند: "friendly", هنری: "friendly",
  friendly: "friendly", normal: "friendly", funny: "friendly", witty: "friendly", playful: "friendly", creative: "friendly",
  عاشقانه: "romantic", صمیمی: "romantic", رمانتیک: "romantic", عشق: "romantic",
  شاعر: "romantic", شاعرانه: "romantic", عارف: "romantic", عارفانه: "romantic", مولانا: "romantic", صوفی: "romantic",
  romantic: "romantic", poetic: "romantic", mystic: "romantic",
  رسمی: "formal", جدی: "formal", محترمانه: "formal", مربی: "formal", کاوچ: "formal", کوچ: "formal",
  حرفهای: "formal", تخصصی: "formal", coach: "formal", formal: "formal", professional: "formal",
  بداخلاق: "creative", بیادب: "creative", بیادبی: "creative", عبوس: "creative", بدعنق: "creative",
  غرغرو: "creative", پررو: "creative", rude: "creative", grumpy: "creative", sassy: "creative",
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

/** Detect «حالت شوخ»، «حالت رسمی»، «شخصیت بداخلاق»، «mode rude»، «برگرد به حالت عادی»… */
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
    /(?:^|\s)(?:حالت|شخصیت|لحن|پرسونا|mode|persona|tone)\s*(?:رو\s*)?(?:به\s*)?[«"'“]?([\p{L}\d-]+)[»"'”]?/iu
      .exec(body);
  if (!m) return null;
  const word = normalize(m[1]).toLowerCase();
  const key = WORDS[word];
  if (!key) return null;
  const hasAction = ACTION.test(body);
  const rest = body
    .replace(m[0], " ")
    .replace(/(?:رو\s*)?(?:فعال|روشن|عوض|تغییر|کن|بشو|شو|بذار|بگذار|برو|برگرد|بزن)/gu, " ")
    .replace(/[.!؟?،,]/g, " ")
    .trim();
  if (rest) return null;
  const startsAsCommand =
    /^(?:حالت|شخصیت|لحن|پرسونا|mode|persona|tone)/iu.test(body);
  if (!startsAsCommand && !hasAction) return null;
  return PERSONAS[key] || null;
}

export function personaAppliedMessage(persona: Persona): string {
  return `🎭 لحن روی ${persona.emoji} «${persona.label}» تنظیم شد.\nهر وقت خواستی برگردی، فقط بگو «حالت عادی».`;
}

export const PERSONA_HELP =
  "🎭 چهار لحن داریم:\n😄 شوخ، بازیگوش و خلاق (پیش‌فرض)\n❤️ عاشقانه و صمیمی\n👔 رسمی و تخصصی\n😤 بداخلاق و بی‌ادب\nمثلاً بگو «حالت رسمی» یا «حالت بداخلاق»؛ برای برگشت بگو «حالت عادی».";
