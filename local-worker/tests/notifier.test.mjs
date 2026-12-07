import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildBlockedNotification,
  clearDedupKey,
  escapeXml,
  notifyIfBlocked,
  shouldEmitDeduped,
  shouldNotifyEvent,
} from '../notifier.mjs';

test('shouldNotifyEvent permits ONLY blocked and require_approval events when enabled', () => {
  const cfg = { notifications: { policy: 'blocked-only', enabled: true } };
  assert.equal(shouldNotifyEvent('blocked', cfg), true);
  assert.equal(shouldNotifyEvent('require_approval', cfg), true);

  for (const routine of ['idle', 'plan_success', 'pr_created', 'sync_board', 'triage', '']) {
    assert.equal(shouldNotifyEvent(routine, cfg), false);
  }

  assert.equal(shouldNotifyEvent('blocked', { notifications: { enabled: false } }), false);
});

test('escapeXml and buildBlockedNotification escape unsafe XML chars and build mention cleanly', () => {
  assert.equal(escapeXml(`<a & "b" 'c'>`), '&lt;a &amp; &quot;b&quot; &apos;c&apos;&gt;');

  const blockedMsg = buildBlockedNotification({
    repo: 'qiezixin-peng/fanqie-collector',
    issueNumber: 6,
    title: 'Support --version',
    reason: 'Need decision <A & B>',
    url: 'https://github.com/qiezixin-peng/fanqie-collector/issues/6',
    eventType: 'blocked',
    mentionActor: 'qiezixin-peng',
  });
  assert.equal(blockedMsg.title, '[受阻需人工决策] fanqie-collector#6');
  assert.equal(blockedMsg.mentionPrefix, '@qiezixin-peng ');
  assert.match(blockedMsg.body, /Support --version — Need decision <A & B>/);

  const approvalMsg = buildBlockedNotification({
    repo: 'qiezixin-peng/OmniSearch',
    issueNumber: 9,
    title: 'Config update',
    reason: 'L4 change',
    eventType: 'require_approval',
    mentionActor: null,
  });
  assert.equal(approvalMsg.title, '[需人工审批] OmniSearch#9');
  assert.equal(approvalMsg.mentionPrefix, '');
});

test('shouldEmitDeduped suppresses repeats inside TTL and resets after clearDedupKey or TTL expiry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-dedup-'));
  const dedupPath = path.join(tmp, 'notified.json');
  try {
    const t0 = 1_700_000_000_000;
    assert.equal(shouldEmitDeduped(dedupPath, 'repo#1:blocked:err', { nowMs: t0, ttlMs: 60_000 }), true);
    assert.equal(shouldEmitDeduped(dedupPath, 'repo#1:blocked:err', { nowMs: t0 + 10_000, ttlMs: 60_000 }), false);
    assert.equal(shouldEmitDeduped(dedupPath, 'repo#1:blocked:err', { nowMs: t0 + 61_000, ttlMs: 60_000 }), true);

    clearDedupKey(dedupPath, 'repo#1:blocked:err');
    assert.equal(shouldEmitDeduped(dedupPath, 'repo#1:blocked:err', { nowMs: t0 + 62_000, ttlMs: 60_000 }), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('notifyIfBlocked short-circuits non-blocked events without touching disk or spawning toast', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-policy-'));
  try {
    const res = notifyIfBlocked({ notifications: { enabled: true, windowsToast: false } }, tmp, {
      eventType: 'pr_created',
      repo: 'qiezixin-peng/fanqie-collector',
      issueNumber: 6,
      title: 'Success PR',
      reason: 'Created PR',
    });
    assert.deepEqual(res, { notified: false, reason: 'policy_filtered' });
    assert.equal(fs.existsSync(path.join(tmp, 'notified.json')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('handoff_done passes shouldNotifyEvent and formats [接力完成] cleanly with optional ref', () => {
  assert.equal(shouldNotifyEvent('handoff_done', { notifications: { enabled: true } }), true);

  const withoutRef = buildBlockedNotification({
    repo: 'qiezixin-peng/fanqie-collector',
    issueNumber: 0,
    title: '[T3] 支持导出',
    reason: '已自动接力完成剩余目标并合入 ai/dev 沙盒线',
    url: 'https://github.com/users/qiezixin-peng/projects/1',
    eventType: 'handoff_done',
  });
  assert.equal(withoutRef.title, '[接力完成] fanqie-collector');

  const withPrRef = buildBlockedNotification({
    repo: 'qiezixin-peng/fanqie-collector',
    issueNumber: 12,
    title: '[T3] 支持导出',
    reason: '已提 PR',
    url: 'https://github.com/qiezixin-peng/fanqie-collector/pull/12',
    eventType: 'handoff_done',
  });
  assert.equal(withPrRef.title, '[接力完成] fanqie-collector#12');
});
