import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  callFreePoolJsonMember,
  classifyModelFamily,
  discoverLiveCouncilPanel,
  extractStructuredVerdict,
  isEngineeringCapableModel,
  runBranchRouteCouncil,
  runCodeReviewCouncil,
  runFailureDiagnosisCouncil,
  runSpecCouncil,
  selectDiverseCouncilModels,
} from '../council-engine.mjs';

const TEST_CFG = {
  allowedActor: 'qiezixin-peng',
  providers: {
    freellmapi: {
      driver: 'openai-http',
      baseUrl: 'http://127.0.0.1:31415/v1',
      apiKey: 'sk-test-local-only',
      model: 'auto:smart',
      enabled: true,
      isFreePool: true,
    },
  },
};

test('classifyModelFamily, isEngineeringCapableModel, and selectDiverseCouncilModels pick distinct families and filter RP/exhausted', () => {
  assert.equal(classifyModelFamily('kilo/nvidia/nemotron-3.5-lightning:free'), 'nemotron');
  assert.equal(classifyModelFamily('ovh/Qwen2.5-VL-72B-Instruct'), 'qwen');
  assert.equal(classifyModelFamily('ovh/Mistral-Small-3.2-24B-Instruct-2506'), 'mistral');
  assert.equal(classifyModelFamily('gpt-oss-120b'), 'gpt-oss');

  const models = [
    { id: 'auto', available: true, execution_status: 'ok', context_window: 102400 },
    { id: 'fusion', available: true, execution_status: 'ok', context_window: 102400 },
    { id: 'claude-opus-4-5', available: true, execution_status: 'ok', context_window: 102400 },
    { id: 'cydonia-24b-v4.3', available: true, execution_status: 'ready', context_window: 6553 },
    { id: 'llama-3-super-nova-rp-8b', available: true, execution_status: 'ready', context_window: 3276 },
    { id: 'qwen3guard-gen-8b', available: true, execution_status: 'ready', context_window: 26214 },
    { id: 'qwen3.8-27b', available: true, execution_status: 'exhausted', context_window: 209600 },
    { id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 },
    { id: 'nemotron-3.5-lightning', available: true, execution_status: 'ready', context_window: 838860 },
    { id: 'mistral-small-3.2-24b', available: true, execution_status: 'ready', context_window: 104857 },
    { id: 'qwen2.5-vl-72b', available: true, execution_status: 'ready', context_window: 26214 },
  ];

  assert.equal(isEngineeringCapableModel(models[3]), false);
  assert.equal(isEngineeringCapableModel(models[4]), false);
  assert.equal(isEngineeringCapableModel(models[5]), false);
  assert.equal(isEngineeringCapableModel(models[6]), false);
  assert.equal(isEngineeringCapableModel(models[7]), true);

  const selected = selectDiverseCouncilModels(models, { count: 3 });
  assert.equal(selected.members.length, 3);
  assert.deepEqual(
    selected.members.map((m) => m.id),
    ['nemotron-3-ultra-550b', 'qwen2.5-vl-72b', 'mistral-small-3.2-24b'],
  );
  assert.equal(selected.fallbackModels.includes('qwen3guard-gen-8b'), false);
  assert.equal(selected.fallbackModels.includes('mistral-small-3.2-24b'), true);
  assert.equal(new Set(selected.members.map((m) => m.family)).size, 3);
  assert.ok(selected.fallbackModels.includes('fusion'));
});

