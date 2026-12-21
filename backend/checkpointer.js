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

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        model TEXT NOT NULL DEFAULT '',
        api_key_id TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        ended_at INTEGER DEFAULT NULL,
        summary TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        thought TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conv_msgs ON conversation_messages(conversation_id, id ASC);

      CREATE TABLE IF NOT EXISTS automation_runs (
        task_id TEXT PRIMARY KEY,
        conversation_id TEXT DEFAULT NULL,
        prompt TEXT NOT NULL DEFAULT '',
        output TEXT NOT NULL DEFAULT '',
        brief TEXT NOT NULL DEFAULT '',
        cu_model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS automation_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        event_type TEXT NOT NULL,
        node TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT '',
        intent TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auto_events ON automation_events(task_id, id ASC);

      CREATE TABLE IF NOT EXISTS automation_images (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        event_id INTEGER DEFAULT NULL,
        kind TEXT NOT NULL DEFAULT 'preview',
        mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
        file_path TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_auto_images ON automation_images(task_id, id ASC);

      CREATE TABLE IF NOT EXISTS audio_clips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        speaker TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'audio/pcm',
        file_path TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        transcript TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audio_clips ON audio_clips(conversation_id, id ASC);
    `);

    this.artifactsDir = dbPath === ':memory:'
      ? null
      : path.join(path.dirname(dbPath), 'artifacts');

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
      upsertConversation: this.db.prepare(`
        INSERT INTO conversations (id, model, api_key_id, started_at, ended_at, summary)
        VALUES (@id, @model, @api_key_id, @started_at, @ended_at, @summary)
        ON CONFLICT(id) DO UPDATE SET
          model = CASE WHEN excluded.model != '' THEN excluded.model ELSE conversations.model END,
          ended_at = COALESCE(excluded.ended_at, conversations.ended_at),
          summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE conversations.summary END
      `),
      insertMessage: this.db.prepare(`
        INSERT INTO conversation_messages (conversation_id, role, text, thought, created_at)
        VALUES (?, ?, ?, ?, ?)
      `),
      upsertAutomationRun: this.db.prepare(`
        INSERT INTO automation_runs (task_id, conversation_id, prompt, output, brief, cu_model, status, created_at, updated_at)
        VALUES (@task_id, @conversation_id, @prompt, @output, @brief, @cu_model, @status, @created_at, @updated_at)
        ON CONFLICT(task_id) DO UPDATE SET
          output = CASE WHEN excluded.output != '' THEN excluded.output ELSE automation_runs.output END,
          brief = CASE WHEN excluded.brief != '' THEN excluded.brief ELSE automation_runs.brief END,
          cu_model = CASE WHEN excluded.cu_model != '' THEN excluded.cu_model ELSE automation_runs.cu_model END,
          status = excluded.status,
          updated_at = excluded.updated_at
      `),
      insertAutomationEvent: this.db.prepare(`
        INSERT INTO automation_events (task_id, seq, event_type, node, action, intent, status, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertAutomationImage: this.db.prepare(`
        INSERT INTO automation_images (task_id, event_id, kind, mime_type, file_path, bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      insertAudioClip: this.db.prepare(`
        INSERT INTO audio_clips (conversation_id, speaker, mime_type, file_path, duration_ms, bytes, transcript, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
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

  startConversation({ id, model = '', apiKeyId = '' }) {
    if (this._closed) return;
    try {
      this._stmts.upsertConversation.run({
        id: String(id),
        model: String(model || ''),
        api_key_id: String(apiKeyId || ''),
        started_at: Date.now(),
        ended_at: null,
        summary: '',
      });
    } catch {}
  }

  endConversation(id, summary = '') {
    if (this._closed) return;
    try {
      this._stmts.upsertConversation.run({
        id: String(id),
        model: '',
        api_key_id: '',
        started_at: Date.now(),
        ended_at: Date.now(),
        summary: String(summary || ''),
      });
    } catch {}
  }

  appendMessage({ conversationId, role, text, thought = '' }) {
    if (this._closed || !conversationId) return;
    try {
      this._stmts.insertMessage.run(
        String(conversationId),
        String(role || 'assistant'),
        String(text || '').slice(0, 4000),
        String(thought || '').slice(0, 2000),
        Date.now()
      );
    } catch {}
  }

  upsertAutomationRun({ taskId, conversationId = null, prompt = '', output = '', brief = '', cuModel = '', status = 'running' }) {
    if (!taskId) return;
    const now = Date.now();
    this._stmts.upsertAutomationRun.run({
      task_id: String(taskId),
      conversation_id: conversationId ? String(conversationId) : null,
      prompt: String(prompt || ''),
      output: String(output || ''),
      brief: String(brief || ''),
      cu_model: String(cuModel || ''),
      status: String(status || 'running'),
      created_at: now,
      updated_at: now,
    });
  }

  appendAutomationEvent({ taskId, seq = 0, eventType, node = '', action = '', intent = '', status = '', payload = {} }) {
    if (!taskId) return null;
    const res = this._stmts.insertAutomationEvent.run(
      String(taskId),
      Number(seq) || 0,
      String(eventType || 'event'),
      String(node || ''),
      String(action || ''),
      String(intent || ''),
      String(status || ''),
      JSON.stringify(payload || {}),
      Date.now()
    );
    return Number(res.lastInsertRowid || 0);
  }

  saveAutomationImage({ taskId, eventId = null, kind = 'preview', mimeType = 'image/jpeg', base64Data }) {
    if (!taskId || !base64Data) return null;
    const buf = Buffer.from(String(base64Data), 'base64');
    const ext = mimeType.includes('png') ? 'png' : 'jpg';
    let filePath = `memory://${taskId}/${Date.now()}.${ext}`;
    if (this.artifactsDir) {
      const dir = path.join(this.artifactsDir, 'images', String(taskId));
      fs.mkdirSync(dir, { recursive: true });
      filePath = path.join(dir, `${Date.now()}_${kind}.${ext}`);
      fs.writeFileSync(filePath, buf);
    }
    const res = this._stmts.insertAutomationImage.run(
      String(taskId),
      eventId ? Number(eventId) : null,
      String(kind),
      String(mimeType),
      filePath,
      buf.length,
      Date.now()
    );
    return { id: Number(res.lastInsertRowid || 0), filePath, bytes: buf.length };
  }

  saveAudioClip({ conversationId, speaker = 'user', mimeType = 'audio/pcm', buffer, durationMs = 0, transcript = '' }) {
    if (!conversationId || !buffer || !buffer.length) return null;
    let filePath = `memory://${conversationId}/${speaker}_${Date.now()}.pcm`;
    if (this.artifactsDir) {
      const dir = path.join(this.artifactsDir, 'audio', String(conversationId));
      fs.mkdirSync(dir, { recursive: true });
      filePath = path.join(dir, `${Date.now()}_${speaker}.pcm`);
      fs.writeFileSync(filePath, buffer);
    }
    const res = this._stmts.insertAudioClip.run(
      String(conversationId),
      String(speaker),
      String(mimeType),
      filePath,
      Number(durationMs) || 0,
      buffer.length,
      String(transcript || '').slice(0, 1000),
      Date.now()
    );
    return { id: Number(res.lastInsertRowid || 0), filePath, bytes: buffer.length };
  }

  getRelationalOverview(limit = 20) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    return {
      conversations: this.db.prepare(`SELECT * FROM conversations ORDER BY started_at DESC LIMIT ?`).all(n),
      automationRuns: this.db.prepare(`SELECT * FROM automation_runs ORDER BY updated_at DESC LIMIT ?`).all(n),
      counts: {
        conversations: this.db.prepare(`SELECT COUNT(*) AS c FROM conversations`).get().c,
        messages: this.db.prepare(`SELECT COUNT(*) AS c FROM conversation_messages`).get().c,
        automationRuns: this.db.prepare(`SELECT COUNT(*) AS c FROM automation_runs`).get().c,
        automationEvents: this.db.prepare(`SELECT COUNT(*) AS c FROM automation_events`).get().c,
        automationImages: this.db.prepare(`SELECT COUNT(*) AS c FROM automation_images`).get().c,
        audioClips: this.db.prepare(`SELECT COUNT(*) AS c FROM audio_clips`).get().c,
      },
    };
  }

  getConversationDetail(conversationId) {
    const id = String(conversationId || '');
    return {
      conversation: this.db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(id) || null,
      messages: this.db.prepare(`SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY id ASC`).all(id),
      audioClips: this.db.prepare(`SELECT * FROM audio_clips WHERE conversation_id = ? ORDER BY id ASC`).all(id),
      automationRuns: this.db.prepare(`SELECT * FROM automation_runs WHERE conversation_id = ? ORDER BY created_at ASC`).all(id),
    };
  }

  getAutomationDetail(taskId) {
    const id = String(taskId || '');
    return {
      run: this.db.prepare(`SELECT * FROM automation_runs WHERE task_id = ?`).get(id) || null,
      events: this.db.prepare(`SELECT * FROM automation_events WHERE task_id = ? ORDER BY id ASC`).all(id),
      images: this.db.prepare(`SELECT * FROM automation_images WHERE task_id = ? ORDER BY id ASC`).all(id),
    };
  }

  close() {
    this._closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore close error
    }
  }
}

module.exports = { GraphCheckpointer, DEFAULT_DB_PATH };
