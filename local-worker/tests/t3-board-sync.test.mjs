import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveT3CardStatus,
  extractRepoForT3Thread,
  selectSyncableT3Threads,
  syncT3ThreadsToProject,
} from '../t3-board-sync.mjs';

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
