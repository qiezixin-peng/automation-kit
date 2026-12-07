import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  hashDraftCard,
  resolveDraftTargetRepo,
  runAutopilotOnce,
  selectActionableProjectItems,
} from '../project-autopilot.mjs';

const REPOS = [
  { repo: 'qiezixin-peng/fanqie-collector', shortName: 'fanqie-collector', owner: 'qiezixin-peng', canDevelop: true, canPush: true, hasIssues: true, isArchived: false, aliases: ['番茄采集'] },
  { repo: 'GeojoL/ArtCooker', shortName: 'ArtCooker', owner: 'GeojoL', canDevelop: true, canPush: true, hasIssues: false, isCollaborator: true, useIsolatedClone: true, isArchived: false },
  { repo: 'GeojoL/tme-pub', shortName: 'tme-pub', owner: 'GeojoL', canDevelop: true, canPush: true, hasIssues: true, isCollaborator: true, useIsolatedClone: true, isArchived: false },
  { repo: 'qiezixin-peng/tme-pub', shortName: 'tme-pub', owner: 'qiezixin-peng', canDevelop: true, canPush: true, hasIssues: false, isArchived: false },
  { repo: 'qiezixin-peng/ops-hub', shortName: 'ops-hub', owner: 'qiezixin-peng', canDevelop: true, canPush: true, hasIssues: true, isArchived: false },
];

const CONFIG = {
  allowedActor: 'qiezixin-peng',
  project: { owner: 'qiezixin-peng', number: 1 },
  repos: [
    { repo: 'GeojoL/tme-pub', enabled: true, useIsolatedClone: true },
  ],
  providers: {
    freellmapi: { enabled: true, baseUrl: 'http://127.0.0.1:31415/v1', apiKey: 'sk-test' },
  },
};

test('resolveDraftTargetRepo resolves [repo], #repo, collision preferences, full slug, and council fallback', async () => {
  const bracket = await resolveDraftTargetRepo({ title: '[ArtCooker] 支持导出歌单报告 ui 优化', body: 'Check api endpoint' }, [
    ...REPOS,
    { repo: 'qiezixin-peng/ui', shortName: 'ui', owner: 'qiezixin-peng', canDevelop: true, canPush: true, hasIssues: true, isArchived: false },
  ], CONFIG);
  assert.equal(bracket.ok, true);
  assert.equal(bracket.repoCfg.repo, 'GeojoL/ArtCooker');

  const hashTag = await resolveDraftTargetRepo({ title: '#fanqie-collector 给 CLI 加 --verbose', body: '' }, REPOS, CONFIG);
  assert.equal(hashTag.ok, true);
  assert.equal(hashTag.repoCfg.repo, 'qiezixin-peng/fanqie-collector');

  // When tme-pub collides, prefers explicit config.repos entry (GeojoL/tme-pub) unless owner slug given
  const collisionPreferred = await resolveDraftTargetRepo({ title: '[tme-pub] 优化发布失败重试', body: '' }, REPOS, CONFIG);
  assert.equal(collisionPreferred.ok, true);
  assert.equal(collisionPreferred.repoCfg.repo, 'GeojoL/tme-pub');

  const explicitSlug = await resolveDraftTargetRepo({ title: '给 qiezixin-peng/tme-pub 增加健康检查', body: '' }, REPOS, CONFIG);
  assert.equal(explicitSlug.ok, true);
  assert.equal(explicitSlug.repoCfg.repo, 'qiezixin-peng/tme-pub');

  const councilInferred = await resolveDraftTargetRepo(
    { title: '修复未识别前缀的想法', body: '' },
    REPOS,
    CONFIG,
    { councilFn: async () => ({ ok: true, verdict: { repo: 'qiezixin-peng/ops-hub', confidence: 'high', reason: 'ops' } }) },
  );
  assert.equal(councilInferred.ok, true);
  assert.equal(councilInferred.matchedBy, 'council');
  assert.equal(councilInferred.repoCfg.repo, 'qiezixin-peng/ops-hub');

  const unresolved = await resolveDraftTargetRepo(
    { title: '随便想想', body: '' },
    REPOS,
    CONFIG,
    { councilFn: async () => ({ ok: true, verdict: { repo: null, confidence: 'low' } }) },
  );
  assert.equal(unresolved.ok, false);
});

