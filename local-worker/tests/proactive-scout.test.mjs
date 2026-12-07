import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  fingerprintFinding,
  loadScoutState,
  runProactiveScoutPass,
  scoutRepository,
  selectScoutProposals,
} from '../proactive-scout.mjs';
import { saveLeaderboard } from '../model-ranker.mjs';

const TEST_CFG = {
  allowedActor: 'qiezixin-peng',
  project: { owner: 'qiezixin-peng', number: 1 },
  providers: {
    freellmapi: {
      driver: 'openai-http',
      baseUrl: 'http://127.0.0.1:31415/v1',
      apiKey: 'sk-test-local-only',
      enabled: true,
      isFreePool: true,
    },
  },
};

test('selectScoutProposals deduplicates fingerprints and open issues and caps at 1+1 per cycle', () => {
  const existingFp = fingerprintFinding('qiezixin-peng/OmniSearch', 'deterministic', 'fix(ci): repair ruff');
  const picked = selectScoutProposals(
    [
      { category: 'deterministic', title: 'fix(ci): repair ruff', problem: 'p', evidence: 'e' },
      { category: 'deterministic', title: 'feat: duplicate issue', problem: 'p', evidence: 'e' },
      { category: 'deterministic', title: 'test(api): verify empty query edge case', problem: 'no test', evidence: 'src/api.py' },
      { category: 'deterministic', title: 'test(api): second deterministic item ignored', problem: 'p2', evidence: 'e2' },
      { category: 'exploratory', title: 'feat(rank): support hybrid BM25 weight tuning', problem: 'static weight', evidence: 'src/rank.py', optionA: 'keep config', optionB: 'expose cli flag' },
    ],
    {
      repoSlug: 'qiezixin-peng/OmniSearch',
      existingOpenTitles: ['feat: duplicate issue'],
      reportedFingerprints: { [existingFp]: Date.now() },
    },
  );
  assert.equal(picked.length, 2);
  assert.equal(picked[0].category, 'deterministic');
  assert.equal(picked[0].title, 'test(api): verify empty query edge case');
  assert.equal(picked[1].category, 'exploratory');
});

