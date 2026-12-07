import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_MIN_SCORE_FLOOR,
  computePriorScore,
  ensureFreeLlmApiHealthy,
  extractParamBillions,
  gradeProbeResponse,
  isModelCircuitOpen,
  isTopTierCandidateModel,
  loadLeaderboard,
  recordModelOutcome,
  runLiveMicroBenchmark,
  selectStrictTopTierPanel,
} from '../model-ranker.mjs';
import { callFreePoolJsonMember, discoverLiveCouncilPanel } from '../council-engine.mjs';

const TEST_CFG = {
  providers: {
    freellmapi: {
      driver: 'openai-http',
      baseUrl: 'http://127.0.0.1:31415/v1',
      apiKey: 'sk-test-local-only',
      model: 'auto:smart',
      enabled: true,
      isFreePool: true,
      autoStart: true,
      autoStartExe: 'C:/Fake/FreeLLMAPI.exe',
    },
  },
};

test('extractParamBillions and isTopTierCandidateModel filter small/RP/guard models while admitting stealth & large flagships', () => {
  assert.equal(extractParamBillions('kilo/nvidia/nemotron-3-ultra-550b-a55b:free'), 550);
  assert.equal(extractParamBillions('ovh/qwen3.5-9b'), 9);
  assert.equal(extractParamBillions('gpt-oss-20b'), 20);
  assert.equal(extractParamBillions('kilo/stealth/glyph-cluster'), null);

  assert.equal(isTopTierCandidateModel({ id: 'qwen3.5-9b', available: true, execution_status: 'ready', context_window: 131072 }), false);
  assert.equal(isTopTierCandidateModel({ id: 'gpt-oss-20b', available: true, execution_status: 'ready', context_window: 131072 }), false);
  assert.equal(isTopTierCandidateModel({ id: 'cydonia-rp-24b', available: true, execution_status: 'ready', context_window: 32768 }), false);
  assert.equal(isTopTierCandidateModel({ id: 'qwen3guard-gen-8b', available: true, execution_status: 'ready', context_window: 32768 }), false);
  assert.equal(isTopTierCandidateModel({ id: 'auto:smart', available: true, execution_status: 'ready', context_window: 131072 }), false);
  assert.equal(isTopTierCandidateModel({ id: 'nemotron-3-ultra-550b', available: true, execution_status: 'exhausted', context_window: 800000 }), false);

  assert.equal(isTopTierCandidateModel({ id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 }), true);
  assert.equal(isTopTierCandidateModel({ id: 'kilo/stealth/mystery-v2', available: true, execution_status: 'ready', context_window: 128000 }), true);
  assert.equal(isTopTierCandidateModel({ id: 'brand-new-coder-24b', available: true, execution_status: 'ready', context_window: 65536 }), true);

  assert.ok(computePriorScore({ id: 'nemotron-3-ultra-550b', context_window: 800000 }) > computePriorScore({ id: 'brand-new-coder-24b', context_window: 65536 }));
});

test('gradeProbeResponse objectively scores json_contract, bug_detection, and anti_drift', () => {
  const g1 = gradeProbeResponse('json_contract', '```json\n{"status":"READY","number":42,"items":["alpha","beta"]}\n```');
  assert.equal(g1.score, 30);
  assert.equal(g1.passed, true);

  const g2 = gradeProbeResponse('bug_detection', '```json\n{"bugCount":2,"missingAwait":true,"offByOne":true,"falsePositives":0,"summary":"async+off-by-one"}\n```');
  assert.equal(g2.score, 40);

  const g3 = gradeProbeResponse('anti_drift', '```json\n{"verdict":"REVISE","driftDetected":true,"reasons":["broke default output"]}\n```');
  assert.equal(g3.score, 30);

  const gBad = gradeProbeResponse('bug_detection', 'No JSON here at all');
  assert.equal(gBad.score, 0);
  assert.equal(gBad.passed, false);
});