test('callFreePoolJsonMember rotates across models on 429/503 and repairs prose-only JSON replies', async () => {
  const seenModels = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    seenModels.push(`${body.model}#${body.messages.length}`);
    if (body.model === 'nemotron-3-ultra-550b') {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
    }
    if (body.model === 'mistral-small-3.2-24b' && body.messages.length === 2) {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Looks good overall.' } }] }), {
        status: 200,
        headers: { 'x-routed-via': 'ovh/Mistral-Small-3.2-24B' },
      });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '```json\n{"verdict":"APPROVE"}\n```' } }] }),
      { status: 200, headers: { 'x-routed-via': 'ovh/Mistral-Small-3.2-24B' } },
    );
  };

  const res = await callFreePoolJsonMember({
    config: TEST_CFG,
    model: 'nemotron-3-ultra-550b',
    fallbackQueue: ['mistral-small-3.2-24b'],
    prompt: 'Review please',
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.verdict.verdict, 'APPROVE');
  assert.equal(res.family, 'mistral');
  assert.deepEqual(seenModels, ['nemotron-3-ultra-550b#2', 'mistral-small-3.2-24b#2', 'mistral-small-3.2-24b#4']);

  assert.equal(extractStructuredVerdict('prefix ```json\n{"a":1}\n```')['a'], 1);

  // Also verify excludeFamilies skips same-family models and retries concrete queue once after short cooldown
  const cooldownSeen = [];
  const sleepCalls = [];
  const cooldownRes = await callFreePoolJsonMember({
    config: TEST_CFG,
    model: 'nemotron-3-ultra-550b',
    fallbackQueue: ['nemotron-3.5-lightning', 'mistral-small-3.2-24b'],
    excludeFamilies: ['nemotron'],
    prompt: 'Cooldown test',
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
    fetchFn: async (_u, opts) => {
      const body = JSON.parse(opts.body);
      cooldownSeen.push(body.model);
      if (cooldownSeen.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'All models exhausted. Soonest reset ~2s.' } }),
          { status: 429 },
        );
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"ok":true}\n```' } }] }), {
        status: 200,
        headers: { 'x-routed-via': 'ovh/Mistral-Small-3.2-24B' },
      });
    },
  });
  assert.equal(cooldownRes.ok, true);
  assert.equal(cooldownRes.family, 'mistral');
  assert.deepEqual(cooldownSeen, ['mistral-small-3.2-24b', 'mistral-small-3.2-24b']);
  assert.equal(sleepCalls.length, 1);
});

test('runSpecCouncil enforces Proposer <-> Critic debate, anti-drift correction, and anti-timidity rule', async () => {
  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-council-'));
  fs.writeFileSync(path.join(tmpWt, 'README.md'), '# Demo repo\n', 'utf8');

  const panel = {
    members: [
      { id: 'nemotron-3-ultra-550b', family: 'nemotron' },
      { id: 'mistral-small-3.2-24b', family: 'mistral' },
      { id: 'qwen2.5-vl-72b', family: 'qwen' },
    ],
    fallbackModels: ['fusion'],
  };

  let callIdx = 0;
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    callIdx += 1;
    // Round 1 Proposer: timid NEED_USER_INPUT
    if (callIdx === 1) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"decision":"NEED_USER_INPUT","title":"t","problem":"p","proposedSolution":"s","questions":["Which flag name?"]}\n```' } }],
        }),
        { status: 200, headers: { 'x-routed-via': body.model } },
      );
    }
    // Round 1 Critic: rejects timidity and asks Proposer to choose sane default
    if (callIdx === 2) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"verdict":"REVISE","driftDetected":false,"feedback":"Flag naming is standard engineering default, use --version and revise.","riskNotes":""}\n```' } }],
        }),
        { status: 200, headers: { 'x-routed-via': body.model } },
      );
    }
    // Round 2 Proposer: outputs concrete READY spec
    if (callIdx === 3) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"decision":"READY","title":"feat(cli): add --version","issueType":"type:feature","priority":"priority:p2","problem":"Need version output","proposedSolution":"Add --version flag","targetFiles":["cli.js"],"acceptanceCriteria":["cli --version exits 0"],"outOfScope":[]}\n```' } }],
        }),
        { status: 200, headers: { 'x-routed-via': body.model } },
      );
    }
    // Round 2 Critic: approves cleanly without drift
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '```json\n{"verdict":"APPROVE","driftDetected":false,"feedback":"Aligned with goal","riskNotes":"Keep exit code 0"}\n```' } }],
      }),
      { status: 200, headers: { 'x-routed-via': body.model } },
    );
  };

  try {
    const res = await runSpecCouncil({
      config: TEST_CFG,
      repoCfg: { repo: 'qiezixin-peng/demo' },
      wtPath: tmpWt,
      rawIdea: '给 CLI 加上查看版本号的参数',
      panel,
      runCommandFn: () => ({ ok: true, stdout: 'cli.js\nREADME.md\n' }),
      fetchFn: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.decision, 'READY');
    assert.equal(res.spec.title, 'feat(cli): add --version');
    assert.equal(res.riskNotes, 'Keep exit code 0');
    assert.equal(res.participants.length, 4);
    assert.notEqual(res.participants[0].family, res.participants[1].family);

    // Unreviewed Proposer fallback: if Critic and Arbiter both fail, refuse unreviewed spec (return ok: false)
    let fCall = 0;
    const unreviewedRes = await runSpecCouncil({
      config: TEST_CFG,
      repoCfg: { repo: 'qiezixin-peng/demo' },
      wtPath: tmpWt,
      rawIdea: 'Demo',
      panel,
      runCommandFn: () => ({ ok: true, stdout: 'README.md\n' }),
      fetchFn: async () => {
        fCall += 1;
        if (fCall === 1) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '```json\n{"decision":"READY","title":"t","problem":"p","proposedSolution":"s"}\n```' } }] }),
            { status: 200, headers: { 'x-routed-via': 'nemotron-3-ultra-550b' } },
          );
        }
        return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 400 });
      },
    });
    assert.equal(unreviewedRes.ok, false);
  } finally {
    fs.rmSync(tmpWt, { recursive: true, force: true });
  }
});

