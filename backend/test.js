const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const {
  classifyActionSafety,
  computeMonitorGeometry,
  computeYdotoolAbsCoords,
  denormalizeCoords,
  ComputerUseRunner,
  resolveKeycode,
} = require('./computer-use');
const { GraphCheckpointer } = require('./checkpointer');
const { formatJevPromptContext } = require('./jev-perception');
const { GraphAutomationRunner } = require('./graph-runner');
const { getToolDeclarations } = require('./tools');
const { prepareInteractionTools } = require('./live-session');
const {
  LIVE_MODELS,
  CU_MODELS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_CU_MODEL,
  liveModelCapabilities,
} = require('./models');
const { startServer } = require('./server');

test('Apsara automation tools contain the automation, screen and Omarchy device declarations', () => {
  const decls = getToolDeclarations()[0]?.functionDeclarations || [];
  const names = decls.map((d) => d.name);
  assert.deepEqual(names, [
    'run_computer_task',
    'stop_computer_task',
    'get_automation_status',
    'take_control',
    'hand_back_control',
    'inspect_screen',
    'switch_monitor',
    'bye',
    'control_widget_ui',
    'control_apsara_settings',
    'restart_apsara',
    'get_system_status',
    'run_python',
    'save_memory',
    'recall_memory',
    'forget_memory',
    'create_reminder',
    'list_reminders',
    'delete_reminder',
    'bluetooth_control',
    'monitor_control',
    'game_control',
    'facecam_control',
    'system_power_control',
    'turbo_display_control',
  ]);
  assert.equal(DEFAULT_LIVE_MODEL, 'gemini-live-1');
  assert.equal(DEFAULT_CU_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(CU_MODELS[0].id, 'gemini-3.5-flash-lite');
  assert.ok(CU_MODELS.some((m) => m.id === 'gemini-4-helium'));
  assert.ok(LIVE_MODELS.some((m) => m.id === 'gemini-live-1'));
  assert.ok(LIVE_MODELS.some((m) => m.id === 'gemini-live-duplex-1'));
  assert.ok(LIVE_MODELS.some((m) => m.id === 'gemini-4-live'));
  assert.ok(LIVE_MODELS.some((m) => m.id === 'gemini-3.8-live-extended-thinking'));

  const live1Caps = liveModelCapabilities('gemini-live-1');
  assert.equal(live1Caps.transport, 'interactions');
  assert.equal(live1Caps.supportsDiscreteInput, true);

  const duplexCaps = liveModelCapabilities('gemini-live-duplex-1');
  assert.equal(duplexCaps.transport, 'interactions');
  assert.equal(duplexCaps.supportsDiscreteInput, false);
  assert.equal(duplexCaps.needsContinuousAudioKeepalive, true);

  const interTools = prepareInteractionTools(getToolDeclarations());
  assert.equal(interTools[0].type, 'function');
  assert.equal(interTools[0].parameters.type, 'object');
});

test('Wayland coordinate math & keycode mapping handle scaled monitors cleanly', () => {
  const mon = computeMonitorGeometry({
    name: 'eDP-1',
    width: 3072,
    height: 1920,
    x: -514,
    y: 435,
    scale: 2,
    transform: 0,
    focused: true,
  });
  assert.equal(mon.logicalWidth, 1536);
  assert.equal(mon.logicalHeight, 960);

  const pt = denormalizeCoords(500, 500, mon);
  assert.equal(pt.globalX, 254);
  assert.equal(pt.globalY, 915);

  const abs = computeYdotoolAbsCoords(pt.globalX, pt.globalY, mon, [mon]);
  assert.equal(abs.absX, 384);
  assert.equal(abs.absY, 240);

  assert.equal(resolveKeycode('Ctrl'), 29);
  assert.equal(resolveKeycode('Super'), 125);
  assert.equal(classifyActionSafety('click', { intent: 'Click Send email' }).status, 'require_confirmation');
});

test('ComputerUseRunner runs Gemini 4 loop with gate confirmation and safety_acknowledgement', async () => {
  const calls = [];
  let turn = 0;
  const mockAi = {
    interactions: {
      create: async (req) => {
        calls.push(req);
        turn += 1;
        if (turn === 1) {
          return {
            id: 'i1',
            steps: [
              {
                type: 'function_call',
                id: 'c1',
                name: 'wait',
                arguments: { seconds: 0.1, intent: 'Wait briefly' },
              },
            ],
          };
        }
        if (turn === 2) {
          return {
            id: 'i2',
            steps: [
              {
                type: 'function_call',
                id: 'c2',
                name: 'wait',
                arguments: {
                  seconds: 0.1,
                  intent: 'Confirm final action',
                  safety_decision: { decision: 'require_confirmation', explanation: 'Approve test click' },
                },
              },
            ],
          };
        }
        return {
          id: 'i3',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Automation complete.' }] }],
        };
      },
    },
  };

  const events = [];
  const runner = new ComputerUseRunner({
    ai: mockAi,
    onEvent: (evt) => {
      events.push(evt);
      if (evt.type === 'cu_gate') {
        setTimeout(() => runner.resolveGate(evt.gateId, true), 20);
      }
    },
  });

  const task = runner.startTask('Run mock automation gate test');
  const res = await task.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.summary, 'Automation complete.');
  assert.equal(calls.length, 3);
  assert.equal(calls[1].previous_interaction_id, 'i1');
  const secondResult = JSON.parse(calls[2].input[0].result[0].text);
  assert.equal(secondResult.safety_acknowledgement, true);
  assert.ok(events.some((e) => e.type === 'cu_started'));
  assert.ok(events.some((e) => e.type === 'cu_gate'));
  assert.ok(events.some((e) => e.type === 'cu_done' && e.status === 'done'));
});

