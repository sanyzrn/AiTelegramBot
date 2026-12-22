/**
 * Minimal in-memory stand-in for the supabase-js query builder used by the
 * Edge Functions: select/insert/upsert/update/delete with eq/neq/gt/gte/lt/lte/in,
 * order, limit, maybeSingle/single, count/head and rpc hooks.
 */
/** Column defaults of the real schema that the code relies on. */
const DEFAULTS = {
  saeed_ai_shopping: { done: false },
  saeed_ai_tasks: { done: false, priority: 2 },
  saeed_ai_reminders: { sent: false, canceled: false, status: 'pending', attempt_count: 0, repeat_rule: 'none' },
  saeed_ai_watchers: { active: true, recurring: false },
  saeed_ai_briefing_preferences: { enabled: false, send_hour: 7, timezone: 'Asia/Tehran', weekly_enabled: false, voice: false },
};

export function fakeDb(seed = {}, { rpc = {} } = {}) {
  const tables = new Map(Object.entries(seed).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
  const ids = new Map();
  const log = [];
  const rows = (t) => {
    if (!tables.has(t)) tables.set(t, []);
    return tables.get(t);
  };
  const nextId = (t) => {
    const cur = ids.get(t) ?? Math.max(0, ...rows(t).map((r) => Number(r.id) || 0));
    ids.set(t, cur + 1);
    return cur + 1;
  };
  const cmp = (a, b) => (a === b ? 0 : a === null || a === undefined ? -1 : b === null || b === undefined ? 1 : a < b ? -1 : 1);

  class Query {
    constructor(table) {
      Object.assign(this, { table, op: 'select', filters: [], orders: [], max: Infinity, returning: false, countMode: null, head: false });
    }
    select(_cols, opts = {}) {
      if (this.op === 'select') {
        this.countMode = opts.count || null;
        this.head = !!opts.head;
      } else this.returning = true;
      return this;
    }
    insert(values) { this.op = 'insert'; this.values = [].concat(values); return this; }
    upsert(values, opts = {}) { this.op = 'upsert'; this.values = [].concat(values); this.opts = opts; return this; }
    update(patch) { this.op = 'update'; this.patch = patch; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(k, v) { this.filters.push((r) => r[k] === v || (r[k] != null && v != null && String(r[k]) === String(v) && typeof r[k] !== 'boolean')); return this; }
    neq(k, v) { this.filters.push((r) => r[k] !== v); return this; }
    gt(k, v) { this.filters.push((r) => r[k] != null && r[k] > v); return this; }
    gte(k, v) { this.filters.push((r) => r[k] != null && r[k] >= v); return this; }
    lt(k, v) { this.filters.push((r) => r[k] != null && r[k] < v); return this; }
    lte(k, v) { this.filters.push((r) => r[k] != null && r[k] <= v); return this; }
    in(k, vs) { this.filters.push((r) => vs.includes(r[k])); return this; }
    is(k, v) { this.filters.push((r) => (r[k] ?? null) === v); return this; }
    order(k, opts = {}) { this.orders.push([k, opts.ascending !== false]); return this; }
    limit(n) { this.max = n; return this; }
    maybeSingle() { this.single_ = 'maybe'; return this; }
    single() { this.single_ = 'one'; return this; }
    match(r) { return this.filters.every((f) => f(r)); }
    run() {
      const all = rows(this.table);
      let data = [];
      if (this.op === 'select') {
        data = all.filter((r) => this.match(r));
        for (const [k, asc] of [...this.orders].reverse()) data = [...data].sort((a, b) => (asc ? 1 : -1) * cmp(a[k], b[k]));
        const count = data.length;
        data = data.slice(0, this.max).map((r) => ({ ...r }));
        if (this.countMode) return { data: this.head ? null : data, count, error: null };
      } else if (this.op === 'insert') {
        data = this.values.map((v) => {
          const row = { id: v.id ?? nextId(this.table), created_at: new Date().toISOString(), ...DEFAULTS[this.table], ...v };
          all.push(row);
          return { ...row };
        });
      } else if (this.op === 'upsert') {
        const keys = String(this.opts?.onConflict || 'id').split(',').map((s) => s.trim());
        for (const v of this.values) {
          const hit = all.find((r) => keys.every((k) => v[k] !== undefined && v[k] !== null && r[k] === v[k]));
          if (hit) {
            if (!this.opts?.ignoreDuplicates) { Object.assign(hit, v); data.push({ ...hit }); }
          } else {
            const row = { id: v.id ?? nextId(this.table), created_at: new Date().toISOString(), ...DEFAULTS[this.table], ...v };
            all.push(row);
            data.push({ ...row });
          }
        }
      } else if (this.op === 'update') {
        for (const r of all) if (this.match(r)) { Object.assign(r, this.patch); data.push({ ...r }); }
      } else if (this.op === 'delete') {
        const keep = [];
        for (const r of all) (this.match(r) ? data : keep).push(r.id !== undefined ? { ...r } : r);
        tables.set(this.table, keep);
      }
      log.push({ table: this.table, op: this.op, patch: this.patch, values: this.values, rows: data.length });
      if (this.single_ === 'maybe') return { data: data[0] ?? null, error: null };
      if (this.single_ === 'one') return data.length ? { data: data[0], error: null } : { data: null, error: { code: 'PGRST116' } };
      return { data: this.op === 'select' || this.returning ? data : null, error: null };
    }
    then(res, rej) { return Promise.resolve().then(() => this.run()).then(res, rej); }
  }
  const pushRow = (table, row) => {
    const full = { id: nextId(table), created_at: new Date().toISOString(), ...DEFAULTS[table], ...row };
    rows(table).push(full);
    return { ...full };
  };
  /** Mirrors the transactional SQL RPCs so behavioral tests use the same contract. */
  const inboxRpc = {
    saeed_ai_inbox_confirm: (args) => {
      const id = Number(args.p_id), uid = Number(args.p_user_id), chat = Number(args.p_chat_id);
      const nowMs = Date.parse(String(args.p_now || new Date().toISOString()));
      const draft = rows('saeed_ai_inbox_pending').find((r) => r.id === id && r.telegram_user_id === uid);
      if (!draft || draft.telegram_chat_id !== chat) return { data: { status: 'missing' }, error: null };
      const items = Array.isArray(args.p_items) ? args.p_items : [];
      if (Date.parse(String(draft.expires_at)) <= nowMs) return { data: { status: 'expired', items: draft.items }, error: null };
      if (draft.status === 'done') return { data: { status: 'done', items: draft.items, skipped: [] }, error: null };
      if (draft.status === 'undone' || draft.status === 'canceled') return { data: { status: draft.status, items: draft.items }, error: null };
      const updatedMs = Date.parse(String(draft.updated_at || ''));
      if (draft.status === 'processing' && Number.isFinite(updatedMs) && updatedMs > nowMs - 120000) {
        return { data: { status: 'processing', items: draft.items }, error: null };
      }
      if (!['pending', 'processing'].includes(draft.status)) return { data: { status: draft.status, items: draft.items }, error: null };
      const out = [], skipped = [];
      items.forEach((raw, idx) => {
        const item = { ...raw };
        if (item.saved || !item.selected || item.ambiguous) { out.push(item); return; }
        const text = String(item.text || '').replace(/\s+/g, ' ').trim();
        let saved = null;
        if (item.kind === 'note') {
          const body = text.slice(0, 2000);
          if (!body) { skipped.push(item.text); out.push(item); return; }
          const itemRef = `inbox:${id}:${idx}`;
          const messageRef = draft.source_message_id != null ? `tg:${chat}:${draft.source_message_id}` : null;
          const existing = rows('saeed_ai_notes').find((r) => r.telegram_user_id === uid && r.source_ref === itemRef);
          if (existing) saved = { table: 'saeed_ai_notes', id: existing.id, created: false };
          else {
            const row = pushRow('saeed_ai_notes', {
              telegram_user_id: uid, body, source_kind: draft.source_kind,
              source_ref: itemRef, message_ref: messageRef, updated_at: new Date().toISOString(),
            });
            saved = { table: 'saeed_ai_notes', id: row.id, created: true };
          }
        } else if (item.kind === 'task') {
          const task = text.slice(0, 200);
          if (!task) { skipped.push(item.text); out.push(item); return; }
          const row = pushRow('saeed_ai_tasks', { telegram_user_id: uid, task, done: false, priority: 2 });
          saved = { table: 'saeed_ai_tasks', id: row.id, created: true };
        } else if (item.kind === 'reminder') {
          const at = item.remind_at ? Date.parse(item.remind_at) : NaN;
          if (!Number.isFinite(at) || at <= nowMs) { skipped.push(`${item.text} (زمانش گذشته یا نامعتبره)`); out.push(item); return; }
          const row = pushRow('saeed_ai_reminders', {
            telegram_user_id: uid, telegram_chat_id: chat, note: text.slice(0, 300),
            remind_at: new Date(at).toISOString(), repeat_rule: 'none', sent: false, canceled: false, status: 'pending',
          });
          saved = { table: 'saeed_ai_reminders', id: row.id, created: true };
        } else if (item.kind === 'expense') {
          const rawAmount = String(item.amount_toman || '');
          const amount = /^\d{1,15}$/.test(rawAmount) ? BigInt(rawAmount) : 0n;
          if (amount <= 0n || amount >= 1000000000000n) { skipped.push(item.text); out.push(item); return; }
          const row = pushRow('saeed_ai_expenses', {
            telegram_user_id: uid, telegram_chat_id: chat, description: text.slice(0, 200), amount_toman: amount.toString(),
          });
          saved = { table: 'saeed_ai_expenses', id: row.id, created: true };
        }
        if (saved) { item.saved = saved; out.push(item); } else out.push(item);
      });
      Object.assign(draft, { items: out, status: 'done', editing_index: null, updated_at: new Date(nowMs).toISOString() });
      return { data: { status: 'done', items: out, skipped }, error: null };
    },
    saeed_ai_inbox_undo: (args) => {
      const id = Number(args.p_id), uid = Number(args.p_user_id);
      const draft = rows('saeed_ai_inbox_pending').find((r) => r.id === id && r.telegram_user_id === uid);
      if (!draft) return { data: { status: 'missing' }, error: null };
      if (draft.status === 'undone') return { data: { status: 'undone', items: draft.items, deleted: 0 }, error: null };
      if (draft.status !== 'done') return { data: { status: draft.status, items: draft.items }, error: null };
      const allowed = new Set(['saeed_ai_notes', 'saeed_ai_tasks', 'saeed_ai_reminders', 'saeed_ai_expenses']);
      let deleted = 0;
      for (const item of Array.isArray(draft.items) ? draft.items : []) {
        const table = item?.saved?.table, key = Number(item?.saved?.id);
        if (!allowed.has(table) || !Number.isSafeInteger(key)) continue;
        if (item?.saved?.created === false) continue;
        const list = rows(table);
        const keep = list.filter((r) => !(r.id === key && r.telegram_user_id === uid));
        if (keep.length !== list.length) deleted++;
        tables.set(table, keep);
      }
      Object.assign(draft, { status: 'undone', updated_at: new Date().toISOString() });
      return { data: { status: 'undone', items: draft.items, deleted }, error: null };
    },
  };
  const memorySlot = (fact) => {
    const text = String(fact || '').trim();
    const name = /^اسم\s+(\S+)\s/u.exec(text);
    if (name) return 'اسم ' + name[1];
    if (/^شغلش\s/u.test(text)) return 'شغل';
    if (/^سنش\s/u.test(text)) return 'سن';
    if (/^اهل\s/u.test(text)) return 'اهل';
    return null;
  };
  /** Mirrors the transactional memory and persistent inline-claim RPCs. */
  const atomicRpc = {
    saeed_ai_memory_correct: (args) => {
      const uid = Number(args.p_user_id);
      const limit = Number(args.p_limit ?? 30);
      const incoming = [];
      for (const raw of Array.isArray(args.p_facts) ? args.p_facts : []) {
        if (typeof raw !== 'string') continue;
        const fact = raw.trim();
        if (fact.length < 3 || fact.length > 300 || incoming.includes(fact)) continue;
        incoming.push(fact);
      }
      if (!incoming.length) return { data: [], error: null };
      const list = rows('saeed_ai_memories');
      const existing = list.filter((r) => r.telegram_user_id === uid);
      const incomingSlots = new Set(incoming.map(memorySlot).filter(Boolean));
      const stale = existing.filter((r) => {
        const slot = memorySlot(r.fact);
        return slot !== null && incomingSlots.has(slot) && !incoming.includes(r.fact);
      });
      const existingFacts = existing.map((r) => r.fact);
      const room = Math.max(0, limit - (existing.length - stale.length));
      const fresh = incoming.filter((f) => !existingFacts.includes(f)).slice(0, room);
      if (stale.length) {
        const staleIds = new Set(stale.map((r) => r.id ?? r.fact));
        tables.set('saeed_ai_memories', list.filter((r) => !staleIds.has(r.id ?? r.fact)));
      }
      for (const fact of fresh) {
        pushRow('saeed_ai_memories', {
          telegram_user_id: uid, fact, source_kind: 'auto', source_ref: 'chat',
          updated_at: new Date().toISOString(),
        });
      }
      return { data: fresh, error: null };
    },
    saeed_ai_inline_claim: (args) => {
      const updateId = Number(args.p_update_id), uid = Number(args.p_user_id);
      if (rows('saeed_ai_metrics').some((r) => Number(r.telegram_update_id) === updateId)) {
        return { data: false, error: null };
      }
      pushRow('saeed_ai_metrics', {
        telegram_update_id: updateId, telegram_user_id: uid,
        provider: args.p_provider, model: args.p_model, status: 'running',
        input_tokens: null, output_tokens: null, error_code: null,
        updated_at: new Date().toISOString(),
      });
      return { data: true, error: null };
    },
    saeed_ai_inline_finish: (args) => {
      const updateId = Number(args.p_update_id), uid = Number(args.p_user_id);
      const row = rows('saeed_ai_metrics')
        .find((r) => Number(r.telegram_update_id) === updateId && Number(r.telegram_user_id) === uid);
      if (!row) return { data: false, error: null };
      Object.assign(row, {
        provider: args.p_provider, model: args.p_model, status: args.p_status,
        input_tokens: args.p_input_tokens ?? null, output_tokens: args.p_output_tokens ?? null,
        error_code: args.p_error_code ?? null, updated_at: new Date().toISOString(),
      });
      return { data: true, error: null };
    },
  };
  return {
    from: (t) => new Query(t),
    rpc: async (name, args) => (rpc[name] ? rpc[name](args, { rows }) : atomicRpc[name] ? atomicRpc[name](args) : inboxRpc[name] ? inboxRpc[name](args) : { data: null, error: { code: 'NO_RPC' } }),
    rows,
    log,
  };
}

/** Telegram/LifeContext recorder. */
export function fakeCtx(db, extra = {}) {
  const telegram = [], sent = [];
  return {
    telegram,
    sent,
    c: {
      db,
      tg: async (method, payload) => { telegram.push({ method, payload }); return { message_id: telegram.length }; },
      send: async (chat, text) => { sent.push({ chat, text }); },
      ...extra,
    },
  };
}
