/**
 * Multi-API Key Pool & Per-Key / Per-Model Token Usage Tracker
 * Persisted to ~/.config/apsara-widget/api-keys.json
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { resolveGeminiApiKey } = require('./models');

const POOL_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'api-keys.json');
const DEFAULT_DAILY_TOKEN_BUDGET = 1_000_000;

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function maskKey(key) {
  const s = String(key || '').trim();
  if (s.length <= 10) return '****';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function emptyUsage() {
  return {
    date: todayStr(),
    requestsToday: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    byModel: {},
  };
}

class ApiKeyPool {
  constructor() {
    this.keys = [];
    this.activeKeyId = null;
    this.dailyTokenBudget = DEFAULT_DAILY_TOKEN_BUDGET;
    this._saveTimer = null;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(POOL_PATH)) {
        const raw = JSON.parse(fs.readFileSync(POOL_PATH, 'utf8'));
        if (raw && Array.isArray(raw.keys)) {
          this.keys = raw.keys.map((k) => this._normalizeEntry(k)).filter((k) => k.key);
          this.activeKeyId = raw.activeKeyId || null;
          if (Number(raw.dailyTokenBudget) > 0) {
            this.dailyTokenBudget = Number(raw.dailyTokenBudget);
          }
        }
      }
    } catch {
      // ignore malformed pool file
    }

    // Seed from default env/file key if pool is empty
    const envKey = resolveGeminiApiKey();
    if (envKey && !this.keys.some((k) => k.key === envKey)) {
      const entry = this._normalizeEntry({
        id: 'key_default',
        label: 'Primary Key',
        key: envKey,
      });
      this.keys.unshift(entry);
      if (!this.activeKeyId) this.activeKeyId = entry.id;
      this.saveNow();
    }
    if (!this.activeKeyId && this.keys.length > 0) {
      this.activeKeyId = this.keys[0].id;
    }
  }

  _normalizeEntry(raw = {}) {
    const key = String(raw.key || '').trim();
    const u = raw.usage && typeof raw.usage === 'object' ? raw.usage : emptyUsage();
    const today = todayStr();
    const usage = u.date === today ? { ...emptyUsage(), ...u, byModel: { ...(u.byModel || {}) } } : emptyUsage();
    return {
      id: String(raw.id || `key_${crypto.randomBytes(4).toString('hex')}`),
      label: String(raw.label || 'API Key').slice(0, 40),
      key,
      addedAt: Number(raw.addedAt) || Date.now(),
      exhaustedUntil: Number(raw.exhaustedUntil) || 0,
      lastError: String(raw.lastError || ''),
      usage,
    };
  }

  _rolloverIfNeeded(entry) {
    const today = todayStr();
    if (entry.usage?.date !== today) {
      entry.usage = emptyUsage();
      entry.exhaustedUntil = 0;
      entry.lastError = '';
    }
  }

  saveSoon() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 350);
  }

  saveNow() {
    try {
      fs.mkdirSync(path.dirname(POOL_PATH), { recursive: true });
      fs.writeFileSync(
        POOL_PATH,
        JSON.stringify(
          {
            activeKeyId: this.activeKeyId,
            dailyTokenBudget: this.dailyTokenBudget,
            keys: this.keys,
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {
      // best-effort
    }
  }

  getActiveEntry() {
    const now = Date.now();
    for (const k of this.keys) this._rolloverIfNeeded(k);
    const preferred = this.keys.find((k) => k.id === this.activeKeyId);
    if (preferred && preferred.exhaustedUntil <= now) return preferred;
    const fallback = this.keys.find((k) => k.exhaustedUntil <= now);
    if (fallback) {
      this.activeKeyId = fallback.id;
      return fallback;
    }
    return preferred || this.keys[0] || null;
  }

  getActiveKey() {
    const entry = this.getActiveEntry();
    return entry ? entry.key : resolveGeminiApiKey();
  }

  addKey({ label, key }) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey || cleanKey.length < 12) {
      throw new Error('Invalid API key');
    }
    const existing = this.keys.find((k) => k.key === cleanKey);
    if (existing) {
      if (label) existing.label = String(label).slice(0, 40);
      this.activeKeyId = existing.id;
      this.saveNow();
      return this.getPublicSummary();
    }
    const entry = this._normalizeEntry({
      label: label || `Key ${this.keys.length + 1}`,
      key: cleanKey,
    });
    this.keys.push(entry);
    if (!this.activeKeyId) this.activeKeyId = entry.id;
    this.saveNow();
    return this.getPublicSummary();
  }

  selectKey(id) {
    const match = this.keys.find((k) => k.id === id);
    if (!match) throw new Error(`Unknown key id: ${id}`);
    this.activeKeyId = match.id;
    this.saveNow();
    return this.getPublicSummary();
  }

  removeKey(id) {
    this.keys = this.keys.filter((k) => k.id !== id);
    if (this.activeKeyId === id) {
      this.activeKeyId = this.keys[0]?.id || null;
    }
    this.saveNow();
    return this.getPublicSummary();
  }

  resetUsage(id) {
    for (const k of this.keys) {
      if (!id || k.id === id) {
        k.usage = emptyUsage();
        k.exhaustedUntil = 0;
        k.lastError = '';
      }
    }
    this.saveNow();
    return this.getPublicSummary();
  }

  recordUsage({ apiKey, model, inputTokens = 0, outputTokens = 0, totalTokens = 0, requests = 0 } = {}) {
    const target =
      (apiKey && this.keys.find((k) => k.key === apiKey)) ||
      this.getActiveEntry();
    if (!target) return;
    this._rolloverIfNeeded(target);
    const inTok = Math.max(0, Number(inputTokens) || 0);
    const outTok = Math.max(0, Number(outputTokens) || 0);
    const totTok = Math.max(inTok + outTok, Number(totalTokens) || 0);
    const reqInc = Math.max(0, Number(requests) || 0);

    target.usage.inputTokens += inTok;
    target.usage.outputTokens += outTok;
    target.usage.totalTokens += totTok;
    target.usage.requestsToday += reqInc;

    if (model) {
      const m = String(model);
      const prev = target.usage.byModel[m] || { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      prev.requests += reqInc;
      prev.inputTokens += inTok;
      prev.outputTokens += outTok;
      prev.totalTokens += totTok;
      target.usage.byModel[m] = prev;
    }
    this.saveSoon();
  }

  markExhausted(apiKey, reason = '', cooldownMs = 60 * 60 * 1000) {
    const target =
      (apiKey && this.keys.find((k) => k.key === apiKey)) ||
      this.getActiveEntry();
    if (!target) return null;
    target.exhaustedUntil = Date.now() + cooldownMs;
    target.lastError = String(reason || 'Rate limit / quota exhausted').slice(0, 140);
    // Rotate to next available key if any
    const next = this.keys.find((k) => k.id !== target.id && k.exhaustedUntil <= Date.now());
    if (next) this.activeKeyId = next.id;
    this.saveNow();
    return next ? next.key : null;
  }

  getPublicSummary() {
    const now = Date.now();
    let totalTokensAll = 0;
    let totalRequestsAll = 0;
    const byModelAll = {};

    const keys = this.keys.map((k) => {
      this._rolloverIfNeeded(k);
      const exhausted = k.exhaustedUntil > now;
      const pct = exhausted
        ? 100
        : Math.min(100, Math.round((k.usage.totalTokens / Math.max(1, this.dailyTokenBudget)) * 100));
      const tier = exhausted || pct >= 90 ? 'red' : pct >= 65 ? 'yellow' : 'green';
      totalTokensAll += k.usage.totalTokens;
      totalRequestsAll += k.usage.requestsToday;
      for (const [m, stats] of Object.entries(k.usage.byModel || {})) {
        const agg = byModelAll[m] || { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        agg.requests += stats.requests || 0;
        agg.inputTokens += stats.inputTokens || 0;
        agg.outputTokens += stats.outputTokens || 0;
        agg.totalTokens += stats.totalTokens || 0;
        byModelAll[m] = agg;
      }
      return {
        id: k.id,
        label: k.label,
        masked: maskKey(k.key),
        active: k.id === this.activeKeyId,
        exhausted,
        exhaustedUntil: k.exhaustedUntil,
        lastError: k.lastError,
        pct,
        tier, // 'green' | 'yellow' | 'red'
        usage: k.usage,
      };
    });

    return {
      activeKeyId: this.activeKeyId,
      dailyTokenBudget: this.dailyTokenBudget,
      totalTokensToday: totalTokensAll,
      totalRequestsToday: totalRequestsAll,
      byModel: byModelAll,
      keys,
    };
  }
}

const apiKeyPool = new ApiKeyPool();

module.exports = {
  ApiKeyPool,
  apiKeyPool,
};
