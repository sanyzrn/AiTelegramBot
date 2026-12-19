/** Short text games with inline buttons: «حدس کلمه», «حدس فیلم», «۲۱ سؤال».
 *  State lives in the existing telegram_chat_messages table under a fixed
 *  negative chat id as a FUNGAME: JSON row (no schema change, auto-pruned). */
import { parseJsonObject } from "./ai.ts";
import { faDigits } from "./format.ts";
import {
  createMovieGame,
  createWordGame,
  funUsed,
  guessTwentyItem,
  normalizeFunText,
  rememberFun,
  seededShuffle,
  TWENTY_QUESTIONS,
} from "./fun.ts";

export const GAME_STATE_CHAT = -777;
export const GAME_STATE_PREFIX = "FUNGAME:";
export const GAME_TTL_MS = 14 * 60 * 1000;
export const TWENTY_MAX_ROUNDS = 7;

export type GameKind = "word" | "movie" | "twenty";

export interface PickState {
  v: 1;
  id: string;
  kind: "word" | "movie";
  answer: string;
  clues: string[];
  options: string[];
  correct: number;
  removed: number[];
  createdAt: number;
}

export interface TwentyState {
  v: 1;
  id: string;
  kind: "twenty";
  round: number;
  history: Array<{ q: string; a: string }>;
  bank: Array<{ attr: number; ans: number | null }>;
  asked: string[];
  currentAttr: number | null;
  guess: string | null;
  createdAt: number;
}

export type GameState = PickState | TwentyState;

export interface FunGamesDeps {
  // deno-lint-ignore no-explicit-any
  db: any;
  // deno-lint-ignore no-explicit-any
  tg: (method: string, payload: Record<string, unknown>) => Promise<any>;
  userId: number;
  chatId: number;
  askAi?: (prompt: string, system: string) => Promise<string>;
  recent?: string[];
}

