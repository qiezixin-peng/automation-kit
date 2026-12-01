import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveProjectPriority,
  deriveProjectStage,
  deriveProjectStatus,
  shouldSyncPrToBoard,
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