test('selectActionableProjectItems filters actors/labels/ops-hub-triage and detects Blocked comment/edit resumes', () => {
  const blockedHash = hashDraftCard('[ArtCooker] Add export', 'Initial prompt\n\n---\n<!-- autopilot-status -->\nwaiting');
  const projectMeta = {
    items: [
      // Should SKIP: ops-hub #1 with status:triage
      {
        id: 'IT_OPS_1',
        itemType: 'ISSUE',
        repo: 'qiezixin-peng/ops-hub',
        number: 1,
        state: 'OPEN',
        authorLogin: 'qiezixin-peng',
        currentStatus: 'Todo',
        labels: ['status:triage', 'repo:ArtCooker'],
      },
      // Should SKIP: external author
      {
        id: 'IT_EXT',
        itemType: 'ISSUE',
        repo: 'GeojoL/sonarkit',
        number: 2,
        state: 'OPEN',
        authorLogin: 'GeojoL',
        currentStatus: 'Todo',
        labels: [],
      },
      // Should SKIP: T3 synced board card
      {
        id: 'IT_T3',
        itemType: 'DRAFT_ISSUE',
        creatorLogin: 'qiezixin-peng',
        currentStatus: 'Todo',
        title: '[T3] Demo',
        body: 'info\n<!-- t3-thread:123 -->',
      },
      // Should SKIP: unmatched unknown repo in Todo so it cannot starve valid items
      {
        id: 'IT_UNKNOWN_REPO',
        itemType: 'ISSUE',
        repo: 'someone/archived-external-repo',
        number: 77,
        state: 'OPEN',
        authorLogin: 'qiezixin-peng',
        currentStatus: 'Todo',
        title: 'Do not starve queue',
        labels: [],
      },
      // Should PICKUP: clean zero-label Todo Issue created via Project #1 bottom bar
      {
        id: 'IT_NEW_ISSUE',
        itemType: 'ISSUE',
        repo: 'qiezixin-peng/fanqie-collector',
        number: 12,
        state: 'OPEN',
        authorLogin: 'qiezixin-peng',
        currentStatus: 'Todo',
        title: '支持导出 CSV',
        labels: [],
      },
      // Should RESUME: Blocked Issue with fresh human comment after blockedAt
      {
        id: 'IT_BLOCKED_ISSUE',
        itemType: 'ISSUE',
        repo: 'qiezixin-peng/fanqie-collector',
        number: 10,
        state: 'OPEN',
        authorLogin: 'qiezixin-peng',
        currentStatus: 'Blocked',
        title: 'Clarify format',
        labels: ['status:blocked'],
      },
      // Should RESUME: Blocked Draft Issue whose body was edited by creator
      {
        id: 'IT_BLOCKED_DRAFT',
        itemType: 'DRAFT_ISSUE',
        draftIssueId: 'DI_2',
        creatorLogin: 'qiezixin-peng',
        currentStatus: 'Blocked',
        title: '[ArtCooker] Add export',
        body: 'Initial prompt\n补充：导出 CSV 即可\n\n---\n<!-- autopilot-status -->\nwaiting',
      },
    ],
  };

  const autopilotState = {
    items: {
      IT_BLOCKED_ISSUE: { stage: 'blocked', blockedAt: '2026-12-02T09:00:00Z', blockedCommentWatermarkId: 100 },
      IT_BLOCKED_DRAFT: { stage: 'blocked', blockedAt: '2026-12-02T09:00:00Z', blockedBodyHash: blockedHash },
    },
  };

  const { resumes, todos } = selectActionableProjectItems(projectMeta, {
    config: CONFIG,
    discoveredRepos: REPOS,
    autopilotState,
    fetchCommentsFn: () => [
      { id: 101, user: { login: 'qiezixin-peng' }, body: '<!-- autopilot-bot -->\n⚠️ AI 自动化流水线在阶段卡住', created_at: '2026-12-02T09:01:00Z' },
      { id: 102, user: { login: 'qiezixin-peng' }, body: '在 automation-kit 里按 CSV 格式输出', created_at: '2026-12-02T09:10:00Z' },
    ],
  });

  assert.deepEqual(
    resumes.map((r) => [r.item.id, r.clarification]),
    [
      ['IT_BLOCKED_ISSUE', '在 automation-kit 里按 CSV 格式输出'],
      ['IT_BLOCKED_DRAFT', 'Initial prompt\n补充：导出 CSV 即可'],
    ],
  );
  assert.deepEqual(
    todos.map((t) => t.item.id),
    ['IT_NEW_ISSUE'],
  );
});

