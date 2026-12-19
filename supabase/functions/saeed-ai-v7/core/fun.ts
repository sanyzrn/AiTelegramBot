/** v7 glue for the short button games: active-provider AI, quota, transport. */
import { ai } from "./model.ts";
import { db, tg } from "./state.ts";
import { userCfg } from "./admin.ts";
import { charge } from "./work.ts";
import {
  GAME_STATE_CHAT,
  handleGameCallback,
  handleGameStart,
  type FunGamesDeps,
  type GameKind,
} from "../../_shared/fun-games.ts";

async function recentTexts(id: number): Promise<string[]> {
  const { data } = await db.from("telegram_chat_messages")
    .select("body")
    .eq("telegram_user_id", id)
    .eq("role", "model")
    .neq("telegram_chat_id", GAME_STATE_CHAT)
    .order("id", { ascending: false })
    .limit(10);
  return (data || [])
    .map((r: { body?: unknown }) => String(r.body || ""))
    .filter((b: string) => b && !b.startsWith("FUNGAME:"));
}

async function gameDeps(id: number, chat: number): Promise<FunGamesDeps> {
  const [userAi, recent] = await Promise.all([userCfg(id), recentTexts(id)]);
  const s = userAi.config, keys = userAi.keys;
  return {
    db,
    tg,
    userId: id,
    chatId: chat,
    recent,
    askAi: async (prompt: string, system: string) => {
      const r = await ai(s, keys, [{ role: "user", parts: [{ text: prompt }] }], system, {
        maxTokens: 512,
        retry: false,
      });
      return r.text || "";
    },
  };
}

/** Start one of the three games (charged like any AI request). */
export async function startFunGame(id: number, chat: number, kind: GameKind, update: number) {
  if (!(await charge(id, chat, update))) return;
  try {
    await handleGameStart(await gameDeps(id, chat), kind);
  } catch (e) {
    console.error("GAME_START", e instanceof Error ? e.message.slice(0, 60) : "ERR");
    await tg("sendMessage", {
      chat_id: chat,
      text: "🎮 نتونستم بازی رو شروع کنم؛ یه بار دیگه امتحان کن.",
    }).catch(() => {});
  }
}

/** Inline-button callback handler for all fg:* game buttons. */
export async function handleFunCallback(
  id: number,
  chat: number,
  data: string,
  messageId: number,
  update: number,
): Promise<boolean> {
  if (!data.startsWith("fg:")) return false;
  const usesAi = /^fg:new:(?:word|movie|twenty)$/.test(data) ||
    /^fg:q:[^:]+:[0124]$/.test(data);
  if (usesAi && !(await charge(id, chat, update))) return true;
  try {
    return await handleGameCallback(await gameDeps(id, chat), data, messageId);
  } catch (e) {
    console.error("GAME_CALLBACK", e instanceof Error ? e.message.slice(0, 60) : "ERR");
    await tg("sendMessage", {
      chat_id: chat,
      text: "🎮 یه مشکل پیش اومد؛ دوباره امتحان کن.",
    }).catch(() => {});
    return true;
  }
}