test('scoutRepository skips cleanly when zero qualified top-tier free models exist', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-skip-'));
  const dirs = { state: tmp, tmp, worktrees: tmp };
  try {
    const res = await scoutRepository({
      config: TEST_CFG,
      repoCfg: { repo: 'qiezixin-peng/OmniSearch', shortName: 'OmniSearch', proactiveScout: true, defaultBranch: 'main' },
      dirs,
      dryRun: true,
      force: true,
      fetchFn: async () => new Response('down', { status: 503 }),
      ghJsonFn: () => [],
      collectSignalsFn: () => {
        throw new Error('should not inspect worktree without top-tier panel');
      },
    });
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'no_qualified_top_tier_models');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutRepository dry-run and real run classify deterministic vs exploratory with status:triage safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-run-'));
  const dirs = { state: tmp, tmp: path.join(tmp, 'tmp'), worktrees: path.join(tmp, 'wt') };
  const boardPath = path.join(tmp, 'model-leaderboard.json');

  try {
    saveLeaderboard(boardPath, {
      updatedAt: new Date().toISOString(),
      ttlMs: 86400000,
      models: {
        'nemotron-3-ultra-550b': {
          id: 'nemotron-3-ultra-550b',
          family: 'nemotron',
          specializations: ['coding', 'reasoning'],
          benchmarkScore: 95,
          benchmarkedAt: new Date().toISOString(),
          reputationDelta: 0,
        },
        'qwen3.8-max': {
          id: 'qwen3.8-max',
          family: 'qwen',
          specializations: ['coding'],
          benchmarkScore: 92,
          benchmarkedAt: new Date().toISOString(),
          reputationDelta: 0,
        },
      },
    });

    const mockFetch = async (url, opts = {}) => {
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 },
              { id: 'qwen3.8-max', available: true, execution_status: 'ready', context_window: 131072 },
            ],
          }),
          { status: 200 },
        );
      }
      const body = JSON.parse(opts.body);
      const isCritic = body.messages[1].content.includes('反水货');
      const verdict = isCritic
        ? {
            approvedFindings: [
              {
                category: 'deterministic',
                title: 'test(search): cover empty query fallback',
                problem: 'Empty query path lacks test coverage',
                evidence: 'src/search.py:42',
                proposedSolution: 'Add unit test',
                targetFiles: ['tests/test_search.py'],
                acceptanceCriteria: ['pytest passes'],
              },
              {
                category: 'exploratory',
                title: 'feat(search): configurable rerank weights',
                problem: 'Static fusion weights',
                evidence: 'src/rank.py',
                proposedSolution: 'Add weight tuning',
                optionA: 'Keep config YAML only',
                optionB: 'Expose CLI + REST override',
              },
            ],
          }
        : {
            findings: [
              {
                category: 'deterministic',
                title: 'test(search): cover empty query fallback',
                problem: 'Empty query path lacks test coverage',
                evidence: 'src/search.py:42',
              },
              {
                category: 'exploratory',
                title: 'feat(search): configurable rerank weights',
                problem: 'Static fusion weights',
                evidence: 'src/rank.py',
              },
            ],
          };
      return new Response(JSON.stringify({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`` } }] }), { status: 200 });
    };

    const fakeLocal = path.join(tmp, 'fake-repo');
    fs.mkdirSync(path.join(fakeLocal, '.git'), { recursive: true });
    const ghCalls = [];
    let createdCounter = 10;
    const pass = await runProactiveScoutPass(
      TEST_CFG,
      [
        {
          repo: 'qiezixin-peng/OmniSearch',
          shortName: 'OmniSearch',
          localPath: fakeLocal,
          defaultBranch: 'main',
          autonomyMode: 'sandbox',
          sandboxBranch: 'ai/dev',
          proactiveScout: true,
          canDevelop: true,
          canPush: true,
        },
        {
          repo: 'qiezixin-peng/unmanaged',
          proactiveScout: false,
          canDevelop: true,
          canPush: true,
        },
      ],
      {
        dirs,
        maxReposPerTick: 1,
        scoutRepoFn: (args) =>
          scoutRepository({
            ...args,
            boardMeta: {
              id: 'PROJ_1',
              fieldsByName: new Map(),
              itemsByContentId: new Map(),
              runGraphqlFn: () => ({ addProjectV2ItemById: { item: { id: 'IT_NEW' } } }),
            },
            fetchFn: mockFetch,
            ensureSandboxBranchFn: () => ({ ok: true, sandboxBranch: 'ai/dev', created: false }),
            collectSignalsFn: () => ({
              files: ['src/search.py', 'src/rank.py'],
              recentLog: 'abc init',
              todos: [],
              readmeExcerpt: 'OmniSearch',
              failedWorkflows: [],
              baseBranch: 'ai/dev',
            }),
            ghJsonFn: (a) => {
              if (a[0] === 'pr' || (a[0] === 'issue' && a[1] === 'list')) return [];
              if (a[0] === 'issue' && a[1] === 'view') {
                createdCounter += 1;
                return { number: createdCounter, id: `IS_${createdCounter}` };
              }
              return [];
            },
            runCommandFn: (bin, a) => {
              ghCalls.push([bin, ...a]);
              if (bin === 'git') {
                return { ok: true, stdout: a.includes('--count') ? '0' : '' };
              }
              return { ok: true, stdout: 'https://github.com/qiezixin-peng/OmniSearch/issues/11\n' };
            },
          }),
      },
    );

    assert.equal(pass.evaluated, 1);
    assert.equal(pass.ran, 1);
    assert.equal(pass.results[0].createdCount, 2);
    const labelCmds = ghCalls.filter((c) => c[0] === 'gh' && c[1] === 'issue' && c[2] === 'edit').map((c) => c.at(-1));
    assert.ok(labelCmds.includes('ai:scout'));
    assert.ok(labelCmds.includes('status:triage'));
    assert.ok(labelCmds.includes('scout:proposal'));
    const savedState = loadScoutState(path.join(tmp, 'scout-state.json'));
    assert.ok(savedState.repos['qiezixin-peng/omnisearch']?.lastScoutAt);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutRepository fails closed on live critic outage and routes exploratory issues to Blocked when status:triage label fails', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-sec-'));
  const dirs = { state: tmp, tmp: path.join(tmp, 'tmp'), worktrees: path.join(tmp, 'wt') };
  const boardPath = path.join(tmp, 'model-leaderboard.json');
  try {
    saveLeaderboard(boardPath, {
      updatedAt: new Date().toISOString(),
      ttlMs: 86400000,
      models: {
        'nemotron-3-ultra-550b': {
          id: 'nemotron-3-ultra-550b',
          family: 'nemotron',
          specializations: ['coding', 'reasoning'],
          benchmarkScore: 95,
          benchmarkedAt: new Date().toISOString(),
        },
        'qwen3.8-max': {
          id: 'qwen3.8-max',
          family: 'qwen',
          specializations: ['coding'],
          benchmarkScore: 92,
          benchmarkedAt: new Date().toISOString(),
        },
      },
    });
    fs.mkdirSync(path.join(tmp, 'tmp'), { recursive: true });
    let callN = 0;
    const liveCriticFailFetch = async (url) => {
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 },
              { id: 'qwen3.8-max', available: true, execution_status: 'ready', context_window: 131072 },
            ],
          }),
          { status: 200 },
        );
      }
      callN += 1;
      if (callN === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '```json\n{"findings":[{"category":"deterministic","title":"test: add coverage","problem":"p","evidence":"e"}]}\n```',
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('critic down', { status: 500 });
    };

    const criticBlocked = await scoutRepository({
      config: TEST_CFG,
      repoCfg: {
        repo: 'qiezixin-peng/OmniSearch',
        shortName: 'OmniSearch',
        defaultBranch: 'main',
        autonomyMode: 'sandbox',
        sandboxBranch: 'ai/dev',
        proactiveScout: true,
        canDevelop: true,
        canPush: true,
      },
      dirs,
      dryRun: false,
      force: true,
      fetchFn: liveCriticFailFetch,
      ensureSandboxBranchFn: () => ({ ok: true, sandboxBranch: 'ai/dev', created: false }),
      collectSignalsFn: () => ({ files: ['a.py'], recentLog: 'abc', todos: [], readmeExcerpt: 'x', failedWorkflows: [], baseBranch: 'ai/dev' }),
      ghJsonFn: () => [],
      runCommandFn: () => ({ ok: true, stdout: '' }),
    });
    assert.equal(criticBlocked.skipped, true);
    assert.equal(criticBlocked.reason, 'critic_verification_unavailable');

    // Exploratory issue whose `gh issue edit --add-label status:triage` fails must go to Blocked, NEVER Todo
    let syncedStatus = null;
    const labelFailFetch = async (url) => {
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 },
              { id: 'qwen3.8-max', available: true, execution_status: 'ready', context_window: 131072 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n{"findings":[{"category":"exploratory","title":"feat: risky UX option","problem":"p","evidence":"e","optionA":"A","optionB":"B"}],"approvedFindings":[{"category":"exploratory","title":"feat: risky UX option","problem":"p","evidence":"e","optionA":"A","optionB":"B"}]}\n```',
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const triageFallback = await scoutRepository({
      config: TEST_CFG,
      repoCfg: {
        repo: 'qiezixin-peng/OmniSearch',
        shortName: 'OmniSearch',
        defaultBranch: 'main',
        autonomyMode: 'sandbox',
        sandboxBranch: 'ai/dev',
        proactiveScout: true,
        canDevelop: true,
        canPush: true,
      },
      dirs,
      dryRun: false,
      force: true,
      boardMeta: {
        id: 'PROJ_1',
        fieldsByName: new Map([
          [
            'Status',
            {
              id: 'F_STATUS',
              name: 'Status',
              optionsByName: new Map([
                ['Todo', { id: 'OPT_TODO' }],
                ['Blocked', { id: 'OPT_BLOCKED' }],
              ]),
            },
          ],
        ]),
        itemsByContentId: new Map(),
        runGraphqlFn: (_query, vars) => {
          const optId = vars?.input?.value?.singleSelectOptionId;
          if (optId === 'OPT_BLOCKED') syncedStatus = 'Blocked';
          if (optId === 'OPT_TODO') syncedStatus = 'Todo';
          return { addProjectV2ItemById: { item: { id: 'IT_9' } } };
        },
      },
      fetchFn: labelFailFetch,
      ensureSandboxBranchFn: () => ({ ok: true, sandboxBranch: 'ai/dev', created: false }),
      collectSignalsFn: () => ({ files: ['a.py'], recentLog: 'abc', todos: [], readmeExcerpt: 'x', failedWorkflows: [], baseBranch: 'ai/dev' }),
      ghJsonFn: (args) => (args[1] === 'view' ? { number: 77, id: 'IS_77' } : []),
      runCommandFn: (bin, args) => {
        if (bin === 'gh' && args[0] === 'issue' && args[1] === 'edit' && args.includes('status:triage')) {
          return { ok: false, stderr: 'label missing' };
        }
        return { ok: true, stdout: 'https://github.com/qiezixin-peng/OmniSearch/issues/77\n' };
      },
    });
    assert.equal(triageFallback.createdCount, 1);
    assert.equal(syncedStatus, 'Blocked');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureIssueLabelsVerified creates missing ai:scout/scout:proposal labels via gh label create and strips status:triage for deterministic findings', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-labels-'));
  const dirs = { state: tmp, tmp: path.join(tmp, 'tmp'), worktrees: path.join(tmp, 'wt') };
  const boardPath = path.join(tmp, 'model-leaderboard.json');
  try {
    saveLeaderboard(boardPath, {
      updatedAt: new Date().toISOString(),
      ttlMs: 86400000,
      models: {
        'nemotron-3-ultra-550b': { id: 'nemotron-3-ultra-550b', family: 'nemotron', specializations: ['coding'], benchmarkScore: 95, benchmarkedAt: new Date().toISOString() },
        'qwen3.8-max': { id: 'qwen3.8-max', family: 'qwen', specializations: ['coding'], benchmarkScore: 92, benchmarkedAt: new Date().toISOString() },
      },
    });
    const fetchStub = async (url) => {
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'nemotron-3-ultra-550b', available: true, execution_status: 'ready', context_window: 800000 },
              { id: 'qwen3.8-max', available: true, execution_status: 'ready', context_window: 131072 },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n{"findings":[{"category":"deterministic","title":"test: add coverage","problem":"p","evidence":"e"},{"category":"exploratory","title":"feat: explore","problem":"p2","evidence":"e2","optionA":"A","optionB":"B"}],"approvedFindings":[{"category":"deterministic","title":"test: add coverage","problem":"p","evidence":"e"},{"category":"exploratory","title":"feat: explore","problem":"p2","evidence":"e2","optionA":"A","optionB":"B"}]}\n```',
              },
            },
          ],
        }),
        { status: 200 },
      );
    };

    const cmds = [];
    const res = await scoutRepository({
      config: TEST_CFG,
      repoCfg: { repo: 'qiezixin-peng/OmniSearch', shortName: 'OmniSearch', defaultBranch: 'main', autonomyMode: 'sandbox', sandboxBranch: 'ai/dev', proactiveScout: true, canDevelop: true, canPush: true },
      dirs,
      dryRun: false,
      force: true,
      boardMeta: {
        id: 'PROJ_1',
        fieldsByName: new Map(),
        itemsByContentId: new Map(),
        runGraphqlFn: () => ({ addProjectV2ItemById: { item: { id: 'IT_91' } } }),
      },
      fetchFn: fetchStub,
      ensureSandboxBranchFn: () => ({ ok: true, sandboxBranch: 'ai/dev', created: false }),
      collectSignalsFn: () => ({ files: ['a.py'], recentLog: 'abc', todos: [], readmeExcerpt: 'x', failedWorkflows: [], baseBranch: 'ai/dev' }),
      ghJsonFn: (args) => (args[1] === 'view' ? { number: 91, id: 'IS_91' } : []),
      runCommandFn: (bin, args) => {
        cmds.push([bin, ...args]);
        return { ok: true, stdout: 'https://github.com/qiezixin-peng/OmniSearch/issues/91\n' };
      },
    });
    assert.equal(res.createdCount, 2);
    const labelCreates = cmds.filter((c) => c[0] === 'gh' && c[1] === 'label' && c[2] === 'create').map((c) => c[3]);
    assert.ok(labelCreates.includes('ai:scout'));
    assert.ok(labelCreates.includes('status:triage'));
    assert.ok(labelCreates.includes('scout:proposal'));
    assert.equal(
      cmds.some((c) => c[0] === 'gh' && c[1] === 'issue' && c[2] === 'edit' && c.includes('--remove-label') && c.includes('status:triage')),
      true,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
