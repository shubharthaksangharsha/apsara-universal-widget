/**
 * Durable SQLite Checkpointer (Node built-in `node:sqlite`) for Apsara's Gemini Graph Engine.
 * Persists thread state, interaction IDs, Jev perception snapshots, safety gates, and Take Control locks.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_DB_PATH = path.join(os.homedir(), '.config', 'apsara-widget', 'graph_state.sqlite');

class GraphCheckpointer {
  constructor({ dbPath = DEFAULT_DB_PATH } = {}) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        goal TEXT NOT NULL DEFAULT '',
        cu_model TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
        status TEXT NOT NULL DEFAULT 'idle',
        current_node TEXT NOT NULL DEFAULT 'idle',
        previous_interaction_id TEXT NOT NULL DEFAULT '',
        active_monitor TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        pending_gate_json TEXT DEFAULT NULL,
        take_control INTEGER NOT NULL DEFAULT 0,
        take_control_reason TEXT NOT NULL DEFAULT '',
        thought TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        error TEXT DEFAULT NULL,
        preview_base64 TEXT DEFAULT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        step_seq INTEGER NOT NULL DEFAULT 0,
        node_name TEXT NOT NULL DEFAULT '',
        perception_json TEXT DEFAULT NULL,
        state_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_thread ON checkpoints(thread_id, id DESC);
    `);

    this._stmts = {
      upsertThread: this.db.prepare(`
        INSERT INTO threads (
          thread_id, goal, cu_model, status, current_node, previous_interaction_id,
          active_monitor, steps_json, pending_gate_json, take_control, take_control_reason,
          thought, summary, error, preview_base64, created_at, updated_at
        ) VALUES (
          @thread_id, @goal, @cu_model, @status, @current_node, @previous_interaction_id,
          @active_monitor, @steps_json, @pending_gate_json, @take_control, @take_control_reason,
          @thought, @summary, @error, @preview_base64, @created_at, @updated_at
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          goal = excluded.goal,
          cu_model = excluded.cu_model,
          status = excluded.status,
          current_node = excluded.current_node,
          previous_interaction_id = excluded.previous_interaction_id,
          active_monitor = excluded.active_monitor,
          steps_json = excluded.steps_json,
          pending_gate_json = excluded.pending_gate_json,
          take_control = excluded.take_control,
          take_control_reason = excluded.take_control_reason,
          thought = excluded.thought,
          summary = excluded.summary,
          error = excluded.error,
          preview_base64 = COALESCE(excluded.preview_base64, threads.preview_base64),
          updated_at = excluded.updated_at
      `),
      insertCheckpoint: this.db.prepare(`
        INSERT INTO checkpoints (thread_id, step_seq, node_name, perception_json, state_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      pruneCheckpoints: this.db.prepare(`
        DELETE FROM checkpoints
        WHERE thread_id = ?
          AND id NOT IN (
            SELECT id FROM checkpoints WHERE thread_id = ? ORDER BY id DESC LIMIT 60
          )
      `),
      getThread: this.db.prepare(`SELECT * FROM threads WHERE thread_id = ?`),
      getLatestThread: this.db.prepare(`SELECT * FROM threads ORDER BY updated_at DESC LIMIT 1`),
      listThreads: this.db.prepare(`
        SELECT thread_id, goal, cu_model, status, current_node, active_monitor,
               take_control, summary, error, created_at, updated_at
        FROM threads
        ORDER BY updated_at DESC
        LIMIT ?
      `),
      listCheckpoints: this.db.prepare(`
        SELECT id, thread_id, step_seq, node_name, state_json, created_at
        FROM checkpoints
        WHERE thread_id = ?
        ORDER BY id DESC
        LIMIT ?
      `),
    };
  }

  _hydrateRow(row, { includePreview = true } = {}) {
    if (!row) return null;
    let steps = [];
    let pendingGate = null;
    try {
      steps = JSON.parse(row.steps_json || '[]');
    } catch {
      steps = [];
    }
    try {
      pendingGate = row.pending_gate_json ? JSON.parse(row.pending_gate_json) : null;
    } catch {
      pendingGate = null;
    }
    return {
      threadId: row.thread_id,
      taskId: row.thread_id,
      goal: row.goal,
      cuModel: row.cu_model,
      status: row.status,
      currentNode: row.current_node,
      previousInteractionId: row.previous_interaction_id,
      monitor: row.active_monitor,
      steps,
      pendingGate,
      takeControl: Boolean(row.take_control),
      takeControlReason: row.take_control_reason || '',
      thought: row.thought || '',
      summary: row.summary || '',
      error: row.error || null,
      hasPreview: Boolean(row.preview_base64),
      ...(includePreview ? { previewBase64: row.preview_base64 || null } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createThread({ threadId, goal, cuModel = 'gemini-4-hydrogen', monitor = '' }) {
    const now = Date.now();
    this._stmts.upsertThread.run({
      thread_id: threadId,
      goal: String(goal || ''),
      cu_model: String(cuModel || 'gemini-4-hydrogen'),
      status: 'running',
      current_node: 'perceive',
      previous_interaction_id: '',
      active_monitor: String(monitor || ''),
      steps_json: '[]',
      pending_gate_json: null,
      take_control: 0,
      take_control_reason: '',
      thought: '',
      summary: '',
      error: null,
      preview_base64: null,
      created_at: now,
      updated_at: now,
    });
    return this.getThread(threadId);
  }

  saveCheckpoint(threadId, snapshot, { stepSeq = 0, nodeName = '', perception = null } = {}) {
    if (!threadId || !snapshot) return null;
    const now = Date.now();
    const existing = this._stmts.getThread.get(threadId);
    this._stmts.upsertThread.run({
      thread_id: threadId,
      goal: String(snapshot.goal || existing?.goal || ''),
      cu_model: String(snapshot.cuModel || existing?.cu_model || 'gemini-4-hydrogen'),
      status: String(snapshot.status || existing?.status || 'running'),
      current_node: String(nodeName || snapshot.currentNode || existing?.current_node || 'perceive'),
      previous_interaction_id: String(snapshot.previousInteractionId ?? existing?.previous_interaction_id ?? ''),
      active_monitor: String(snapshot.monitor ?? existing?.active_monitor ?? ''),
      steps_json: JSON.stringify(Array.isArray(snapshot.steps) ? snapshot.steps.slice(-40) : []),
      pending_gate_json: snapshot.pendingGate ? JSON.stringify(snapshot.pendingGate) : null,
      take_control: snapshot.takeControl ? 1 : 0,
      take_control_reason: String(snapshot.takeControlReason || ''),
      thought: String(snapshot.thought || ''),
      summary: String(snapshot.summary || ''),
      error: snapshot.error ? String(snapshot.error) : null,
      preview_base64: snapshot.previewBase64 || null,
      created_at: existing?.created_at || now,
      updated_at: now,
    });

    const compactState = {
      status: snapshot.status,
      currentNode: nodeName || snapshot.currentNode,
      previousInteractionId: snapshot.previousInteractionId || '',
      cuModel: snapshot.cuModel,
      monitor: snapshot.monitor,
      takeControl: Boolean(snapshot.takeControl),
      stepsCount: Array.isArray(snapshot.steps) ? snapshot.steps.length : 0,
    };
    this._stmts.insertCheckpoint.run(
      threadId,
      stepSeq,
      String(nodeName || snapshot.currentNode || ''),
      perception ? JSON.stringify(perception) : null,
      JSON.stringify(compactState),
      now
    );
    this._stmts.pruneCheckpoints.run(threadId, threadId);
    return this.getThread(threadId);
  }

  getThread(threadId, opts = {}) {
    if (!threadId) return null;
    return this._hydrateRow(this._stmts.getThread.get(threadId), opts);
  }

  getLatestThread(opts = {}) {
    return this._hydrateRow(this._stmts.getLatestThread.get(), opts);
  }

  listThreads(limit = 15) {
    const rows = this._stmts.listThreads.all(Math.max(1, Math.min(50, Number(limit) || 15)));
    return rows.map((r) => ({
      threadId: r.thread_id,
      goal: r.goal,
      cuModel: r.cu_model,
      status: r.status,
      currentNode: r.current_node,
      monitor: r.active_monitor,
      takeControl: Boolean(r.take_control),
      summary: r.summary,
      error: r.error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getCheckpoints(threadId, limit = 20) {
    const rows = this._stmts.listCheckpoints.all(threadId, Math.max(1, Math.min(60, Number(limit) || 20)));
    return rows.map((r) => {
      let state = {};
      try {
        state = JSON.parse(r.state_json || '{}');
      } catch {
        state = {};
      }
      return {
        id: r.id,
        threadId: r.thread_id,
        stepSeq: r.step_seq,
        nodeName: r.node_name,
        state,
        createdAt: r.created_at,
      };
    });
  }

  close() {
    try {
      this.db.close();
    } catch {
      // Ignore close error
    }
  }
}

module.exports = { GraphCheckpointer, DEFAULT_DB_PATH };
