import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_HANDOFF_IDLE_MS,
  buildThreadKey,
  deriveT3CardStatus,
  deriveT3HandoffDecision,
  extractRepoForT3Thread,
  isHandoffReadyT3Card,
  parseT3HandoffMeta,
  selectSyncableT3Threads,
  syncT3ThreadsToProject,
} from '../t3-board-sync.mjs';
import { loadActiveDevRepos } from '../repo-discovery.mjs';

const NOW_MS = Date.parse('2026-12-02T10:00:00Z');

test('extractRepoForT3Thread resolves repo via PR, project repositoryIdentity, workspaceRoot, and title', () => {
  const discoveredRepos = [
    { repo: 'qiezixin-peng/fanqie-collector', shortName: 'fanqie-collector', localPath: 'D:\\三喜\\fanqie-collector' },
    { repo: 'qiezixin-peng/OmniSearch', shortName: 'OmniSearch', localPath: 'D:\\三喜\\Agent项目\\OmniSearch' },
  ];
  const projectsById = new Map([
    [
      'p-omni',
      {
        id: 'p-omni',
        title: 'OmniSearch',
        workspaceRoot: 'D:\\三喜\\Agent项目\\OmniSearch',
        repositoryIdentity: { origin: { displayName: 'qiezixin-peng/OmniSearch' } },
      },
    ],
    [
      'p-sanxi',
      {
        id: 'p-sanxi',
        title: '三喜',
        workspaceRoot: 'D:\\三喜',
        repositoryIdentity: null,
      },
    ],
  ]);

  assert.equal(
    extractRepoForT3Thread({ pullRequests: [{ state: 'open', repository: 'GeojoL/tme-pub' }], title: 'x' }, projectsById, discoveredRepos),
    'GeojoL/tme-pub',
  );
  assert.equal(
    extractRepoForT3Thread({ projectId: 'p-omni', title: 'Add PDF OCR cache' }, projectsById, discoveredRepos),
    'qiezixin-peng/OmniSearch',
  );
  assert.equal(
    extractRepoForT3Thread({ projectId: 'p-sanxi', title: '修复 fanqie-collector 问题' }, projectsById, discoveredRepos),
    'qiezixin-peng/fanqie-collector',
  );
});

test('deriveT3CardStatus and selectSyncableT3Threads filter noise and map active threads accurately', () => {
  const projectsById = new Map([
    ['p-scratch', { id: 'p-scratch', title: 'No project', workspaceRoot: 'C:\\Users\\admin\\.t3\\scratch' }],
    ['p-omni', { id: 'p-omni', title: 'OmniSearch', workspaceRoot: 'D:\\三喜\\Agent项目\\OmniSearch', repositoryIdentity: { displayName: 'qiezixin-peng/OmniSearch' } }],
  ]);

  assert.equal(deriveT3CardStatus({ status: 'running' }, { nowMs: NOW_MS }), 'In Progress');
  assert.equal(deriveT3CardStatus({ status: 'waiting' }, { nowMs: NOW_MS }), 'In Progress');
  assert.equal(deriveT3CardStatus({ status: 'failed' }, { nowMs: NOW_MS }), 'Blocked');
  assert.equal(deriveT3CardStatus({ status: 'completed', openPullRequestCount: 1 }, { nowMs: NOW_MS }), 'Waiting Review');
  assert.equal(deriveT3CardStatus({ status: 'completed', settled: true }, { nowMs: NOW_MS }), 'Done');
  assert.equal(
    deriveT3CardStatus({ status: 'completed', updatedAt: '2026-12-02T08:00:00Z' }, { nowMs: NOW_MS }),
    'Done',
  );
  assert.equal(
    deriveT3CardStatus({ status: 'completed', updatedAt: '2026-11-20T08:00:00Z' }, { nowMs: NOW_MS }),
    null,
  );

  const threads = [
    // Excluded: subagent
    { threadId: 't-sub', parentThreadId: 't-parent', projectId: 'p-omni', status: 'running', title: 'subagent' },
    // Excluded: scheduled download monitor
    { threadId: 't-cron', creationSource: 'scheduled', projectId: 'p-scratch', status: 'running', title: '监控 E:\\RuTracker qBittorrent' },
    // Excluded: scratch non-code task without repo/PR
    { threadId: 't-dl', projectId: 'p-scratch', status: 'running', title: '下载弦乐音源与古典录音', openPullRequestCount: 0 },
    // Included: active code project task
    { threadId: 't-code', projectId: 'p-omni', status: 'running', title: '优化全文索引性能', updatedAt: '2026-12-02T09:50:00Z' },
    // Included: scratch thread WITH open PR
    { threadId: 't-pr', projectId: 'p-scratch', status: 'waiting', title: '修复 PR', openPullRequestCount: 1, pullRequests: [{ state: 'open', repository: 'GeojoL/tme-pub' }] },
  ];

  const picked = selectSyncableT3Threads(threads, { projectsById, nowMs: NOW_MS });
  assert.deepEqual(
    picked.map((x) => [x.thread.threadId, x.status]),
    [
      ['t-code', 'In Progress'],
      ['t-pr', 'In Progress'],
    ],
  );
});