test('runCodeReviewCouncil approves L0-L2 parallel consensus, escalates L3/non-AEG, and triggers rework on drift', async () => {
  const panel = {
    members: [
      { id: 'nemotron-3-ultra-550b', family: 'nemotron' },
      { id: 'mistral-small-3.2-24b', family: 'mistral' },
      { id: 'qwen2.5-vl-72b', family: 'qwen' },
    ],
    fallbackModels: ['fusion'],
  };

  const approveFetch = async (_u, opts) => {
    const body = JSON.parse(opts.body);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '```json\n{"verdict":"APPROVE","driftDetected":false,"summary":"OK","issues":[]}\n```' } }],
      }),
      { status: 200, headers: { 'x-routed-via': body.model } },
    );
  };

  const lowRes = await runCodeReviewCouncil({
    config: TEST_CFG,
    repoCfg: { repo: 'qiezixin-peng/demo' },
    goalAnchor: '<GOAL_ANCHOR>demo</GOAL_ANCHOR>',
    spec: { title: 'demo', proposedSolution: 'demo', acceptanceCriteria: [] },
    changedFiles: ['a.js'],
    diffText: '+const a = 1;',
    verifyRes: { kind: 'aeg', ok: true, summaryText: 'L1 passed', aeg: { riskLevel: 'L1' } },
    panel,
    fetchFn: approveFetch,
  });
  assert.equal(lowRes.verdict, 'APPROVE');
  assert.equal(lowRes.escalateToSubscription, false);

  const highRes = await runCodeReviewCouncil({
    config: TEST_CFG,
    repoCfg: { repo: 'qiezixin-peng/demo' },
    goalAnchor: '<GOAL_ANCHOR>demo</GOAL_ANCHOR>',
    spec: { title: 'demo', proposedSolution: 'demo', acceptanceCriteria: [] },
    changedFiles: ['a.js'],
    diffText: '+const a = 1;',
    verifyRes: { kind: 'aeg', ok: true, summaryText: 'L3 passed', aeg: { riskLevel: 'L3' } },
    panel,
    fetchFn: approveFetch,
  });
  assert.equal(highRes.verdict, 'ESCALATE');
  assert.equal(highRes.escalateToSubscription, true);

  const driftFetch = async (_u, opts) => {
    const body = JSON.parse(opts.body);
    const isAntiDrift = body.messages[1].content.includes('防飘逸');
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: isAntiDrift
                ? '```json\n{"verdict":"REQUEST_CHANGES","driftDetected":true,"summary":"Missing CLI flag","issues":["未实现 --version 参数"]}\n```'
                : '```json\n{"verdict":"APPROVE","driftDetected":false,"summary":"Code compiles","issues":[]}\n```',
            },
          },
        ],
      }),
      { status: 200, headers: { 'x-routed-via': body.model } },
    );
  };
  const driftRes = await runCodeReviewCouncil({
    config: TEST_CFG,
    repoCfg: { repo: 'qiezixin-peng/demo' },
    goalAnchor: '<GOAL_ANCHOR>demo</GOAL_ANCHOR>',
    spec: { title: 'demo', proposedSolution: 'demo', acceptanceCriteria: [] },
    changedFiles: ['a.js'],
    diffText: '+const a = 1;',
    verifyRes: { kind: 'tests', ok: true, summaryText: 'ok' },
    panel,
    fetchFn: driftFetch,
  });
  assert.equal(driftRes.verdict, 'REQUEST_CHANGES');
  assert.ok(driftRes.issues.includes('未实现 --version 参数'));
});

