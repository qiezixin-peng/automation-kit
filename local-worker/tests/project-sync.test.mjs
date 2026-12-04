import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addProjectDraftIssue,
  archiveProjectItem,
  convertDraftItemToRepoIssue,
  deriveProjectPriority,
  deriveProjectStage,
  deriveProjectStatus,
  isTransientNetworkError,
  loadProjectMetadata,
  runGraphql,
  shouldSyncPrToBoard,
  syncItemToProject,
  unarchiveProjectItem,
  updateProjectDraftIssue,
} from '../project-sync.mjs';

test('deriveProjectStatus maps open/closed issues, draft PRs, and workflow labels accurately', () => {
  assert.equal(deriveProjectStatus({ state: 'CLOSED', labels: ['status:waiting-review'] }), 'Done');
  assert.equal(deriveProjectStatus({ state: 'OPEN', merged: true }), 'Done');
  assert.equal(deriveProjectStatus({ state: 'OPEN', labels: ['status:blocked'] }), 'Blocked');
  assert.equal(deriveProjectStatus({ state: 'OPEN', labels: ['status:in-progress'] }), 'In Progress');
  assert.equal(deriveProjectStatus({ state: 'OPEN', labels: ['status:waiting-review'] }), 'Waiting Review');
  assert.equal(deriveProjectStatus({ state: 'OPEN', isPullRequest: true, isDraft: false }), 'Waiting Review');
  assert.equal(deriveProjectStatus({ state: 'OPEN', isPullRequest: true, isDraft: true }), 'Todo');
  assert.equal(deriveProjectStatus({ state: 'OPEN', labels: ['status:triage', 'ai:plan'] }), 'Todo');
});

test('deriveProjectPriority and deriveProjectStage map to Project #1 Chinese options', () => {
  assert.equal(deriveProjectPriority(['priority:p0', 'type:ops']), 'P0-紧急');
  assert.equal(deriveProjectPriority(['priority:p1']), 'P1-高');
  assert.equal(deriveProjectPriority(['priority:p2']), 'P2-常规');
  assert.equal(deriveProjectPriority(['type:chore']), null);

  assert.equal(deriveProjectStage({ stage: 'dev' }), '开发中');
  assert.equal(deriveProjectStage({ stage: 'maintenance' }), '维护中');
  assert.equal(deriveProjectStage({}), '维护中');
});

test('shouldSyncPrToBoard excludes normal Dependabot PRs while preserving urgent ones and human/AI PRs', () => {
  assert.equal(shouldSyncPrToBoard({ user: { login: 'dependabot[bot]' }, labels: [{ name: 'type:chore' }] }), false);
  assert.equal(
    shouldSyncPrToBoard({ user: { login: 'dependabot[bot]' }, labels: [{ name: 'priority:p0' }] }),
    true,
  );
  assert.equal(shouldSyncPrToBoard({ user: { login: 'qiezixin-peng' }, labels: [] }), true);
});