test('GraphCheckpointer persists threads and checkpoints across SQLite re-opens', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apsara-cp-'));
  const dbPath = path.join(tmpDir, 'graph.sqlite');
  try {
    const cp1 = new GraphCheckpointer({ dbPath });
    cp1.createThread({ threadId: 'thr_1', goal: 'Test SQLite persistence', cuModel: 'gemini-4-hydrogen' });
    cp1.saveCheckpoint(
      'thr_1',
      {
        goal: 'Test SQLite persistence',
        cuModel: 'gemini-4-hydrogen',
        status: 'take_control',
        currentNode: 'take_control',
        takeControl: true,
        takeControlReason: 'Solve OTP',
        steps: [{ seq: 1, action: 'jev_click', source: 'jev', intent: 'Click Sign In', status: 'done' }],
      },
      { stepSeq: 1, nodeName: 'take_control', perception: { jevCount: 3 } }
    );
    cp1.close();

    const cp2 = new GraphCheckpointer({ dbPath });
    const latest = cp2.getLatestThread();
    assert.equal(latest.threadId, 'thr_1');
    assert.equal(latest.status, 'take_control');
    assert.equal(latest.takeControl, true);
    assert.equal(latest.takeControlReason, 'Solve OTP');
    assert.equal(latest.steps.length, 1);
    const checkpoints = cp2.getCheckpoints('thr_1');
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].nodeName, 'take_control');
    cp2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GraphAutomationRunner runs Jev perception, yield_to_user -> handBackControl, safety gate & 400 fallback', async () => {
  const mockMonitor = {
    name: 'eDP-1',
    logicalWidth: 1536,
    logicalHeight: 960,
    x: 0,
    y: 0,
    scale: 2,
    activeWorkspace: '1',
  };
  const mockElements = [
    { id: 'J1', source: 'atspi', role: 'push-button', name: 'Continue', gx: 700, gy: 500, normX: 455, normY: 520 },
  ];
  const mockPerceiver = async () => ({
    monitor: mockMonitor,
    monitors: [mockMonitor],
    activeWindow: { app: 'chromium', title: 'Login Portal', workspace: '1', pid: 1234 },
    windows: [{ app: 'chromium', title: 'Login Portal', workspace: '1', address: '0x1', focused: true }],
    elements: mockElements,
    elementsMap: new Map(mockElements.map((e) => [e.id, e])),
  });

  const promptText = formatJevPromptContext('Complete portal check', await mockPerceiver(), 'Resume note');
  assert.match(promptText, /J1 \[atspi\/push-button\] "Continue" @\(455,520\)/);
  assert.match(promptText, /Resume note/);

  let turn = 0;
  const toolCounts = [];
  const events = [];
  const runner = new GraphAutomationRunner({
    dbPath: ':memory:',
    perceiver: mockPerceiver,
    screenshotter: async () => Buffer.from('fake-png-bytes'),
    thumbnailer: async () => 'ZmFrZS10aHVtYg==',
    ai: {
      interactions: {
        create: async (req) => {
          toolCounts.push((req.tools || []).length);
          turn += 1;
          if (turn === 1) {
            return {
              id: 'gi1',
              steps: [
                {
                  type: 'function_call',
                  id: 'gc1',
                  name: 'yield_to_user',
                  arguments: { reason: 'Enter OTP code' },
                },
              ],
            };
          }
          if (turn === 2) {
            return {
              id: 'gi2',
              steps: [
                {
                  type: 'function_call',
                  id: 'gc2',
                  name: 'wait',
                  arguments: {
                    seconds: 0.05,
                    intent: 'Confirm final submission',
                    safety_decision: { decision: 'require_confirmation', explanation: 'Confirm action' },
                  },
                },
              ],
            };
          }
          return {
            id: 'gi3',
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Graph flow complete.' }] }],
          };
        },
      },
    },
    onEvent: (evt) => {
      events.push(evt);
      if (evt.type === 'cu_take_control' && evt.active) {
        setTimeout(() => runner.handBackControl('OTP verified by human'), 25);
      }
      if (evt.type === 'cu_gate') {
        setTimeout(() => runner.resolveGate(evt.gateId, true), 25);
      }
    },
  });

  const task = runner.startTask('Run Graph Take Control test');
  const res = await task.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.summary, 'Graph flow complete.');
  assert.ok(toolCounts[0] > 1);
  assert.ok(events.some((e) => e.type === 'cu_started' && e.jevCount === 1));
  assert.ok(events.some((e) => e.type === 'cu_take_control' && e.active === true && e.reason === 'Enter OTP code'));
  assert.ok(events.some((e) => e.type === 'cu_take_control' && e.active === false));
  assert.ok(events.some((e) => e.type === 'cu_gate'));
  assert.ok(runner.checkpointer.getCheckpoints(task.threadId).length >= 2);

  // Verify automatic fallback when custom function tools are rejected with HTTP 400
  let fallbackCalls = 0;
  const fallbackRunner = new GraphAutomationRunner({
    dbPath: ':memory:',
    perceiver: mockPerceiver,
    screenshotter: async () => Buffer.from('fake-png-bytes'),
    thumbnailer: async () => 'ZmFrZS10aHVtYg==',
    ai: {
      interactions: {
        create: async (req) => {
          fallbackCalls += 1;
          if ((req.tools || []).length > 1) {
            const err = new Error('Custom function tools unsupported');
            err.status = 400;
            throw err;
          }
          return {
            id: 'fb1',
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Pure CU fallback succeeded.' }] }],
          };
        },
      },
    },
  });
  const fbRes = await fallbackRunner.startTask('Test 400 fallback').promise;
  assert.equal(fbRes.status, 'done');
  assert.equal(fallbackCalls, 2);
  fallbackRunner.checkpointer.close();
  runner.checkpointer.close();

  // Verify Hybrid Escalation from default gemini-3.5-flash-lite -> gemini-4-helium on repeated identical failures
  const escalatedEvents = [];
  const seenRequests = [];
  let escTurn = 0;
  const escalationRunner = new GraphAutomationRunner({
    dbPath: ':memory:',
    perceiver: mockPerceiver,
    screenshotter: async () => Buffer.from('fake-png-bytes'),
    thumbnailer: async () => 'ZmFrZS10aHVtYg==',
    ai: {
      interactions: {
        create: async (req) => {
          seenRequests.push(req);
          escTurn += 1;
          if (escTurn <= 2) {
            return {
              id: `lite_${escTurn}`,
              steps: [
                {
                  type: 'function_call',
                  id: `fc_${escTurn}`,
                  name: 'jev_click',
                  arguments: { element_id: 'MISSING_ID', intent: 'Fail repeatedly' },
                },
              ],
            };
          }
          return {
            id: `helium_${escTurn}`,
            steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Resolved after hybrid escalation.' }] }],
          };
        },
      },
    },
    onEvent: (evt) => escalatedEvents.push(evt),
  });
  const escRes = await escalationRunner.startTask('Test hybrid escalation').promise;
  assert.equal(escRes.status, 'done');
  assert.equal(seenRequests[0].model, 'gemini-3.5-flash-lite');
  assert.equal(seenRequests[2].model, 'gemini-4-helium');
  assert.equal(seenRequests[2].previous_interaction_id, undefined);
  assert.ok(
    escalatedEvents.some(
      (e) => e.type === 'cu_cu_model' && e.escalatedFrom === 'gemini-3.5-flash-lite' && e.cuModel === 'gemini-4-helium'
    )
  );
  escalationRunner.checkpointer.close();
});

