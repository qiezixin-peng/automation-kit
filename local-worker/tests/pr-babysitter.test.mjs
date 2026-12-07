import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  evaluatePrHealth,
  loadBabysitterState,
  recordBabysitOutcome,
  scanBabysitWorkItems,
  shouldBabysitPr,
} from '../pr-babysitter.mjs';

const REPOS = [
  {
    repo: 'qiezixin-peng/OmniSearch',
    prBabysitter: true,
    autonomyMode: 'sandbox',
    sandboxBranch: 'ai/dev',
    canDevelop: true,
    canPush: true,
    isArchived: false,
    enabled: true,
  },
];

test('shouldBabysitPr skips Dependabot, human branches, and rollup ai/dev while allowing ai/* PRs', () => {
  const repoCfg = REPOS[0];
  assert.equal(shouldBabysitPr({ headRefName: 'dependabot/pip/foo', author: { login: 'dependabot[bot]' } }, repoCfg), false);
  assert.equal(shouldBabysitPr({ headRefName: 'feature/manual-work', author: { login: 'qiezixin-peng' } }, repoCfg), false);
  assert.equal(shouldBabysitPr({ headRefName: 'ai/dev', baseRefName: 'main', author: { login: 'qiezixin-peng' } }, repoCfg), false);
  assert.equal(shouldBabysitPr({ headRefName: 'ai/issue-12', baseRefName: 'ai/dev', author: { login: 'qiezixin-peng' } }, repoCfg), true);
});

test('evaluatePrHealth detects failed CI, conflicts, human comments, and respects maxHealAttempts', () => {
  const pr = {
    number: 18,
    title: 'fix: parser',
    url: 'https://github.com/qiezixin-peng/OmniSearch/pull/18',
    headRefName: 'ai/issue-18',
    baseRefName: 'ai/dev',
    headRefOid: 'sha_aaa',
    mergeable: 'MERGEABLE',
  };

  const ciFail = evaluatePrHealth({
    pr,
    checkRollup: [{ name: 'pytest', conclusion: 'FAILURE', status: 'COMPLETED' }],
    comments: [{ id: 10, user: { login: 'qiezixin-peng' }, body: '<!-- autopilot-bot -->\nbot note' }],
    tracked: {},
    allowedActor: 'qiezixin-peng',
  });
  assert.equal(ciFail.actionable, true);
  assert.equal(ciFail.kind, 'failed_ci');
  assert.match(ciFail.clarification, /pytest/);

  // Blocked after 3 failed heals on identical SHA unless a new human comment arrives
  const capped = evaluatePrHealth({
    pr,
    checkRollup: [{ name: 'pytest', conclusion: 'FAILURE' }],
    comments: [],
    tracked: { sha: 'sha_aaa', healAttempts: 3, lastCommentWatermarkId: 10 },
  });
  assert.equal(capped.actionable, false);
  assert.equal(capped.reason, 'max_heal_attempts_reached');

  const humanOverride = evaluatePrHealth({
    pr,
    checkRollup: [{ name: 'pytest', conclusion: 'FAILURE' }],
    comments: [{ id: 25, user: { login: 'qiezixin-peng' }, body: 'Use fallback parser path' }],
    tracked: { sha: 'sha_aaa', healAttempts: 3, lastCommentWatermarkId: 10 },
  });
  assert.equal(humanOverride.actionable, true);
  assert.equal(humanOverride.kind, 'human_comment');
  assert.equal(humanOverride.newWatermarkId, 25);

  const conflict = evaluatePrHealth({
    pr: { ...pr, mergeable: 'CONFLICTING' },
    checkRollup: [],
    comments: [],
    tracked: {},
  });
  assert.equal(conflict.actionable, true);
  assert.equal(conflict.kind, 'conflict');
});

test('scanBabysitWorkItems and recordBabysitOutcome track per-SHA attempts cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'babysit-'));
  try {
    const work = scanBabysitWorkItems({ allowedActor: 'qiezixin-peng' }, REPOS, {
      stateDir: tmp,
      fetchCommentsFn: () => [],
      ghJsonFn: () => [
        {
          number: 4,
          title: 'chore: ai/dev rollup',
          headRefName: 'ai/dev',
          baseRefName: 'main',
          author: { login: 'qiezixin-peng' },
          statusCheckRollup: [{ name: 'ci', conclusion: 'FAILURE' }],
        },
        {
          number: 5,
          title: 'fix: broken test',
          url: 'https://github.com/qiezixin-peng/OmniSearch/pull/5',
          headRefName: 'ai/issue-5',
          baseRefName: 'ai/dev',
          headRefOid: 'sha_555',
          mergeable: 'MERGEABLE',
          author: { login: 'qiezixin-peng' },
          statusCheckRollup: [{ name: 'ci', conclusion: 'FAILURE' }],
        },
      ],
    });
    assert.equal(work.length, 1);
    assert.equal(work[0].pr.number, 5);

    const stPath = path.join(tmp, 'babysitter-state.json');
    recordBabysitOutcome(stPath, 'qiezixin-peng/OmniSearch', 5, { headSha: 'sha_555', reason: 'failed_ci' });
    const loaded = loadBabysitterState(stPath);
    assert.equal(loaded.prs['qiezixin-peng/omnisearch#5'].totalHealAttempts, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('babysitter enforces sandbox base, baseline comment watermark, bot stacked comment filter, and cross-SHA attempt cap', () => {
  const repoCfg = REPOS[0];
  // Legacy/manual ai/* PR targeting main must be skipped when autonomyMode=sandbox
  assert.equal(
    shouldBabysitPr({ headRefName: 'ai/issue-legacy', baseRefName: 'main', author: { login: 'qiezixin-peng' } }, repoCfg),
    false,
  );

  const pr = {
    number: 22,
    title: 'fix: stacked feature',
    url: 'https://github.com/qiezixin-peng/OmniSearch/pull/22',
    headRefName: 'ai/issue-22',
    baseRefName: 'ai/dev',
    headRefOid: 'sha_new_bbb',
    mergeable: 'MERGEABLE',
  };

  // Uninitialized tracked state ignores pre-existing human comments instead of retriggering indefinitely
  const uninitializedRes = evaluatePrHealth({
    pr,
    checkRollup: [],
    comments: [{ id: 50, user: { login: 'qiezixin-peng' }, body: 'Pre-existing comment' }],
    tracked: {},
    allowedActor: 'qiezixin-peng',
  });
  assert.equal(uninitializedRes.actionable, false);
  assert.equal(uninitializedRes.reason, 'healthy');
  assert.equal(uninitializedRes.newWatermarkId, 50);

  // Bot stacked comment without HTML marker is still recognized and ignored
  const stackedBotRes = evaluatePrHealth({
    pr,
    checkRollup: [],
    comments: [{ id: 60, user: { login: 'qiezixin-peng' }, body: '### 🌿 同分叉叠加提交：fix' }],
    tracked: { initialized: true, lastCommentWatermarkId: 50 },
    allowedActor: 'qiezixin-peng',
  });
  assert.equal(stackedBotRes.actionable, false);

  // Cumulative totalHealAttempts blocks another retry even when headRefOid changed
  const crossShaCapped = evaluatePrHealth({
    pr,
    checkRollup: [{ name: 'ci', conclusion: 'FAILURE' }],
    comments: [],
    tracked: { initialized: true, sha: 'sha_old_aaa', totalHealAttempts: 3, lastCommentWatermarkId: 60 },
    allowedActor: 'qiezixin-peng',
  });
  assert.equal(crossShaCapped.actionable, false);
  assert.equal(crossShaCapped.reason, 'max_heal_attempts_reached');
});