test('loadProjectMetadata parses DraftIssue/Issue/PR items and GraphQL Draft/Convert/Sync helpers behave cleanly', () => {
  const mockGraphql = (query, variables) => {
    if (query.includes('projectV2(number:')) {
      return {
        user: {
          projectV2: {
            id: 'PROJ_1',
            title: 'Board',
            url: 'https://github.com/users/qiezixin-peng/projects/1',
            fields: {
              nodes: [
                {
                  id: 'FLD_STATUS',
                  name: 'Status',
                  options: [
                    { id: 'OPT_TODO', name: 'Todo' },
                    { id: 'OPT_PROG', name: 'In Progress' },
                    { id: 'OPT_DONE', name: 'Done' },
                  ],
                },
                {
                  id: 'FLD_STAGE',
                  name: '阶段',
                  options: [{ id: 'OPT_DEV', name: '开发中' }],
                },
              ],
            },
            views: { nodes: [{ id: 'V1', name: 'Board', number: 1, layout: 'BOARD_LAYOUT' }] },
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'IT_DRAFT',
                  type: 'DRAFT_ISSUE',
                  isArchived: false,
                  updatedAt: '2026-12-02T09:00:00Z',
                  creator: { login: 'qiezixin-peng' },
                  statusVal: { name: 'Todo', optionId: 'OPT_TODO' },
                  stageVal: null,
                  priorityVal: null,
                  content: {
                    id: 'DI_1',
                    title: '[ArtCooker] Add export button',
                    body: 'Export batch results',
                    creator: { login: 'qiezixin-peng' },
                    updatedAt: '2026-12-02T09:00:00Z',
                  },
                },
                {
                  id: 'IT_ISSUE',
                  type: 'ISSUE',
                  isArchived: false,
                  updatedAt: '2026-12-02T09:00:00Z',
                  creator: { login: 'qiezixin-peng' },
                  statusVal: { name: 'Todo', optionId: 'OPT_TODO' },
                  stageVal: { name: '开发中', optionId: 'OPT_DEV' },
                  priorityVal: null,
                  content: {
                    id: 'IS_99',
                    number: 99,
                    title: 'Fix bug',
                    body: 'details',
                    url: 'https://github.com/qiezixin-peng/demo/issues/99',
                    state: 'OPEN',
                    author: { login: 'qiezixin-peng' },
                    labels: { nodes: [{ name: 'type:bug' }] },
                    repository: { nameWithOwner: 'qiezixin-peng/demo' },
                  },
                },
              ],
            },
          },
        },
      };
    }
    if (query.includes('addProjectV2DraftIssue')) {
      return { addProjectV2DraftIssue: { projectItem: { id: 'IT_NEW', content: { id: 'DI_NEW' } } } };
    }
    if (query.includes('convertProjectV2DraftIssueItemToIssue')) {
      assert.equal(variables.input.repositoryId, 'REPO_NODE_ID');
      return {
        convertProjectV2DraftIssueItemToIssue: {
          item: {
            id: 'IT_DRAFT',
            content: {
              id: 'IS_101',
              number: 101,
              url: 'https://github.com/qiezixin-peng/demo/issues/101',
              title: 'Converted',
              state: 'OPEN',
              repository: { nameWithOwner: 'qiezixin-peng/demo' },
            },
          },
        },
      };
    }
    if (query.includes('archiveProjectV2Item') || query.includes('unarchiveProjectV2Item')) {
      assert.equal(query.includes('item { id }'), true);
      assert.equal(query.includes('projectV2Item'), false);
    }
    return { ok: true };
  };

  const meta = loadProjectMetadata('qiezixin-peng', 1, { runGraphqlFn: mockGraphql });
  assert.equal(meta.items.length, 2);
  assert.equal(meta.items[0].itemType, 'DRAFT_ISSUE');
  assert.equal(meta.items[0].draftIssueId, 'DI_1');
  assert.equal(meta.items[0].creatorLogin, 'qiezixin-peng');
  assert.equal(meta.items[1].authorLogin, 'qiezixin-peng');
  assert.deepEqual(meta.items[1].labels, ['type:bug']);

  // Idempotent no-op when all provided fields already match
  let opsCount = 0;
  syncItemToProject({
    projectMeta: meta,
    contentNodeId: 'IS_99',
    statusName: 'Todo',
    stageName: '开发中',
    runGraphqlFn: () => {
      opsCount += 1;
      return {};
    },
  });
  assert.equal(opsCount, 0);

  const draft = addProjectDraftIssue({
    projectMeta: meta,
    title: 'New draft',
    body: 'Body',
    statusName: 'In Progress',
    stageName: '开发中',
    runGraphqlFn: mockGraphql,
  });
  assert.equal(draft.itemId, 'IT_NEW');
  assert.equal(draft.draftIssueId, 'DI_NEW');

  assert.equal(
    updateProjectDraftIssue({
      projectMeta: meta,
      itemId: 'IT_DRAFT',
      draftIssueId: 'DI_1',
      title: 'Updated',
      body: 'New body',
      statusName: 'In Progress',
      runGraphqlFn: mockGraphql,
    }),
    true,
  );

  const conv = convertDraftItemToRepoIssue({
    projectMeta: meta,
    itemId: 'IT_DRAFT',
    repoSlug: 'qiezixin-peng/demo',
    runGraphqlFn: mockGraphql,
    runCommandFn: () => ({ stdout: 'REPO_NODE_ID\n' }),
  });
  assert.equal(conv.number, 101);
  assert.equal(conv.issueId, 'IS_101');

  assert.equal(archiveProjectItem({ projectMeta: meta, itemId: 'IT_DRAFT', runGraphqlFn: mockGraphql }), true);
  assert.equal(unarchiveProjectItem({ projectMeta: meta, itemId: 'IT_DRAFT', runGraphqlFn: mockGraphql }), true);
});

test('runGraphql retries transient TCP/proxy failures once or more and succeeds', () => {
  assert.equal(
    isTransientNetworkError(new Error('dial tcp 198.18.1.12:443: connectex: A connection attempt failed')),
    true,
  );
  let calls = 0;
  const slept = [];
  const data = runGraphql(
    'query { viewer { login } }',
    {},
    {
      maxAttempts: 3,
      retryDelayMs: 50,
      sleepFn: (ms) => slept.push(ms),
      runCommandFn: () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('dial tcp 198.18.1.12:443: connectex: A connection attempt failed');
        }
        return { stdout: JSON.stringify({ data: { viewer: { login: 'qiezixin-peng' } } }) };
      },
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(slept, [50]);
  assert.equal(data.viewer.login, 'qiezixin-peng');
});

test('runGraphql fails fast without retrying GraphQL schema errors or 401/403 auth errors', () => {
  let schemaCalls = 0;
  assert.throws(
    () =>
      runGraphql(
        'query { bad }',
        {},
        {
          maxAttempts: 3,
          sleepFn: () => {
            throw new Error('should not sleep');
          },
          runCommandFn: () => {
            schemaCalls += 1;
            return { stdout: JSON.stringify({ errors: [{ message: "Field 'bad' doesn't exist" }] }) };
          },
        },
      ),
    /GitHub GraphQL error/,
  );
  assert.equal(schemaCalls, 1);

  let authCalls = 0;
  assert.throws(
    () =>
      runGraphql(
        'query { viewer { login } }',
        {},
        {
          maxAttempts: 3,
          sleepFn: () => {
            throw new Error('should not sleep');
          },
          runCommandFn: () => {
            authCalls += 1;
            throw new Error('gh: HTTP 403 Resource not accessible by integration');
          },
        },
      ),
    /HTTP 403/,
  );
  assert.equal(authCalls, 1);
});