test('Shared Graph Gateway serves /health, /bridge binary frames, Take Control & /api/automation/*', async () => {
  const srv = await startServer({ port: 0, dbPath: ':memory:', enableThemeWatch: false, autoConnectLive: false });
  try {
    const healthRes = await fetch(`http://127.0.0.1:${srv.port}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.mode, 'automation-only');
    assert.deepEqual(health.features, {
      graph: true,
      jev: true,
      checkpointer: true,
      takeControl: true,
      bridge: true,
    });

    // Legacy non-automation endpoints removed
    const legacyTools = await fetch(`http://127.0.0.1:${srv.port}/api/tools`);
    assert.equal(legacyTools.status, 404);
    const legacyAgents = await fetch(`http://127.0.0.1:${srv.port}/api/agents`);
    assert.equal(legacyAgents.status, 404);

    const statusRes = await fetch(`http://127.0.0.1:${srv.port}/api/automation/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.success, true);
    assert.equal(statusJson.automation.status, 'idle');

    // /bridge 5-byte binary frame protocol check + Take Control broadcast
    const bridgeEvents = [];
    const bridgeWs = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/bridge`);
      ws.on('error', reject);
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length >= 5) {
          const kind = buf.readUInt8(0);
          const len = buf.readUInt32BE(1);
          if (kind === 2) {
            bridgeEvents.push(JSON.parse(buf.subarray(5, 5 + len).toString('utf8')));
          }
        }
        if (bridgeEvents.some((m) => m.type === 'ai_state')) resolve(ws);
      });
    });
    assert.equal(bridgeEvents[0].sharedGateway, true);

    // Trigger ai_take_control via /command when no active task
    const tcRes = await fetch(`http://127.0.0.1:${srv.port}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'ai_take_control', reason: 'Test remote pause' }),
    });
    assert.equal(tcRes.status, 200);
    const tcJson = await tcRes.json();
    assert.equal(tcJson.ok, true);
    assert.equal(tcJson.takeControl, false);

    const threadsRes = await fetch(`http://127.0.0.1:${srv.port}/api/automation/threads`);
    assert.equal(threadsRes.status, 200);
    const threadsJson = await threadsRes.json();
    assert.equal(threadsJson.success, true);
    assert.ok(Array.isArray(threadsJson.threads));

    bridgeWs.close();

    const initialMsgs = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
      const seen = [];
      ws.on('error', reject);
      ws.on('message', (data) => {
        seen.push(JSON.parse(data.toString('utf8')));
        if (seen.some((m) => m.type === 'live_config') && seen.some((m) => m.type === 'automation_state')) {
          ws.close();
          resolve(seen);
        }
      });
    });
    const cfgMsg = initialMsgs.find((m) => m.type === 'live_config');
    assert.ok(cfgMsg.cuModels.some((m) => m.id === 'gemini-4-hydrogen'));
  } finally {
    await srv.close();
  }
});