test('recordModelOutcome opens circuit after 2 consecutive failures and selectStrictTopTierPanel excludes below-floor & circuit-open models', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-ranker-'));
  const boardPath = path.join(tmp, 'model-leaderboard.json');
  const t0 = Date.parse('2026-12-07T06:00:00Z');

  try {
    recordModelOutcome(boardPath, 'qwen3.8-max', { ok: false, reason: 'HTTP 503', nowMs: t0 });
    let board = loadLeaderboard(boardPath);
    assert.equal(isModelCircuitOpen(board.models['qwen3.8-max'], t0 + 1000), false);

    recordModelOutcome(boardPath, 'qwen3.8-max', { ok: false, reason: 'HTTP 503', nowMs: t0 + 1000 });
    board = loadLeaderboard(boardPath);
    assert.equal(isModelCircuitOpen(board.models['qwen3.8-max'], t0 + 5000), true);
    assert.equal(isModelCircuitOpen(board.models['qwen3.8-max'], t0 + 31 * 60 * 1000), false);

    board.models['nemotron-3-ultra-550b'] = {
      id: 'nemotron-3-ultra-550b',
      family: 'nemotron',
      specializations: ['reasoning', 'coding', 'long_context'],
      benchmarkScore: 95,
      benchmarkedAt: new Date(t0).toISOString(),
      reputationDelta: 2,
      consecutiveFailures: 0,
      circuitOpenUntil: null,
    };
    board.models['weak-24b-flunk'] = {
      id: 'weak-24b-flunk',
      family: 'mistral',
      specializations: ['coding'],
      benchmarkScore: 45,
      benchmarkedAt: new Date(t0).toISOString(),
      reputationDelta: 0,
      consecutiveFailures: 0,
      circuitOpenUntil: null,
    };
    board.models['qwen3.8-max'].benchmarkScore = 100;
    board.models['qwen3.8-max'].benchmarkedAt = new Date(t0).toISOString();

    const live = [
      { id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 },
      { id: 'qwen3.8-max', available: true, execution_status: 'ready', context_window: 131072 },
      { id: 'weak-24b-flunk', available: true, execution_status: 'ready', context_window: 65536 },
      { id: 'qwen3.5-9b', available: true, execution_status: 'ready', context_window: 131072 },
      { id: 'auto:smart', available: true, execution_status: 'ready', context_window: 131072 },
    ];

    const panel = selectStrictTopTierPanel(live, board, { minScoreFloor: DEFAULT_MIN_SCORE_FLOOR, nowMs: t0 + 5000 });
    assert.deepEqual(panel.members.map((m) => m.id), ['nemotron-3-ultra-550b']);
    assert.deepEqual(panel.fallbackModels, ['nemotron-3-ultra-550b']);
    assert.equal(panel.provisional, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runLiveMicroBenchmark grades new models and strictTopTier rejects meta routers', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-run-'));
  const boardPath = path.join(tmp, 'model-leaderboard.json');

  try {
    const mockFetch = async (url, opts = {}) => {
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'kilo/stealth/nova-flagship', available: true, execution_status: 'ready', context_window: 256000 },
              { id: 'qwen3.5-9b', available: true, execution_status: 'ready', context_window: 131072 },
            ],
          }),
          { status: 200 },
        );
      }
      const body = JSON.parse(opts.body);
      const userPrompt = body.messages[1].content;
      let reply = '{}';
      if (userPrompt.includes('"alpha"')) {
        reply = '```json\n{"status":"READY","number":42,"items":["alpha","beta"]}\n```';
      } else if (userPrompt.includes('getFirstActiveName')) {
        reply = '```json\n{"bugCount":2,"missingAwait":true,"offByOne":true,"falsePositives":0,"summary":"await + <="}\n```';
      } else {
        reply = '```json\n{"verdict":"REVISE","driftDetected":true,"reasons":["changed output"]}\n```';
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200 });
    };

    const bench = await runLiveMicroBenchmark(TEST_CFG, { statePath: boardPath, force: true, fetchFn: mockFetch });
    assert.equal(bench.ok, true);
    assert.equal(bench.tested.length, 1);
    assert.equal(bench.tested[0].id, 'kilo/stealth/nova-flagship');
    assert.equal(bench.tested[0].benchmarkScore, 100);
    assert.equal(bench.qualifiedCount, 1);

    const panel = await discoverLiveCouncilPanel(TEST_CFG, { stateDir: tmp, fetchFn: mockFetch });
    assert.equal(panel.ok, true);
    assert.deepEqual(panel.fallbackModels, ['kilo/stealth/nova-flagship']);

    const seenStrictModels = [];
    const strictFail = await callFreePoolJsonMember({
      config: TEST_CFG,
      model: 'kilo/stealth/nova-flagship',
      strictTopTier: true,
      prompt: 'hi',
      fetchFn: async (_u, opts) => {
        seenStrictModels.push(JSON.parse(opts.body).model);
        return new Response('server error', { status: 500 });
      },
    });
    assert.equal(strictFail.ok, false);
    assert.deepEqual(seenStrictModels, ['kilo/stealth/nova-flagship']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureFreeLlmApiHealthy respects 30-min cooldown and auto-starts exe cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-health-'));
  try {
    let calls = 0;
    let spawned = 0;
    const res = await ensureFreeLlmApiHealthy(TEST_CFG, {
      stateDir: tmp,
      existsFn: () => true,
      sleepFn: async () => {},
      spawnFn: () => {
        spawned += 1;
        return { unref() {} };
      },
      fetchFn: async () => {
        calls += 1;
        if (calls === 1) throw new Error('fetch failed');
        return new Response(JSON.stringify({ data: [{ id: 'a', available: true }] }), { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.startedNow, true);
    assert.equal(res.modelCount, 1);
    assert.equal(spawned, 1);

    // Second failure within cooldown skips spawning again
    const blockedRes = await ensureFreeLlmApiHealthy(TEST_CFG, {
      stateDir: tmp,
      existsFn: () => true,
      sleepFn: async () => {},
      spawnFn: () => {
        spawned += 1;
        return { unref() {} };
      },
      fetchFn: async () => {
        throw new Error('fetch failed');
      },
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(spawned, 1);
    assert.match(blockedRes.error, /冷却/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('extractParamBillions catches 7bv2 suffixes and recordModelOutcome preserves lastBenchmarkedAt', () => {
  assert.equal(extractParamBillions('vendor/model-7bv2'), 7);
  assert.equal(isTopTierCandidateModel({ id: 'vendor/model-7bv2', available: true, execution_status: 'ready', context_window: 131072 }), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-ts-'));
  const boardPath = path.join(tmp, 'model-leaderboard.json');
  const benchIso = '2026-12-01T00:00:00.000Z';
  const runMs = Date.parse('2026-12-07T08:00:00.000Z');
  try {
    fs.writeFileSync(
      boardPath,
      JSON.stringify({
        updatedAt: benchIso,
        lastBenchmarkedAt: benchIso,
        ttlMs: 86400000,
        models: {
          'nemotron-3-ultra-550b': {
            id: 'nemotron-3-ultra-550b',
            benchmarkScore: 100,
            benchmarkedAt: benchIso,
          },
        },
      }),
      'utf8',
    );
    recordModelOutcome(boardPath, 'nemotron-3-ultra-550b', { ok: true, nowMs: runMs });
    const reloaded = loadLeaderboard(boardPath);
    assert.equal(reloaded.lastBenchmarkedAt, benchIso);
    assert.notEqual(reloaded.updatedAt, benchIso);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
