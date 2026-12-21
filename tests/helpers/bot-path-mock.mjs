// End-to-end harness for both bot entrypoints (gateway reply and processor
// startWork). The real entry file, chat-engine, fresh-search and web-search
// modules are loaded; every other bot module is replaced with the controllable
// stubs below so a test can drive one Telegram input and capture the exact
// outgoing search/model request.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const MOCK_URL = import.meta.url;
const FUNCTIONS = '/supabase/functions/';
const REAL = [
  '/saeed-ai-ui/core/conversation.ts',
  '/saeed-ai-ui/core/search.ts',
  '/saeed-ai-v7/core/work.ts',
  '/_shared/chat-engine.ts',
  '/_shared/fresh-search.ts',
  '/_shared/web-search.ts',
  '/_shared/live-sources.ts',
  '/_shared/ai-errors.ts',
  '/_shared/tool-intent.ts',
  '/_shared/intent-model.ts',
  '/_shared/timer.ts',
  '/_shared/life-expenses.ts',
  '/_shared/life-context.ts',
  '/_shared/openai-compat.ts',
  '/_shared/format.ts',
  '/_shared/continuing.ts',
];

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const path = resolved.url.startsWith('file:') ? new URL(resolved.url).pathname : '';
    const i = path.indexOf(FUNCTIONS);
    if (i < 0) return resolved;
    const rel = path.slice(i + FUNCTIONS.length - 1);
    if (REAL.some((r) => rel.endsWith(r))) return resolved;
    return { url: MOCK_URL, shortCircuit: true };
  },
});

