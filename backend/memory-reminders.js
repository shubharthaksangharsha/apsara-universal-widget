/**
 * Persistent Memory & Scheduled Reminders (inspired by ~/apsara-dark)
 * Stored in ~/.config/apsara-widget/memories.json and reminders.json
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CONFIG_DIR = path.join(os.homedir(), '.config', 'apsara-widget');
const MEMORIES_PATH = path.join(CONFIG_DIR, 'memories.json');
const REMINDERS_PATH = path.join(CONFIG_DIR, 'reminders.json');

const MEMORY_TYPES = ['user', 'feedback', 'preference', 'context', 'reference'];

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // ignore
  }
  return fallback;
}

function writeJsonSafe(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // ignore
  }
}

class MemoryManager {
  constructor() {
    this.items = readJsonSafe(MEMORIES_PATH, []);
    if (!Array.isArray(this.items)) this.items = [];
  }

  save({ name, content, type = 'context', pinned = false }) {
    const cleanName = String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    const cleanContent = String(content || '').trim().slice(0, 600);
    if (!cleanName || !cleanContent) {
      return { ok: false, error: 'Memory name and content are required.' };
    }
    const cleanType = MEMORY_TYPES.includes(type) ? type : 'context';
    const existing = this.items.find((m) => m.name === cleanName);
    const now = Date.now();
    if (existing) {
      existing.content = cleanContent;
      existing.type = cleanType;
      if (pinned !== undefined) existing.pinned = Boolean(pinned);
      existing.updatedAt = now;
    } else {
      this.items.push({
        name: cleanName,
        content: cleanContent,
        type: cleanType,
        pinned: Boolean(pinned),
        createdAt: now,
        updatedAt: now,
      });
      if (this.items.length > 150) {
        const unpinnedIdx = this.items.findIndex((m) => !m.pinned);
        if (unpinnedIdx >= 0) this.items.splice(unpinnedIdx, 1);
      }
    }
    writeJsonSafe(MEMORIES_PATH, this.items);
    return { ok: true, saved: cleanName, type: cleanType, total: this.items.length };
  }

  recall({ query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) {
      return { ok: true, memories: this.items.slice(0, 40) };
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored = this.items
      .map((m) => {
        const hay = `${m.name} ${m.type} ${m.content}`.toLowerCase();
        let score = 0;
        for (const t of tokens) {
          if (hay.includes(t)) score += m.name.includes(t) ? 3 : 1;
        }
        return { m, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 15)
      .map((x) => x.m);
    return { ok: true, memories: scored };
  }

  forget({ name }) {
    const clean = String(name || '').trim().toLowerCase();
    const before = this.items.length;
    this.items = this.items.filter((m) => m.name !== clean);
    writeJsonSafe(MEMORIES_PATH, this.items);
    return { ok: true, removed: before - this.items.length, remaining: this.items.length };
  }

  pin({ name, pinned = true }) {
    const clean = String(name || '').trim().toLowerCase();
    const item = this.items.find((m) => m.name === clean);
    if (!item) return { ok: false, error: `Memory "${clean}" not found.` };
    item.pinned = Boolean(pinned);
    writeJsonSafe(MEMORIES_PATH, this.items);
    return { ok: true, name: clean, pinned: item.pinned };
  }

  list() {
    return { ok: true, count: this.items.length, memories: this.items };
  }

  formatPromptContext() {
    if (!this.items.length) return '';
    const sorted = [...this.items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    const lines = sorted.slice(0, 20).map((m) => `- [${m.type}] ${m.name}: ${m.content}`);
    return `\n\n[Persistent Memory]\n${lines.join('\n')}`;
  }
}

class ReminderManager {
  constructor() {
    this.items = readJsonSafe(REMINDERS_PATH, []);
    if (!Array.isArray(this.items)) this.items = [];
    this._timer = null;
  }

  _persist() {
    writeJsonSafe(REMINDERS_PATH, this.items);
  }

  create(args = {}) {
    const name = String(args.name || '').trim().slice(0, 140);
    const instructions = String(args.instructions || name).trim().slice(0, 600);
    if (!name) return { ok: false, error: 'Reminder name is required.' };
    const recurrence = ['ONCE', 'DAILY', 'WEEKLY', 'MONTHLY'].includes(args.recurrence)
      ? args.recurrence
      : 'ONCE';

    let triggerEpochMs = Number(args.trigger_epoch_ms) || 0;
    if (!triggerEpochMs && Number(args.trigger_in_minutes) > 0) {
      triggerEpochMs = Date.now() + Number(args.trigger_in_minutes) * 60_000;
    } else if (!triggerEpochMs && args.trigger_at_iso) {
      const parsed = Date.parse(String(args.trigger_at_iso));
      if (Number.isFinite(parsed)) triggerEpochMs = parsed;
    } else if (!triggerEpochMs && recurrence !== 'ONCE') {
      const now = new Date();
      const target = new Date(now);
      target.setHours(Number.isFinite(args.hour) ? Number(args.hour) : 9, Number.isFinite(args.minute) ? Number(args.minute) : 0, 0, 0);
      if (target.getTime() <= Date.now()) target.setDate(target.getDate() + 1);
      triggerEpochMs = target.getTime();
    }
    if (!triggerEpochMs) {
      triggerEpochMs = Date.now() + 10 * 60_000;
    }

    const item = {
      id: `rem_${Date.now().toString(36)}`,
      name,
      instructions,
      recurrence,
      triggerEpochMs,
      enabled: true,
      createdAt: Date.now(),
      lastFiredAt: null,
    };
    this.items.push(item);
    this._persist();
    return {
      ok: true,
      reminder: {
        ...item,
        triggerLocal: new Date(item.triggerEpochMs).toLocaleString(),
      },
    };
  }

  list({ include_disabled = false } = {}) {
    const filtered = include_disabled ? this.items : this.items.filter((r) => r.enabled);
    return {
      ok: true,
      reminders: filtered.map((r) => ({
        ...r,
        triggerLocal: new Date(r.triggerEpochMs).toLocaleString(),
      })),
    };
  }

  remove({ id, name } = {}) {
    const before = this.items.length;
    const qName = String(name || '').trim().toLowerCase();
    this.items = this.items.filter((r) => {
      if (id && r.id === id) return false;
      if (qName && r.name.toLowerCase().includes(qName)) return false;
      return true;
    });
    this._persist();
    return { ok: true, removed: before - this.items.length };
  }

  startLoop(onFire) {
    if (this._timer) return;
    this._timer = setInterval(() => {
      const now = Date.now();
      let dirty = false;
      for (const r of this.items) {
        if (!r.enabled || r.triggerEpochMs > now) continue;
        r.lastFiredAt = now;
        if (r.recurrence === 'ONCE') {
          r.enabled = false;
        } else if (r.recurrence === 'DAILY') {
          r.triggerEpochMs += 24 * 60 * 60_000;
        } else if (r.recurrence === 'WEEKLY') {
          r.triggerEpochMs += 7 * 24 * 60 * 60_000;
        } else if (r.recurrence === 'MONTHLY') {
          const d = new Date(r.triggerEpochMs);
          d.setMonth(d.getMonth() + 1);
          r.triggerEpochMs = d.getTime();
        }
        dirty = true;
        try {
          execFile('notify-send', ['-a', 'Apsara Reminder', r.name, r.instructions], () => {});
        } catch {
          // ignore if notify-send unavailable
        }
        if (typeof onFire === 'function') onFire(r);
      }
      if (dirty) this._persist();
    }, 15_000);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }
}

const memoryManager = new MemoryManager();
const reminderManager = new ReminderManager();

module.exports = {
  memoryManager,
  reminderManager,
};