export function newGameId(): string {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function loadState(deps: FunGamesDeps, gameId: string): Promise<GameState | null> {
  const { data, error } = await deps.db.from("telegram_chat_messages")
    .select("body,created_at")
    .eq("telegram_user_id", deps.userId)
    .eq("telegram_chat_id", GAME_STATE_CHAT)
    .order("id", { ascending: false })
    .limit(8);
  if (error) return null;
  for (const row of data || []) {
    const body = String((row as { body?: string }).body || "");
    if (!body.startsWith(GAME_STATE_PREFIX)) continue;
    try {
      const st = JSON.parse(body.slice(GAME_STATE_PREFIX.length)) as GameState;
      if (st?.id !== gameId) continue;
      const created = Number((row as { created_at?: string }).created_at ? Date.parse(String((row as { created_at?: string }).created_at)) : NaN);
      const age = Date.now() - (Number.isFinite(created) ? created : st.createdAt);
      if (age > GAME_TTL_MS) return null;
      return st;
    } catch { /* ignore corrupt row */ }
  }
  return null;
}

async function saveState(deps: FunGamesDeps, state: GameState): Promise<boolean> {
  await deps.db.from("telegram_chat_messages").delete()
    .eq("telegram_user_id", deps.userId).eq("telegram_chat_id", GAME_STATE_CHAT);
  const { error } = await deps.db.from("telegram_chat_messages").insert({
    telegram_user_id: deps.userId,
    telegram_chat_id: GAME_STATE_CHAT,
    role: "model",
    kind: "text",
    body: GAME_STATE_PREFIX + JSON.stringify(state),
  });
  return !error;
}

async function clearState(deps: FunGamesDeps) {
  await deps.db.from("telegram_chat_messages").delete()
    .eq("telegram_user_id", deps.userId).eq("telegram_chat_id", GAME_STATE_CHAT);
}

function avoidList(deps: FunGamesDeps, tool: string): string[] {
  return [...(deps.recent || []), ...funUsed(deps.userId, tool)];
}

function gameMenuKeyboard(_text: string, current?: GameKind) {
  const row: Array<{ text: string; callback_data: string }> = [];
  if (current) row.push({ text: "🔁 یکی دیگه", callback_data: `fg:new:${current}` });
  if (current !== "word") row.push({ text: "🎯 حدس کلمه", callback_data: "fg:new:word" });
  if (current !== "movie") row.push({ text: "🎬 حدس فیلم", callback_data: "fg:new:movie" });
  if (current !== "twenty") row.push({ text: "❓ ۲۱ سؤال", callback_data: "fg:new:twenty" });
  return { inline_keyboard: [row] };
}

async function sendGame(deps: FunGamesDeps, text: string, markup: unknown) {
  await deps.tg("sendMessage", {
    chat_id: deps.chatId,
    text,
    reply_markup: markup,
  });
}

async function editGame(deps: FunGamesDeps, messageId: number, text: string, markup?: unknown) {
  try {
    await deps.tg("editMessageText", {
      chat_id: deps.chatId,
      message_id: messageId,
      text,
      ...(markup ? { reply_markup: markup } : {}),
    });
  } catch { /* message may be gone or unchanged */ }
}

/** Validate AI output for word/movie; returns null when unusable. */
export function parsePickGameJson(
  raw: string,
  seed: string,
): { answer: string; clues: [string, string, string]; options: string[]; correct: number } | null {
  const j = parseJsonObject(raw) as {
    answer?: unknown;
    clues?: unknown;
    decoys?: unknown;
  } | null;
  if (!j) return null;
  const answer = String(j.answer ?? "").trim();
  const clues = Array.isArray(j.clues) ? j.clues.map((x) => String(x ?? "").trim()) : [];
  const decoys = Array.isArray(j.decoys) ? j.decoys.map((x) => String(x ?? "").trim()) : [];
  if (!answer || answer.length > 40) return null;
  if (clues.length < 3 || clues.some((c) => c.length < 2 || c.length > 120)) return null;
  const uniqDecoys = [...new Set(decoys.filter((d) => d && d.length <= 40 && normalizeFunText(d) !== normalizeFunText(answer)))];
  if (uniqDecoys.length < 3) return null;
  const options = seededShuffle([answer, ...uniqDecoys.slice(0, 3)], seed + "o");
  return { answer, clues: [clues[0], clues[1], clues[2]], options, correct: options.indexOf(answer) };
}

async function generatePick(deps: FunGamesDeps, kind: "word" | "movie", seed: string) {
  const tool = kind === "word" ? "wordgame" : "moviegame";
  const avoid = avoidList(deps, tool);
  if (deps.askAi) {
    const label = kind === "word" ? "یک کلمه‌ی فارسی روزمره (شیء، غذا، حیوان یا مکان)" : "یک فیلم معروف و شناخته‌شده برای همه";
    const prompt =
      `Create ONE fresh Persian multiple-choice guessing game about ${label}. ` +
      `Return ONLY minified JSON: {"answer":"...","clues":["...","...","..."],"decoys":["...","...","..."]}. ` +
      (kind === "word"
        ? "Three short, clever clues that get progressively easier (max 60 Persian characters each), never say the word itself. "
        : "Three short, clever clues about the movie (characters, director, story, or famous line — max 60 Persian characters each), never name the movie or an actor's full name in the clues. ") +
      "The three decoys must be different plausible Persian words/titles of the same kind, not synonyms. " +
      (avoid.length ? `Do not reuse these earlier answers: ${avoid.slice(0, 8).map((x) => String(x).replace(/\s+/g, " ").slice(0, 40)).join(" | ")}.` : "") +
      ` Variation seed: ${seed}`;
    const raw = await deps.askAi(prompt, "Return only minified JSON. Persian content; no prose.").catch(() => "");
    const parsed = parsePickGameJson(raw, seed);
    if (parsed && !avoid.some((a) => normalizeFunText(a) === normalizeFunText(parsed.answer))) return parsed;
  }
  const bank = kind === "word" ? createWordGame(seed, avoid) : createMovieGame(seed, avoid);
  return bank;
}

/** Start a word/movie game from a button or typed command. */
export async function startPickGame(deps: FunGamesDeps, kind: "word" | "movie"): Promise<GameState | null> {
  const seed = newGameId() + Date.now().toString(36);
  const game = await generatePick(deps, kind, seed);
  const id = newGameId();
  const state: PickState = {
    v: 1,
    id,
    kind,
    answer: game.answer,
    clues: game.clues,
    options: game.options,
    correct: game.correct,
    removed: [],
    createdAt: Date.now(),
  };
  await saveState(deps, state);
  rememberFun(deps.userId, kind === "word" ? "wordgame" : "moviegame", game.answer);
  const title = kind === "word" ? "🎯 حدس کلمه" : "🎬 حدس فیلم";
  const text = `${title}\n\n${game.clues.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\nکدوم گزینه درسته؟ 🤔`;
  const keyboard = {
    inline_keyboard: [
      ...state.options.map((opt, i) => [{ text: `${i + 1}. ${opt}`, callback_data: `fg:pick:${id}:${i}` }]),
      [{ text: "🔁 یکی دیگه", callback_data: `fg:new:${kind}` }],
    ],
  };
  await sendGame(deps, text, keyboard);
  return state;
}

function twentyKeyboard(id: string) {
  return {
    inline_keyboard: [
      [
        { text: "✅ بله", callback_data: `fg:q:${id}:1` },
        { text: "❌ نه", callback_data: `fg:q:${id}:0` },
        { text: "🤷 نمی‌دونم", callback_data: `fg:q:${id}:2` },
      ],
      [{ text: "🛑 بی‌خیال", callback_data: "fg:new:menu" }],
    ],
  };
}

function guessKeyboard(id: string) {
  return {
    inline_keyboard: [
      [
        { text: "✅ آره، همینه!", callback_data: `fg:q:${id}:3` },
        { text: "❌ نه، نیست", callback_data: `fg:q:${id}:4` },
      ],
    ],
  };
}

async function askTwenty(deps: FunGamesDeps, state: TwentyState): Promise<void> {
  let guess: string | null = null;
  let question: string | null = null;
  if (deps.askAi) {
    const historyText = state.history.length
      ? state.history.map((h, i) => `${i + 1}) ${h.q} → ${h.a}`).join("\n")
      : "هنوز جوابی نداده.";
    const wrong = state.history
      .map((h) => h.q)
      .filter((q) => q.startsWith("(حدس من:"))
      .map((q) => q.replace(/^\(حدس من:\s*/, "").replace(/\)\s*$/, "").trim())
      .filter(Boolean);
    const mustGuess = state.round >= TWENTY_MAX_ROUNDS;
    const prompt =
      `You play 21 questions in Persian. The user thinks of an animal, food, or everyday object (never a person or celebrity). ` +
      `Questions and answers so far:\n${historyText}\n\n` +
      (mustGuess
        ? "You MUST guess now. Return ONLY minified JSON: {\"question\":null,\"guess\":\"یک اسم فارسی کوتاه\"}. "
        : `After at least 3 answers, if you are reasonably confident (about 70%+) make your single best guess; otherwise ask ONE short new yes/no question. ` +
          `Never repeat a question already asked: ${state.asked.join(" | ") || "none"}. `) +
      (wrong.length ? `Never guess an item already marked wrong: ${wrong.join(" | ")}. ` : "") +
      `Return ONLY minified JSON: {"question": "سؤال بله/خیر" , "guess": null} OR {"question": null, "guess": "اسم کوتاه"}.`;
    const raw = await deps.askAi(prompt, "Return only minified JSON. Persian, short.").catch(() => "");
    const j = parseJsonObject(raw) as { question?: unknown; guess?: unknown } | null;
    if (j) {
      const g = String(j.guess ?? "").trim();
      const q = String(j.question ?? "").trim();
      if (g && g.length <= 40 && !wrong.some((w) => normalizeFunText(w) === normalizeFunText(g))) guess = g;
      else if (q && q.length <= 140 && !state.asked.some((x) => normalizeFunText(x) === normalizeFunText(q))) question = q;
    }
  }
  // On the last round only a guess is allowed; never spill into another question.
  if (state.round >= TWENTY_MAX_ROUNDS && !guess) question = null;
  if (!guess && !question) {
    const next = TWENTY_QUESTIONS.find((q) => !state.asked.includes(q.question));
    if (state.round >= TWENTY_MAX_ROUNDS || !next) {
      const answers = TWENTY_QUESTIONS.map((q) => {
        const b = state.bank.find((x) => x.attr === q.attr);
        return b ? b.ans : null;
      });
      guess = guessTwentyItem(answers);
    } else question = next.question;
  }
  if (guess) {
    state.guess = guess;
    await saveState(deps, state);
    await sendGame(deps, `🤔 حدس می‌زنم «${guess}»! درسته؟`, guessKeyboard(state.id));
    return;
  }
  state.asked.push(question!);
  const next = TWENTY_QUESTIONS.find((q) => q.question === question);
  state.currentAttr = next ? next.attr : null;
  await saveState(deps, state);
  const num = state.round + 1;
  const text = num === 1
    ? `❓ ۲۱ سؤال\n\nیه چیز (حیوان، غذا یا وسیله) تو ذهنت انتخاب کن؛ من با سؤال‌های بله/خیر حدس می‌زنم! 😉\n\nسؤال ۱: ${question}`
    : `سؤال ${faDigits(num)}: ${question}`;
  await sendGame(deps, text, twentyKeyboard(state.id));
}

/** Start the 21-questions game. */
export async function startTwentyGame(deps: FunGamesDeps): Promise<GameState> {
  const state: TwentyState = {
    v: 1,
    id: newGameId(),
    kind: "twenty",
    round: 0,
    history: [],
    bank: [],
    asked: [],
    currentAttr: null,
    guess: null,
    createdAt: Date.now(),
  };
  await askTwenty(deps, state);
  return state;
}

/** Entry point for typed commands and buttons (fg:new:...). */
export async function handleGameStart(deps: FunGamesDeps, kind: GameKind): Promise<void> {
  if (kind === "twenty") await startTwentyGame(deps);
  else await startPickGame(deps, kind);
}

/** Entry point for every inline callback starting with fg:. */
export async function handleGameCallback(
  deps: FunGamesDeps,
  data: string,
  messageId: number,
): Promise<boolean> {
  if (!data.startsWith("fg:")) return false;
  const parts = data.split(":");
  const action = parts[1];
  if (action === "new") {
    const kind = parts[2];
    if (kind === "menu") {
      await editGame(deps, messageId, "🎮 هر وقت خواستی یه بازی جدید شروع کن:", gameMenuKeyboard(""));
      return true;
    }
    if (kind === "word" || kind === "movie" || kind === "twenty") {
      await clearState(deps);
      await handleGameStart(deps, kind);
    }
    return true;
  }
  if (action === "pick") {
    const gameId = parts[2] || "", idx = Number(parts[3]);
    const st = await loadState(deps, gameId);
    if (!st || st.kind === "twenty") {
      await editGame(deps, messageId, "⌛ این بازی منقضی شد؛ یه بازی جدید شروع کن:", gameMenuKeyboard(""));
      return true;
    }
    const state = st as PickState;
    const title = state.kind === "word" ? "🎯 حدس کلمه" : "🎬 حدس فیلم";
    const base = `${title}\n\n${state.clues.map((c, i) => `${i + 1}. ${c}`).join("\n")}`;
    if (idx === state.correct) {
      await rememberFunGameWin(deps, state);
      await clearState(deps);
      await editGame(
        deps,
        messageId,
        `${base}\n\n✅ درست بود! جواب: «${state.answer}» 🎉`,
        gameMenuKeyboard("", state.kind),
      );
      return true;
    }
    if (!state.removed.includes(idx)) state.removed.push(idx);
    const remaining = state.options.map((opt, i) => ({ opt, i })).filter((x) => !state.removed.includes(x.i) && x.i !== state.correct);
    if (!remaining.length) {
      await rememberFunGameWin(deps, state);
      await clearState(deps);
      await editGame(
        deps,
        messageId,
        `${base}\n\n❌ نه! جواب درست «${state.answer}» بود.`,
        gameMenuKeyboard("", state.kind),
      );
      return true;
    }
    await saveState(deps, state);
    await editGame(deps, messageId, `${base}\n\n❌ نه! دوباره فکر کن 🤔`, {
      inline_keyboard: [
        ...remaining.map(({ opt, i }) => [{ text: `${i + 1}. ${opt}`, callback_data: `fg:pick:${state.id}:${i}` }]),
        [{ text: "🔁 یکی دیگه", callback_data: `fg:new:${state.kind}` }],
      ],
    });
    return true;
  }
  if (action === "q") {
    const gameId = parts[2] || "", ans = Number(parts[3]);
    const st = await loadState(deps, gameId);
    if (!st || st.kind !== "twenty") {
      await editGame(deps, messageId, "⌛ این بازی منقضی شد؛ یه بازی جدید شروع کن:", gameMenuKeyboard(""));
      return true;
    }
    const state = st as TwentyState;
    if (ans === 3) {
      await clearState(deps);
      await editGame(deps, messageId, `🎉 ایول! درست حدس زدم: «${state.guess || "؟"}» 😎`, gameMenuKeyboard("", "twenty"));
      return true;
    }
    if (ans === 4) {
      state.history.push({ q: `(حدس من: ${state.guess || "؟"})`, a: "اشتباه بود" });
      state.guess = null;
      const wrongCount = state.history.filter((h) => h.q.startsWith("(حدس من:")).length;
      if (state.round >= TWENTY_MAX_ROUNDS + 1 || wrongCount >= 2) {
        await clearState(deps);
        await editGame(deps, messageId, "🏳️ تسلیم شدم! چی بود؟ 😅", gameMenuKeyboard("", "twenty"));
        return true;
      }
      await askTwenty(deps, state);
      return true;
    }
    const label = ans === 1 ? "بله" : ans === 0 ? "نه" : "نمی‌دونم";
    state.history.push({ q: state.asked[state.asked.length - 1] || "سؤال", a: label });
    if (state.currentAttr !== null) state.bank.push({ attr: state.currentAttr, ans: ans === 2 ? null : ans });
    state.round++;
    await editGame(deps, messageId, `➡️ جوابت: ${label}`, undefined);
    await askTwenty(deps, state);
    return true;
  }
  return true;
}

async function rememberFunGameWin(deps: FunGamesDeps, state: PickState) {
  rememberFun(deps.userId, state.kind === "word" ? "wordgame" : "moviegame", state.answer);
}