test('syncT3ThreadsToProject creates, updates, archives settled threads, and syncs open PRs', async () => {
  const calls = [];
  const projectMeta = {
    id: 'PROJ_1',
    url: 'https://github.com/users/qiezixin-peng/projects/1',
    items: [
      {
        id: 'ITEM_OLD',
        itemType: 'DRAFT_ISSUE',
        draftIssueId: 'DRAFT_OLD',
        isArchived: false,
        title: '[T3 · OmniSearch] Old Task',
        body: 'old <!-- t3-thread:t-settled -->',
        currentStatus: 'In Progress',
      },
      {
        id: 'ITEM_REOPENED',
        itemType: 'DRAFT_ISSUE',
        draftIssueId: 'DRAFT_REOPENED',
        isArchived: true,
        title: '[T3 · OmniSearch] Reopened',
        body: 'old <!-- t3-thread:t-reopen -->',
        currentStatus: 'Done',
      },
    ],
    itemsByContentId: new Map(),
  };

  const mockOps = {
    loadProjectMetadata: () => projectMeta,
    addProjectDraftIssue: (args) => {
      calls.push({ op: 'addDraft', title: args.title, statusName: args.statusName });
      return { itemId: 'ITEM_NEW', draftIssueId: 'DRAFT_NEW' };
    },
    updateProjectDraftIssue: (args) => {
      calls.push({ op: 'updateDraft', itemId: args.itemId, statusName: args.statusName });
      return true;
    },
    archiveProjectItem: (args) => {
      calls.push({ op: 'archive', itemId: args.itemId });
      return true;
    },
    unarchiveProjectItem: (args) => {
      calls.push({ op: 'unarchive', itemId: args.itemId });
      return true;
    },
    syncItemToProject: (args) => {
      calls.push({ op: 'syncPr', contentNodeId: args.contentNodeId, statusName: args.statusName });
      return 'ITEM_PR';
    },
    resolvePrNodeId: () => ({ id: 'PR_NODE_2', state: 'OPEN', isDraft: false }),
  };

  const projects = [
    {
      id: 'p-omni',
      title: 'OmniSearch',
      workspaceRoot: 'D:\\三喜\\Agent项目\\OmniSearch',
      repositoryIdentity: { origin: { displayName: 'qiezixin-peng/OmniSearch' } },
    },
  ];
  const threads = [
    {
      threadId: 't-new',
      projectId: 'p-omni',
      title: '实现异步批处理',
      status: 'running',
      model: 'gemini-pro',
      providerInstanceId: 'antigravity',
      updatedAt: '2026-12-02T09:59:00Z',
      openPullRequestCount: 1,
      pullRequests: [{ number: 2, state: 'open', repository: 'qiezixin-peng/OmniSearch', url: 'https://github.com/qiezixin-peng/OmniSearch/pull/2' }],
    },
    {
      threadId: 't-settled',
      projectId: 'p-omni',
      title: 'Old Task',
      status: 'completed',
      settled: true,
      updatedAt: '2026-12-02T09:50:00Z',
    },
    {
      threadId: 't-reopen',
      projectId: 'p-omni',
      title: 'Reopened',
      status: 'running',
      settled: false,
      updatedAt: '2026-12-02T09:58:00Z',
    },
  ];

  const summary = await syncT3ThreadsToProject({
    config: { allowedActor: 'qiezixin-peng', project: { owner: 'qiezixin-peng', number: 1 } },
    threads,
    projects,
    discoveredRepos: [{ repo: 'qiezixin-peng/OmniSearch', shortName: 'OmniSearch', stage: 'dev' }],
    projectOps: mockOps,
    nowMs: NOW_MS,
  });

  assert.equal(summary.createdCount, 1);
  assert.equal(summary.updatedCount, 2);
  assert.equal(summary.archivedCount, 1);
  assert.equal(summary.syncedPrCount, 1);
  assert.equal(calls.some((c) => c.op === 'addDraft' && c.statusName === 'In Progress'), true);
  assert.equal(calls.some((c) => c.op === 'unarchive' && c.itemId === 'ITEM_REOPENED'), true);
  assert.equal(calls.some((c) => c.op === 'updateDraft' && c.itemId === 'ITEM_OLD' && c.statusName === 'Done'), true);
  assert.equal(calls.some((c) => c.op === 'archive' && c.itemId === 'ITEM_OLD'), true);
  assert.equal(calls.some((c) => c.op === 'syncPr' && c.contentNodeId === 'PR_NODE_2' && c.statusName === 'Waiting Review'), true);
});