export const state = {
  history: [],
  pref: { telegram_user_id: 7, tone: 'friendly', answer_length: 'balanced', language: 'fa', pending_tool: 'chat', keyboard_page: 'home', auto_memory_enabled: false },
  userAi: { config: { provider: 'gemini', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' }, keys: { gemini: 'test-key' }, personal: false },
  searchCalls: [],
  generateCalls: [],
  sent: [],
  delivered: [],
  pending: [],
  dbOps: [],
  hasModelAnswer: false,
  speakError: false,
  voiceSent: 0,
};

export function resetState(opts = {}) {
  state.history = opts.history || [];
  state.pref = { ...state.pref, pending_tool: 'chat', ...(opts.pref || {}) };
  state.userAi = opts.userAi || state.userAi;
  state.searchCalls = [];
  state.generateCalls = [];
  state.sent = [];
  state.delivered = [];
  state.pending = [];
  state.dbOps = [];
  state.hasModelAnswer = !!opts.hasModelAnswer;
  state.speakError = !!opts.speakError;
  state.voiceSent = 0;
}

// --- database stub ---
const chain = (table) => {
  const b = {
    select: () => b, insert: () => b, update: () => b, upsert: () => b, delete: () => b,
    eq: () => b, lt: () => b, gt: () => b, gte: () => b, order: () => b, limit: () => b,
    single: async () => ({ data: { id: 1 }, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
    then: (res, rej) => Promise.resolve(
      state.hasModelAnswer && table === 'telegram_chat_messages'
        ? { data: [{ id: 1 }], error: null }
        : { data: null, error: null },
    ).then(res, rej),
  };
  return b;
};
export const db = {
  from: (table) => { state.dbOps.push(table); return chain(table); },
  rpc: async (name) => name === 'saeed_ai_reserve_daily'
    ? { data: { duplicate: false, allowed: true }, error: null }
    : { data: null, error: null },
};

// --- constants ---
export const ACCESS = { adminId: 1 };
export const admin = () => false;
export const TOKEN = 'test-token';
export const TTS_MODEL = '';
export const ADMIN = 1;
export const REACTION_ERROR = '❌';
export const ALREADY_HANDLED_MESSAGE = 'already';
export const INTERRUPTED_PLAIN_MESSAGE = 'interrupted';
export const INTERRUPTED_MESSAGE = 'interrupted';
export const RETRY_BUSY_MESSAGE = 'busy';
export const RECEIPT_PROMPT = 'receipt';
export const INBOX_IMAGE_PROMPT = 'inbox';

// --- transport / telegram ---
export const tg = async () => ({});
export const send = async (_chat, text) => { state.sent.push(String(text)); return {}; };
export const forward = async () => {};
export const deliver = async (_chat, text) => { state.delivered.push(String(text)); return {}; };
export const sendSpoiler = async () => {};
export const documentSend = async () => {};
export const sendVoice = async () => { state.voiceSent += 1; return {}; };
export const react = async () => {};
export const setFinalReaction = () => {};

// --- watchdog / stream / formatting ---
export const watchReply = async (_db, _update, _id, fn) => fn();
export const clearReplyWatch = async () => {};
export const createStreamDraft = () => null;
export const canFinalizeSingle = () => false;
export const stripMarkdown = (t) => t;
export const encodeTimings = () => 't';
export const pickReaction = () => '👍';
export const answerKeyboardMarkup = () => null;
export const answerTransformPrompt = () => '';

// --- routing / history / lifecycle ---
export const readHistory = async () => state.history;
export const loadMemories = async () => [];
export const loadMemoryRows = async () => [];
export const userTimeZone = async () => 'Asia/Tehran';
export const appendUserTurn = (history, parts) => {
  const out = history.map((t) => ({ role: t.role, parts: [...t.parts] }));
  const last = out[out.length - 1];
  if (last && last.role === 'user') last.parts.push(...parts);
  else out.push({ role: 'user', parts: [...parts] });
  return out;
};
export const saveFailedRetry = async () => {};
export const generate = async (s, keys, contents, system) => {
  state.generateCalls.push({ provider: s.provider, contents, system });
  return { text: 'جواب عادی', usage: {}, model: 'mock-model', provider: s.provider };
};
export const ai = () => generate();
export const failMessage = (reason) => String(reason);
export const systemPrompt = () => 'system public';
export const maybeAlertAdminFailure = async () => {};
export const maybeCelebrateStreak = async () => {};
export const rememberAutoFacts = async () => [];
export const isContinueRequest = () => false;
export const CONTINUE_PROMPT = '';
export const continueOrKeep = async (_db, _id, text) => text;
export const recordMemoryUse = async () => {};
export const usedMemories = () => [];
export const checkUsage = async () => null;
export const claimUsageWarning = () => false;
export const usageLimitMessage = () => 'limit';
export const usageUnavailableMessage = () => 'unavailable';
export const usageUnavailableSnapshot = () => ({ allowed: true });
export const usageWarningMessage = () => 'warning';
export const classifyAttempt = async () => 'answered';
export const claimRetry = async () => true;
export const releaseInterrupted = async () => {};
export const selectToolIntent = async () => 'chat';
export const parseJsonObject = () => null;
export const resolveCapabilities = async () => ({ input: {} });
export const modalityErrorCode = () => 'MODALITY';

// --- preferences / config / media ---
export const pref = async () => ({ ...state.pref });
export const save = async (_id, patch) => ({ ...state.pref, ...patch });
export const userCfg = async () => state.userAi;
export const userConfig = async () => state.userAi;
export const media = () => null;
export const doc = () => null;
export const parseDoc = () => ({ text: '', partial: false, note: 'x' });
export const repo = async () => ({ prompt: '', name: 'x', read: 0, total: 0 });
export const file = async () => new Uint8Array();
export const base64 = () => '';

// --- unused tool modules ---
export const handleLifeMessage = async () => ({});
export const recordExpenses = async () => {};
export const calculateExact = () => '';
export const parseTimerRequest = () => null;
export const isLifeCommand = () => false;
export const isSpokenRequest = () => false;
export const proposeInboxFromText = async () => false;
export const funPrompt = (t) => t;
export const isFunDuplicate = () => false;
export const isFunTool = () => false;
export const pickFunBank = () => 'fun';
export const rememberFun = () => {};
export const parseReceiptJson = () => null;
export const proposeReceipt = async () => {};
export const synthesize = async () => {
  if (state.speakError) throw Error('TTS_DOWN');
  return { mp3: new Uint8Array([1]), seconds: 1 };
};
export const saveTasks = async () => {};
export const scheduleRealTimer = async () => {};
export const setReminder = async () => {};

// --- fetch + entrypoints ---
function groundedBody(provider) {
  if (provider === 'openrouter') {
    return {
      choices: [{
        message: {
          content: 'پاسخ آزمایشی',
          annotations: [{ url_citation: { url: 'https://example.com/result', title: 'منبع' } }],
        },
      }],
    };
  }
  return {
    candidates: [{
      content: { parts: [{ text: 'پاسخ آزمایشی' }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/result', title: 'منبع' } }] },
    }],
  };
}

const realFetch = globalThis.fetch;
// Telegram network calls are answered locally; provider calls are captured.
export function captureFetch(url, init) {
  const s = String(url);
  if (s.startsWith('https://api.telegram.org/')) {
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }
  const body = init?.body ? JSON.parse(init.body) : {};
  const provider = s.includes('openrouter.ai') ? 'openrouter' : 'gemini';
  const sent = provider === 'openrouter'
    ? body.messages?.at(-1)?.content
    : body.contents?.[0]?.parts?.[0]?.text;
  const system = provider === 'openrouter'
    ? body.messages?.[0]?.content
    : body.systemInstruction?.parts?.[0]?.text;
  const isSearch = provider === 'openrouter'
    ? Array.isArray(body.plugins) && body.plugins.some((p) => p && p.id === 'web')
    : JSON.stringify(body.tools || '').includes('google_search');
  if (s.includes('generativelanguage.googleapis.com') || s.includes('openrouter.ai')) {
    if (isSearch) state.searchCalls.push({ provider, sent, system, body });
    else state.generateCalls.push({ provider, sent, system, body });
    return {
      ok: true, status: 200,
      json: async () => groundedBody(provider),
      text: async () => JSON.stringify(groundedBody(provider)),
    };
  }
  return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
}

export async function runBotPath(path, opts) {
  resetState(opts);
  const provider = opts.provider || 'gemini';
  const cfg = provider === 'openrouter'
    ? { provider: 'openrouter', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' }
    : { provider: 'gemini', gemini: 'gemini-3.5-flash', openrouter: 'x/y', search: 'gemini-3.5-flash' };
  const keys = provider === 'openrouter' ? { gemini: 'test-key', openrouter: 'or-key' } : { gemini: 'test-key' };
  state.userAi = { ...state.userAi, config: cfg, keys, personal: false };
  globalThis.Deno = globalThis.Deno || { env: { get: () => '' } };
  globalThis.EdgeRuntime = { waitUntil: (p) => { state.pending.push(Promise.resolve(p)); } };
  globalThis.fetch = async (url, init) => captureFetch(url, init);
  try {
    const m = {
      message_id: 10,
      text: opts.prompt,
      ...(opts.voice ? { voice: { file_id: 'voice-1' } } : {}),
      from: { id: 7 },
      chat: { id: opts.chatId || 7, type: 'private' },
      reply_to_message: null,
    };
    if (path === 'gateway') {
      const { reply } = await import('../../supabase/functions/saeed-ai-ui/core/conversation.ts');
      await reply(m, 100, null, { pref: { ...state.pref }, ai: state.userAi });
    } else {
      const { startWork } = await import('../../supabase/functions/saeed-ai-v7/core/work.ts');
      await startWork(m, 100, 'chat', opts.prompt, null, { p: { ...state.pref }, userAi: state.userAi });
      await Promise.all(state.pending);
      // waitReply runs work asynchronously through watchReply; flush all microtasks.
      await new Promise((r) => setTimeout(r, 0));
      await Promise.all(state.pending);
    }
    return {
      searchCalls: state.searchCalls,
      generateCalls: state.generateCalls,
      sent: state.sent,
      delivered: state.delivered,
      voiceSent: state.voiceSent,
    };
  } finally {
    globalThis.fetch = realFetch;
  }
}

export { pathToFileURL };
