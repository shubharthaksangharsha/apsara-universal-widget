/**
 * Multi-API Key Pool & Per-Key / Per-Model Token & Rate-Limit Tracker
 * Persisted to ~/.config/apsara-widget/api-keys.json
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { resolveGeminiApiKey } = require('./models');

const POOL_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'api-keys.json');
const DEFAULT_DAILY_TOKEN_BUDGET = 1_000_000;

const MODEL_RATE_LIMITS = {
  'gemini-live-1': { label: 'Live 1', kind: 'Live', rpd: 20, tpm: 1_000_000 },
  'gemini-live-duplex-1': { label: 'Duplex 1', kind: 'Live', rpd: 20, tpm: 1_000_000 },
  'gemini-4-live': { label: '4 Live', kind: 'Live', rpd: 50, tpm: 1_000_000 },
  'gemini-3.8-live-extended-thinking': { label: '3.8 Think', kind: 'Live', rpd: 50, tpm: 1_000_000 },
  'gemini-3.8-live': { label: '3.8 Live', kind: 'Live', rpd: 50, tpm: 1_000_000 },
  'gemini-3.1-flash-live-preview': { label: '3.1 Live', kind: 'Live', rpd: 100, tpm: 1_000_000 },
  'gemini-3.5-flash-lite': { label: '3.5 Lite', kind: 'Agent', rpd: 1000, tpm: 1_000_000 },
  'gemini-4-helium': { label: '4 Helium', kind: 'Agent', rpd: 500, tpm: 1_000_000 },
  'gemini-4-hydrogen': { label: '4 Hydrogen', kind: 'Agent', rpd: 250, tpm: 1_000_000 },
  'gemini-4-neon': { label: '4 Neon', kind: 'Agent', rpd: 100, tpm: 1_000_000 },
  'gemini-4-carbon': { label: '4 Carbon', kind: 'Agent', rpd: 50, tpm: 1_000_000 },
  'gemini-3.8-flash': { label: '3.8 Flash', kind: 'Agent', rpd: 250, tpm: 1_000_000 },
  'gemini-4-argon': { label: '4 Argon', kind: 'Agent', rpd: 250, tpm: 1_000_000 },
};

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function nextUtcMidnightMs() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
}

function formatCountdown(targetMs) {
  const diff = Math.max(0, Number(targetMs || 0) - Date.now());
  if (diff <= 0) return 'now';
  const totalSec = Math.floor(diff / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function parseRetryMs(errMsg = '') {
  const s = String(errMsg || '');
  const m = s.match(/retry in\s+(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
  if (m && (m[1] || m[2] || m[3] || m[4])) {
    const ms =
      (Number(m[1] || 0) * 86400 +
        Number(m[2] || 0) * 3600 +
        Number(m[3] || 0) * 60 +
        Number(m[4] || 0)) *
      1000;
    if (ms > 0) return Math.round(ms);
  }
  return /per day/i.test(s) ? Math.max(60_000, nextUtcMidnightMs() - Date.now()) : 60_000;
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
    this.autoSwitch = true;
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
          if (typeof raw.autoSwitch === 'boolean') this.autoSwitch = raw.autoSwitch;
          if (Number(raw.dailyTokenBudget) > 0) {
            this.dailyTokenBudget = Number(raw.dailyTokenBudget);
          }
        }
      }
    } catch {
      // ignore malformed pool file
    }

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
            autoSwitch: this.autoSwitch,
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
      label: label || `Apsara Key ${this.keys.length + 1}`,
      key: cleanKey,
    });
    this.keys.push(entry);
    if (!this.activeKeyId) this.activeKeyId = entry.id;
    this.saveNow();
    return this.getPublicSummary();
  }

  setAutoSwitch(enabled) {
    this.autoSwitch = Boolean(enabled);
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
      const prev = target.usage.byModel[m] || {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        exhaustedUntil: 0,
      };
      prev.requests += reqInc;
      prev.inputTokens += inTok;
      prev.outputTokens += outTok;
      prev.totalTokens += totTok;
      target.usage.byModel[m] = prev;
    }
    this.saveSoon();
  }

  markExhausted(apiKey, reason = '', model = null, cooldownMs = null) {
    const target =
      (apiKey && this.keys.find((k) => k.key === apiKey)) ||
      this.getActiveEntry();
    if (!target) return null;
    this._rolloverIfNeeded(target);
    const retryMs = cooldownMs || parseRetryMs(reason);
    const until = Date.now() + retryMs;

    if (model) {
      const m = String(model);
      const prev = target.usage.byModel[m] || {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        exhaustedUntil: 0,
      };
      prev.exhaustedUntil = until;
      target.usage.byModel[m] = prev;
    }

    // Only mark the whole key exhausted if cooldown > 2m or no model specified
    if (!model || retryMs >= 120_000) {
      target.exhaustedUntil = until;
    }
    target.lastError = String(reason || 'Rate limit / quota exhausted').slice(0, 140);

    const next = this.autoSwitch ? this.keys.find((k) => k.id !== target.id && k.exhaustedUntil <= Date.now()) : null;
    if (next) this.activeKeyId = next.id;
    this.saveNow();
    return next ? next.key : null;
  }

  getPublicSummary() {
    const now = Date.now();
    const midnightMs = nextUtcMidnightMs();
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
      const resetText = formatCountdown(exhausted ? k.exhaustedUntil : midnightMs);
      totalTokensAll += k.usage.totalTokens;
      totalRequestsAll += k.usage.requestsToday;

      const models = [];
      const modelIds = new Set([...Object.keys(MODEL_RATE_LIMITS), ...Object.keys(k.usage.byModel || {})]);
      for (const m of modelIds) {
        const meta = MODEL_RATE_LIMITS[m] || {
          label: m.replace('gemini-', ''),
          kind: m.includes('live') ? 'Live' : 'Agent',
          rpd: 100,
          tpm: 1_000_000,
        };
        const st = k.usage.byModel[m] || { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, exhaustedUntil: 0 };
        const mExhausted = (st.exhaustedUntil || 0) > now;
        const mPct = mExhausted
          ? 100
          : Math.min(100, Math.round(((st.requests || 0) / Math.max(1, meta.rpd)) * 100));
        const mTier = mExhausted || mPct >= 90 ? 'red' : mPct >= 65 ? 'yellow' : 'green';
        const remReq = mExhausted ? 0 : Math.max(0, meta.rpd - (st.requests || 0));

        if ((st.requests || 0) > 0 || (st.totalTokens || 0) > 0 || mExhausted) {
          models.push({
            id: m,
            label: meta.label,
            kind: meta.kind,
            requests: st.requests || 0,
            rpdLimit: meta.rpd,
            remainingReq: remReq,
            inputTokens: st.inputTokens || 0,
            outputTokens: st.outputTokens || 0,
            totalTokens: st.totalTokens || 0,
            pct: mPct,
            tier: mTier,
            exhausted: mExhausted,
            resetText: formatCountdown(mExhausted ? st.exhaustedUntil : midnightMs),
          });
        }

        if ((st.requests || 0) > 0 || (st.totalTokens || 0) > 0) {
          const agg = byModelAll[m] || { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
          agg.requests += st.requests || 0;
          agg.inputTokens += st.inputTokens || 0;
          agg.outputTokens += st.outputTokens || 0;
          agg.totalTokens += st.totalTokens || 0;
          byModelAll[m] = agg;
        }
      }

      return {
        id: k.id,
        label: k.label,
        masked: maskKey(k.key),
        active: k.id === this.activeKeyId,
        exhausted,
        exhaustedUntil: k.exhaustedUntil,
        resetText,
        lastError: k.lastError,
        pct,
        tier,
        usage: k.usage,
        models,
      };
    });

    return {
      activeKeyId: this.activeKeyId,
      autoSwitch: this.autoSwitch,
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
  MODEL_RATE_LIMITS,
};