test('runAutopilotOnce converts Draft for issue-enabled repo, keeps Draft for hasIssues=false repo, and enforces lock', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-run-'));
  const calls = [];
  const projectMeta = {
    id: 'PROJ_1',
    url: 'https://github.com/users/qiezixin-peng/projects/1',
    items: [
      {
        id: 'IT_CONVERT',
        itemType: 'DRAFT_ISSUE',
        draftIssueId: 'DI_1',
        creatorLogin: 'qiezixin-peng',
        currentStatus: 'Todo',
        title: '[fanqie-collector] 新增统计耗时',
        body: '在命令行结束时打印耗时',
      },
      {
        id: 'IT_ART',
        itemType: 'DRAFT_ISSUE',
        draftIssueId: 'DI_2',
        creatorLogin: 'qiezixin-peng',
        currentStatus: 'Todo',
        title: '[ArtCooker] 页面加快捷键提示',
        body: '底栏加 Ctrl+K 提示',
      },
    ],
    itemsByContentId: new Map(),
  };

  try {
    const res = await runAutopilotOnce(CONFIG, {
      baseDir: tmp,
      maxItems: 2,
      discoverReposFn: async () => ({ repos: REPOS }),
      syncProjectFn: async () => ({ syncedCount: 0 }),
      loadProjectMetaFn: () => projectMeta,
      ensureFreeLlmHealthFn: async () => ({ ok: true, startedNow: false, modelCount: 2, error: null }),
      runMicroBenchmarkFn: async () => ({ ok: true, tested: [] }),
      scanBabysitFn: () => [],
      runScoutFn: async () => ({ ok: true, ran: 0, results: [] }),
      convertDraftFn: ({ itemId, repoSlug }) => {
        calls.push({ op: 'convert', itemId, repoSlug });
        return { itemId, issueId: 'IS_55', number: 55, url: 'https://github.com/qiezixin-peng/fanqie-collector/issues/55' };
      },
      setProjectFieldsFn: (args) => calls.push({ op: 'setFields', itemId: args.itemId, status: args.statusName }),
      updateDraftFn: (args) => calls.push({ op: 'updateDraft', itemId: args.itemId, status: args.statusName }),
      runIdeaPipelineFn: async ({ ideaRecord, lockAlreadyHeld }) => {
        calls.push({
          op: 'pipeline',
          repo: ideaRecord.repo,
          issueNumber: ideaRecord.issueNumber,
          draftIssueId: ideaRecord.draftIssueId,
          lockAlreadyHeld,
        });
        return {
          ...ideaRecord,
          stage: 'pr_ready',
          prUrl: `https://github.com/${ideaRecord.repo}/pull/100`,
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.processed.length, 2);
    assert.deepEqual(calls, [
      { op: 'convert', itemId: 'IT_CONVERT', repoSlug: 'qiezixin-peng/fanqie-collector' },
      { op: 'setFields', itemId: 'IT_CONVERT', status: 'In Progress' },
      { op: 'pipeline', repo: 'qiezixin-peng/fanqie-collector', issueNumber: 55, draftIssueId: null, lockAlreadyHeld: true },
      { op: 'updateDraft', itemId: 'IT_ART', status: 'In Progress' },
      { op: 'pipeline', repo: 'GeojoL/ArtCooker', issueNumber: null, draftIssueId: 'DI_2', lockAlreadyHeld: true },
    ]);

    const savedState = JSON.parse(fs.readFileSync(path.join(tmp, '.state', 'autopilot-state.json'), 'utf8'));
    assert.equal(savedState.items.IT_CONVERT.stage, 'pr_ready');
    assert.equal(savedState.items.IT_ART.stage, 'pr_ready');

    const now = new Date();
    const stamp = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('');
    const logLines = fs
      .readFileSync(path.join(tmp, '.state', 'logs', `autopilot-${stamp}.jsonl`), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(logLines.length, 1);
    assert.equal(logLines[0].status, 'completed');
    assert.equal(logLines[0].processedCount, 2);

    // Idle tick triggers PR babysitter & round-robin proactive scout
    let scoutCalled = 0;
    let bsCalled = 0;
    const idleRes = await runAutopilotOnce(CONFIG, {
      baseDir: tmp,
      maxItems: 2,
      discoverReposFn: async () => ({ repos: REPOS }),
      syncProjectFn: async () => ({ syncedCount: 0 }),
      loadProjectMetaFn: () => ({ id: 'PROJ_1', url: 'https://github.com/users/qiezixin-peng/projects/1', items: [], itemsByContentId: new Map() }),
      ensureFreeLlmHealthFn: async () => ({ ok: true, startedNow: false, modelCount: 3, error: null }),
      runMicroBenchmarkFn: async () => ({ ok: true, tested: [] }),
      scanBabysitFn: () => {
        bsCalled += 1;
        return [];
      },
      runScoutFn: async () => {
        scoutCalled += 1;
        return { ok: true, evaluated: 1, ran: 1, results: [] };
      },
    });
    assert.equal(idleRes.ok, true);
    assert.equal(bsCalled, 1);
    assert.equal(scoutCalled, 1);
    assert.equal(idleRes.freePoolHealth.ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T3 handoff-ready Draft cards are consumed on existing branch without duplicate Issues or double runs, and notify on completion', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-t3-'));
  try {
    const metaPayload = Buffer.from(
      JSON.stringify({
        threadKey: 'env-mac:t-99',
        repo: 'qiezixin-peng/fanqie-collector',
        runId: 'run-mac-99',
        branchName: 'feat/mac-start',
        envLabel: 'workhorse-macpro',
      }),
      'utf8',
    ).toString('base64');

    const handoffCard = {
      id: 'IT_T3_READY',
      itemType: 'DRAFT_ISSUE',
      draftIssueId: 'DI_T3_READY',
      creatorLogin: 'qiezixin-peng',
      currentStatus: 'Todo',
      title: '[T3 · fanqie-collector] 继续补充 CLI 导出',
      body: `### 🎯 当前目标\n补充 JSON 导出\n### ✅ 已完成（请勿重复开发）\n- CLI 参数\n### 📋 待继续完成\n- [ ] 写入导出函数\n\n<!-- t3-thread:env-mac:t-99 -->\n<!-- t3-handoff:ready -->\n<!-- t3-handoff-meta:${metaPayload} -->`,
    };
    const displayOnlyT3Card = {
      id: 'IT_T3_DISPLAY',
      itemType: 'DRAFT_ISSUE',
      draftIssueId: 'DI_T3_DISPLAY',
      creatorLogin: 'qiezixin-peng',
      currentStatus: 'Todo',
      title: '[T3] 历史展示卡',
      body: '仅展示进度\n<!-- t3-thread:legacy-1 -->',
    };

    const projectMeta = {
      id: 'PROJ_1',
      url: 'https://github.com/users/qiezixin-peng/projects/1',
      items: [handoffCard, displayOnlyT3Card],
      itemsByContentId: new Map(),
    };

    const sel1 = selectActionableProjectItems(projectMeta, { config: CONFIG, discoveredRepos: REPOS });
    assert.deepEqual(
      sel1.todos.map((t) => t.item.id),
      ['IT_T3_READY'],
    );

    let convertCalls = 0;
    const notifications = [];
    const capturedRecords = [];

    const runRes = await runAutopilotOnce(CONFIG, {
      baseDir: tmp,
      maxItems: 2,
      discoverReposFn: async () => ({ repos: REPOS }),
      syncProjectFn: async () => ({ syncedCount: 0 }),
      loadProjectMetaFn: () => projectMeta,
      ensureFreeLlmHealthFn: async () => ({ ok: true, startedNow: false, modelCount: 2, error: null }),
      runMicroBenchmarkFn: async () => ({ ok: true, tested: [] }),
      scanBabysitFn: () => [],
      runScoutFn: async () => ({ ok: true, ran: 0, results: [] }),
      convertDraftFn: () => {
        convertCalls += 1;
        return {};
      },
      updateDraftFn: () => true,
      notifyFn: (_cfg, _stateDir, payload) => notifications.push(payload),
      runIdeaPipelineFn: async ({ ideaRecord }) => {
        capturedRecords.push(ideaRecord);
        return {
          ...ideaRecord,
          stage: 'sandbox_merged',
          prNumber: 77,
          prUrl: 'https://github.com/qiezixin-peng/fanqie-collector/pull/77',
          rollupPrUrl: 'https://github.com/qiezixin-peng/fanqie-collector/pull/80',
        };
      },
    });

    assert.equal(runRes.ok, true);
    assert.equal(convertCalls, 0);
    assert.equal(capturedRecords.length, 1);
    assert.equal(capturedRecords[0].issuesDisabled, true);
    assert.equal(capturedRecords[0].branchMode, 'stack');
    assert.equal(capturedRecords[0].targetBranch, 'feat/mac-start');
    assert.match(capturedRecords[0].clarification, /严禁重复开发已完成部分/);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].eventType, 'handoff_done');
    assert.equal(notifications[0].issueNumber, 77);

    // Same runId must NOT re-trigger even if item stays Todo on board briefly
    const savedState = JSON.parse(fs.readFileSync(path.join(tmp, '.state', 'autopilot-state.json'), 'utf8'));
    assert.equal(savedState.items.IT_T3_READY.t3HandoffThreadKey, 'env-mac:t-99');
    assert.equal(savedState.items.IT_T3_READY.t3HandoffRunId, 'run-mac-99');
    const sel2 = selectActionableProjectItems(projectMeta, {
      config: CONFIG,
      discoveredRepos: REPOS,
      autopilotState: savedState,
    });
    assert.equal(sel2.todos.length, 0);

    // Exploratory Issues labeled scout:proposal must remain skipped even if status:triage wasn't added
    const proposalMeta = {
      id: 'PROJ_1',
      url: 'https://github.com/users/qiezixin-peng/projects/1',
      items: [
        {
          id: 'IT_PROP',
          itemType: 'ISSUE',
          repo: 'qiezixin-peng/fanqie-collector',
          number: 99,
          state: 'OPEN',
          authorLogin: 'qiezixin-peng',
          currentStatus: 'Todo',
          labels: ['scout:proposal'],
          title: 'exploratory: rewrite config',
          body: 'Option A vs B',
        },
      ],
      itemsByContentId: new Map(),
    };
    const selProposal = selectActionableProjectItems(proposalMeta, { config: CONFIG, discoveredRepos: REPOS });
    assert.equal(selProposal.todos.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