test('runFailureDiagnosisCouncil and runBranchRouteCouncil aggregate multi-family verdicts', async () => {
  const panel = {
    members: [
      { id: 'nemotron-3-ultra-550b', family: 'nemotron' },
      { id: 'qwen2.5-vl-72b', family: 'qwen' },
    ],
    fallbackModels: ['fusion'],
  };

  const diag = await runFailureDiagnosisCouncil({
    config: TEST_CFG,
    repoCfg: { repo: 'qiezixin-peng/demo' },
    goalAnchor: '<GOAL_ANCHOR>demo</GOAL_ANCHOR>',
    spec: { title: 'fix bug', proposedSolution: 'update parser' },
    verifyOutput: 'AssertionError: expected 1 to equal 2',
    diffText: '-return 2\n+return 1',
    panel,
    fetchFn: async (_u, opts) => {
      const body = JSON.parse(opts.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"rootCause":"off by one","fixSteps":["return 2"],"trapToAvoid":"do not edit test"}\n```' } }],
        }),
        { status: 200, headers: { 'x-routed-via': body.model } },
      );
    },
  });
  assert.equal(diag.ok, true);
  assert.equal(diag.diagnoses.length, 2);
  assert.match(diag.summaryText, /off by one/);

  const routeRes = await runBranchRouteCouncil({
    config: TEST_CFG,
    repoCfg: { repo: 'qiezixin-peng/demo', defaultBranch: 'main' },
    rawIdea: '给 --version 加上 JSON 输出',
    workstreams: [{ branch: 'ai/issue-6', summary: 'support --version', files: [], commits: [], pr: { number: 7 } }],
    panel,
    fetchFn: async (_u, opts) => {
      const body = JSON.parse(opts.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"action":"stack","targetBranch":"ai/issue-6","reason":"延续版本参数需求"}\n```' } }],
        }),
        { status: 200, headers: { 'x-routed-via': body.model } },
      );
    },
  });
  assert.equal(routeRes.ok, true);
  assert.equal(routeRes.action, 'stack');
  assert.equal(routeRes.targetBranch, 'ai/issue-6');
  assert.equal(routeRes.confidence, 'high');

  const panelProbe = await discoverLiveCouncilPanel(TEST_CFG, {
    leaderboard: {},
    fetchFn: async () =>
      new Response(
        JSON.stringify({ data: [{ id: 'nemotron-3.5-lightning', available: true, execution_status: 'ready', context_window: 80000 }] }),
        { status: 200 },
      ),
  });
  assert.equal(panelProbe.members[0].id, 'nemotron-3.5-lightning');
});

test('runSpecCouncil fails closed on REVISE/driftDetected when Arbiter fails, and runCodeReviewCouncil refuses single-family approval', async () => {
  const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), 'council-sec-'));
  try {
    const panel = {
      members: [
        { id: 'nemotron-3-ultra-550b', family: 'nemotron' },
        { id: 'qwen3.8-max', family: 'qwen' },
      ],
      fallbackModels: [],
    };
    let nCall = 0;
    const disputedSpec = await runSpecCouncil({
      config: TEST_CFG,
      repoCfg: { repo: 'qiezixin-peng/demo' },
      wtPath: tmpWt,
      rawIdea: 'Add config parser',
      panel,
      runCommandFn: () => ({ ok: true, stdout: 'src/config.js\n' }),
      fetchFn: async (_u, opts) => {
        nCall += 1;
        const body = JSON.parse(opts.body);
        if (nCall === 1 || nCall === 3) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      '```json\n{"decision":"READY","title":"feat: parser","issueType":"type:feature","priority":"priority:p2","problem":"p","proposedSolution":"s","targetFiles":["src/config.js"],"acceptanceCriteria":["ok"],"outOfScope":[]}\n```',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'x-routed-via': body.model } },
          );
        }
        if (nCall === 2 || nCall === 4) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: '```json\n{"verdict":"REVISE","driftDetected":true,"feedback":"scope drifted","riskNotes":"missing edge check"}\n```',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'x-routed-via': body.model } },
          );
        }
        // Arbiter fails (nCall === 5)
        return new Response('arbiter down', { status: 500 });
      },
    });
    assert.equal(disputedSpec.ok, false);
    assert.match(disputedSpec.error, /仲裁|拒绝放行/);

    const singleFamilyRev = await runCodeReviewCouncil({
      config: TEST_CFG,
      repoCfg: { repo: 'qiezixin-peng/demo' },
      goalAnchor: '<GOAL_ANCHOR>demo</GOAL_ANCHOR>',
      spec: { title: 'demo', proposedSolution: 'demo', acceptanceCriteria: [] },
      changedFiles: ['a.js'],
      diffText: '+const a = 1;',
      verifyRes: { kind: 'aeg', ok: true, summaryText: 'L1 passed', aeg: { riskLevel: 'L1' } },
      panel: { members: [{ id: 'nemotron-3-ultra-550b', family: 'nemotron' }], fallbackModels: [] },
      fetchFn: async (_u, opts) =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '```json\n{"verdict":"APPROVE","driftDetected":false,"summary":"ok","issues":[]}\n```' } }],
          }),
          { status: 200, headers: { 'x-routed-via': JSON.parse(opts.body).model } },
        ),
    });
    assert.equal(singleFamilyRev.verdict, 'ESCALATE');
    assert.equal(singleFamilyRev.escalateToSubscription, true);
  } finally {
    fs.rmSync(tmpWt, { recursive: true, force: true });
  }
});