test('cross-device T3 handoff decision, secret redaction, 20m grace, unpushed block, historical cutoff, and active-dev promotion work safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-handoff-'));
  const tNow = Date.parse('2026-12-07T09:00:00Z');
  const enabledSince = '2026-12-07T08:00:00Z';
  const enabledSinceMs = Date.parse(enabledSince);
  try {
    // 1. Grace window (< 20m idle) keeps In Progress
    const graceDec = deriveT3HandoffDecision({
      thread: { threadId: 't-grace', environmentId: 'mac1', status: 'completed', latestRunId: 'r1', updatedAt: new Date(tNow - 5 * 60_000).toISOString() },
      matchedRepo: 'qiezixin-peng/new-app',
      assessment: { goalCompleted: false, remainingTasks: ['finish cli'], hasUnpushedLocalWork: false },
      handoffEnabledSinceMs: enabledSinceMs,
      nowMs: tNow,
      idleMs: DEFAULT_HANDOFF_IDLE_MS,
    });
    assert.equal(graceDec.mode, 'grace_wait');
    assert.equal(graceDec.status, 'In Progress');
    assert.equal(graceDec.activeDev, true);

    // 2. Idle >= 20m with remaining tasks & clean push triggers handoff_ready -> Todo
    const readyDec = deriveT3HandoffDecision({
      thread: { threadId: 't-ready', environmentId: 'mac1', status: 'completed', latestRunId: 'r2', updatedAt: new Date(tNow - 25 * 60_000).toISOString() },
      matchedRepo: 'qiezixin-peng/new-app',
      assessment: { goalCompleted: false, remainingTasks: ['finish cli'], hasUnpushedLocalWork: false },
      handoffEnabledSinceMs: enabledSinceMs,
      nowMs: tNow,
    });
    assert.equal(readyDec.mode, 'handoff_ready');
    assert.equal(readyDec.status, 'Todo');
    assert.equal(readyDec.handoffMarker, 'ready');

    // 3. Same runId already claimed by autopilot preserves existing autopilot status
    const ownedDec = deriveT3HandoffDecision({
      thread: { threadId: 't-ready', environmentId: 'mac1', status: 'completed', latestRunId: 'r2', updatedAt: new Date(tNow - 25 * 60_000).toISOString() },
      matchedRepo: 'qiezixin-peng/new-app',
      assessment: { goalCompleted: false, remainingTasks: ['finish cli'] },
      handoffEnabledSinceMs: enabledSinceMs,
      autopilotHandled: { t3HandoffRunId: 'r2', stage: 'pr_ready' },
      nowMs: tNow,
    });
    assert.equal(ownedDec.mode, 'autopilot_owned');
    assert.equal(ownedDec.preserveExistingCard, true);

    // 4. Historical pre-cutoff thread stays read-only (never takes over)
    const oldDec = deriveT3HandoffDecision({
      thread: { threadId: 't-old', status: 'completed', latestRunId: 'r0', updatedAt: '2026-12-07T07:00:00Z' },
      matchedRepo: 'qiezixin-peng/old-app',
      assessment: { goalCompleted: false, remainingTasks: ['old pending'] },
      handoffEnabledSinceMs: enabledSinceMs,
      nowMs: tNow,
    });
    assert.equal(oldDec.mode, 'historical_readonly');

    // 5. Full syncT3ThreadsToProject test across ready + unpushed + completed + historical cards
    const added = [];
    const notified = [];
    const mockOps = {
      loadProjectMetadata: () => ({
        id: 'PROJ_1',
        url: 'https://github.com/users/qiezixin-peng/projects/1',
        items: [],
        itemsByContentId: new Map(),
      }),
      addProjectDraftIssue: (args) => {
        added.push(args);
        return { itemId: `IT_${added.length}`, draftIssueId: `DI_${added.length}` };
      },
      updateProjectDraftIssue: () => true,
      archiveProjectItem: () => true,
      unarchiveProjectItem: () => true,
      syncItemToProject: () => 'IT_PR',
    };

    const macThreads = [
      {
        threadId: 't-mac-ready',
        environmentId: 'env-macpro',
        projectId: 'p-mac',
        title: '开发跨平台采集 CLI',
        status: 'completed',
        latestRunId: 'run-mac-2',
        updatedAt: new Date(tNow - 30 * 60_000).toISOString(),
      },
      {
        threadId: 't-mac-unpushed',
        environmentId: 'env-macpro',
        projectId: 'p-mac2',
        title: '重构导出器',
        status: 'interrupted',
        latestRunId: 'run-mac-3',
        updatedAt: new Date(tNow - 35 * 60_000).toISOString(),
      },
      {
        threadId: 't-local-done',
        projectId: 'p-omni',
        title: '修完文档',
        status: 'completed',
        latestRunId: 'run-local-1',
        updatedAt: new Date(tNow - 40 * 60_000).toISOString(),
      },
    ];
    const projects = [
      { id: 'p-mac', environmentId: 'env-macpro', title: 'new-cli', workspaceRoot: '/home/tyrion/agents/new-cli', repositoryIdentity: null },
      { id: 'p-mac2', environmentId: 'env-macpro', title: 'OmniSearch', workspaceRoot: '/home/tyrion/OmniSearch', repositoryIdentity: { origin: { displayName: 'qiezixin-peng/OmniSearch' } } },
      { id: 'p-omni', title: 'OmniSearch', workspaceRoot: 'D:\\三喜\\Agent项目\\OmniSearch', repositoryIdentity: { origin: { displayName: 'qiezixin-peng/OmniSearch' } } },
    ];
    const goalAssessments = {
      'env-macpro:t-mac-ready': {
        repo: 'qiezixin-peng/new-cli',
        envLabel: 'workhorse-macpro',
        branchName: 'feat/cli-init',
        goalSummary: '构建跨平台采集 CLI（token ghp_secret1234567890abcd）',
        completedSummary: ['已完成项目脚手架与参数解析'],
        remainingTasks: ['补充导出口子命令与测试'],
        goalCompleted: false,
        hasUnpushedLocalWork: false,
      },
      'env-macpro:t-mac-unpushed': {
        envLabel: 'workhorse-macpro',
        branchName: 'feat/exporter',
        goalSummary: '重构导出器',
        completedSummary: ['拆分接口'],
        remainingTasks: ['完成 CSV 导出'],
        goalCompleted: false,
        hasUnpushedLocalWork: true,
      },
      't-local-done': {
        goalCompleted: true,
        goalSummary: '更新 README',
        completedSummary: ['全部更新完毕'],
        remainingTasks: [],
        hasUnpushedLocalWork: false,
      },
    };

    const res = await syncT3ThreadsToProject({
      config: { allowedActor: 'qiezixin-peng', project: { owner: 'qiezixin-peng', number: 1 } },
      threads: macThreads,
      projects,
      discoveredRepos: [
        { repo: 'qiezixin-peng/OmniSearch', shortName: 'OmniSearch', defaultBranch: 'main', stage: 'maintenance' },
      ],
      environments: [{ environmentId: 'env-macpro', label: 'workhorse-macpro' }],
      goalAssessments,
      handoffEnabledSince: enabledSince,
      stateDir: tmp,
      projectOps: mockOps,
      nowMs: tNow,
      notifyFn: (_cfg, _dir, payload) => notified.push(payload),
    });

    assert.equal(res.createdCount, 3);
    assert.equal(res.handoffReadyCount, 1);
    assert.equal(res.activeDevChanged, true);

    const readyCard = added.find((c) => c.statusName === 'Todo');
    assert.ok(readyCard);
    assert.equal(readyCard.stageName, '开发中');
    assert.equal(isHandoffReadyT3Card(readyCard.body), true);
    assert.doesNotMatch(readyCard.body, /ghp_secret/);
    assert.match(readyCard.body, /\*\*\*REDACTED\*\*\*/);
    const parsedMeta = parseT3HandoffMeta(readyCard.body);
    assert.equal(parsedMeta.threadKey, buildThreadKey(macThreads[0]));
    assert.equal(parsedMeta.repo, 'qiezixin-peng/new-cli');
    assert.equal(parsedMeta.branchName, 'feat/cli-init');
    assert.equal(parsedMeta.runId, 'run-mac-2');

    const unpushedCard = added.find((c) => c.statusName === 'Blocked');
    assert.ok(unpushedCard);
    assert.match(unpushedCard.body, /t3-handoff:unpushed/);
    assert.equal(notified.length, 1);

    const activeDev = loadActiveDevRepos(path.join(tmp, 'active-dev-repos.json'));
    assert.ok(activeDev.repos['qiezixin-peng/new-cli']);
    assert.ok(activeDev.repos['qiezixin-peng/omnisearch']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
