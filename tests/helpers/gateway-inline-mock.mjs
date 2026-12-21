// Loads the REAL saeed-ai-ui webhook entrypoint with a fake model and fake
// Telegram/DB so inline queries can be tested through the actual webhook path.
import { registerHooks } from 'node:module';
import { fakeDb } from './fake-db.mjs';

const MOCK_URL = import.meta.url;
const FUNCTIONS = '/supabase/functions/';
const REAL = [
  '/_shared/inline-mode.ts',
  '/_shared/usage.ts',
  '/_shared/format.ts',
  '/_shared/timezone.ts',
];

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    const path = resolved.url.startsWith('file:') ? new URL(resolved.url).pathname : '';
    const i = path.indexOf(FUNCTIONS);
    if (i < 0) return resolved;
    if (path.endsWith('/saeed-ai-ui/index.ts')) return resolved;
    const rel = path.slice(i + FUNCTIONS.length - 1);
    if (REAL.some((r) => rel.endsWith(r))) return resolved;
    return { url: MOCK_URL, shortCircuit: true };
  },
});

export const state = {
  db: fakeDb(),
  accessVerdict: 'allowed',
  rateOk: true,
  personal: false,
  telegram: [],
  replyCalls: [],
  forwardCalls: [],
  generateCalls: [],
  model: null,
  pending: [],
  handler: null,
  telegramFail: null,
};

export function resetGateway(opts = {}) {
  state.db = opts.db || fakeDb();
  state.accessVerdict = opts.accessVerdict || 'allowed';
  state.rateOk = opts.rateOk !== false;
  state.personal = !!opts.personal;
  state.telegram = [];
  state.replyCalls = [];
  state.forwardCalls = [];
  state.generateCalls = [];
  state.pending = [];
  state.model = opts.model || null;
  state.telegramFail = opts.telegramFail || null;
}

// Dynamic wrapper so a test can swap state.db (for example with a failing DB).
export const db = {
  from: (table) => state.db.from(table),
  rpc: (name, args) => state.db.rpc(name, args),
};

export const ACCESS = { adminId: '1' };
export const admin = () => false;
export const RATE_LIMIT = 20;
export const BASE = '';
export const WEBAPP_URL = '';
export const ready = () => true;
export const out = (x, status = 200) =>
  Response.json(x, { status, headers: { 'Cache-Control': 'no-store' } });

export const tg = async (method, payload) => {
  state.telegram.push({ method, payload });
  if (state.telegramFail && state.telegramFail(method, payload)) throw Error('TG_FAIL');
  return { message_id: 1 };
};
export const access = async () => state.accessVerdict;
export const equal = (a, b) => a === b;
export const forward = async (update) => { state.forwardCalls.push(update); };
export const hook = async () => 'secret';
export const send = async (chat, text) => { state.replyCalls.push({ chat, text }); };
export const withinRate = async () => state.rateOk;
export const userConfig = async () => ({
  config: { provider: 'gemini', gemini: 'mock-model', openrouter: 'mock/model', search: 'mock-model' },
  keys: { gemini: 'mock-key' },
  personal: state.personal,
});
export const MENUS = new Set();
export const readHistory = async () => [];
export const reply = async (...args) => { state.replyCalls.push({ reply: args }); };
export const groundedSearch = async () => ({ text: 'search', usage: {}, model: 'mock', provider: 'gemini', sources: 0 });
export const searchMessage = (x) => String(x);

export const clearReplyWatch = async () => {};
export const APP_VERSION = '10.17.0';
export const selectToolIntent = async () => 'chat';
export const forwardsPendingTool = () => false;
export const mustForward = () => false;
export const esc = (x) => String(x);
export const stripRepeatedIntro = (x) => String(x);
export const validatePersonalApiKey = async () => true;
export const isProvider = () => true;
export const isValidCustomModel = () => true;
export const normalizeBaseUrl = (x) => String(x);
export const react = async () => {};
export const REACTION_THINKING = '🤔';
export const detectPersonaCommand = () => null;
export const personaAppliedMessage = () => '';
export const cleanAnswer = (text) => String(text || '');

export const generateChat = async (cfg, keys, contents, system, opts) => {
  state.generateCalls.push({ cfg, keys, contents, system, opts });
  if (state.model) return state.model(contents, system, opts);
  return { text: 'پاسخ آزمایشی', usage: {}, model: 'mock', provider: cfg.provider, sources: 0 };
};

let instanceSeq = 0;
export async function installGateway({ fresh = false } = {}) {
  globalThis.Deno = { env: { get: () => '' }, serve: (handler) => { state.handler = handler; } };
  globalThis.EdgeRuntime = { waitUntil: (p) => { state.pending.push(Promise.resolve(p)); } };
  const spec = fresh
    ? `../../supabase/functions/saeed-ai-ui/index.ts?instance=${++instanceSeq}`
    : '../../supabase/functions/saeed-ai-ui/index.ts';
  await import(spec);
  return state.handler;
}
