import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDashboardServer,
  groupKanbanItems,
  isDependabotAuthor,
  parseRecentLogs,
  validateActionRequest,
  validateIdeaReply,
  validateIdeaSubmission,
} from '../dashboard-server.mjs';

test('isDependabotAuthor matches dependabot logins', () => {
  assert.equal(isDependabotAuthor('dependabot[bot]'), true);
  assert.equal(isDependabotAuthor('app/dependabot'), true);
  assert.equal(isDependabotAuthor('qiezixin-peng'), false);
});

test('groupKanbanItems groups items into 5 columns and caps recent done items', () => {
  const sample = [
    { number: 1, statusName: 'Todo', updatedAt: '2026-12-01T01:00:00Z' },
    { number: 2, statusName: 'In Progress', updatedAt: '2026-12-01T02:00:00Z' },
    { number: 3, statusName: 'Waiting Review', updatedAt: '2026-12-01T03:00:00Z' },
    { number: 4, statusName: 'Blocked', updatedAt: '2026-12-01T04:00:00Z' },
    ...Array.from({ length: 15 }, (_, idx) => ({
      number: 10 + idx,
      statusName: 'Done',
      updatedAt: new Date(Date.UTC(2026, 11, 1, 0, idx)).toISOString(),
    })),
  ];
  const grouped = groupKanbanItems(sample);
  assert.equal(grouped.todo.length, 1);
  assert.equal(grouped.in_progress.length, 1);
  assert.equal(grouped.waiting_review.length, 1);
  assert.equal(grouped.blocked.length, 1);
  assert.equal(grouped.done_recent.length, 12);
  assert.equal(grouped.done_recent[0].number, 24);
});

test('parseRecentLogs reads newest JSONL entries cleanly and skips invalid lines', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-logs-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'worker-20261201.jsonl'),
      `${JSON.stringify({ timestamp: '2026-12-01T01:00:00Z', status: 'idle' })}\ncorrupt-line\n${JSON.stringify({ timestamp: '2026-12-01T02:00:00Z', status: 'completed' })}\n`,
      'utf8',
    );
    const parsed = parseRecentLogs(tmp, 10);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].status, 'completed');
    assert.equal(parsed[1].status, 'idle');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateActionRequest enforces repo allowlist, mode enum, and integer bounds', () => {
  const cfg = {
    repos: [
      { repo: 'qiezixin-peng/fanqie-collector', enabled: true },
      { repo: 'GeojoL/ArtCooker', enabled: false, dashboardOnly: true },
    ],
  };

  const valid = validateActionRequest({ repo: 'qiezixin-peng/fanqie-collector', mode: 'implement', maxIssues: 3, dryRun: true }, cfg);
  assert.equal(valid.ok, true);
  assert.equal(valid.value.maxIssues, 3);

  assert.equal(validateActionRequest({ repo: 'GeojoL/ArtCooker', mode: 'all' }, cfg).ok, false);
  assert.equal(validateActionRequest({ repo: 'unknown/repo', mode: 'all' }, cfg).ok, false);
  assert.equal(validateActionRequest({ mode: 'invalid' }, cfg).ok, false);
  assert.equal(validateActionRequest({ maxIssues: 99 }, cfg).ok, false);
});

test('createDashboardServer serves HTML, health, and enforces CSRF token on POST actions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-srv-'));
  const cfgPath = path.join(tmp, 'repos.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      allowedActor: 'qiezixin-peng',
      project: { enabled: true, owner: 'qiezixin-peng', number: 1 },
      repos: [],
    }),
    'utf8',
  );
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uiPath = path.join(testDir, '..', 'dashboard-ui.html');

  const { server, csrfToken } = createDashboardServer({
    configPath: cfgPath,
    uiHtmlPath: uiPath,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /个人研发与运维总控台/);
    assert.ok(htmlText.includes(csrfToken));

    const blockedPost = await fetch(`${baseUrl}/api/actions/sync-board`, { method: 'POST' });
    assert.equal(blockedPost.status, 403);

    const badTokenPost = await fetch(`${baseUrl}/api/actions/sync-board`, {
      method: 'POST',
      headers: { 'X-Dashboard-Token': 'wrong-token' },
    });
    assert.equal(badTokenPost.status, 403);

    const blockedIdeaPost = await fetch(`${baseUrl}/api/ideas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idea: 'test idea' }),
    });
    assert.equal(blockedIdeaPost.status, 403);

    const badIdeaPayload = await fetch(`${baseUrl}/api/ideas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dashboard-Token': csrfToken },
      body: JSON.stringify({ idea: '   ' }),
    });
    assert.equal(badIdeaPayload.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateIdeaSubmission and validateIdeaReply sanitize inputs against config', () => {
  const cfg = {
    repos: [
      { repo: 'qiezixin-peng/fanqie-collector', aliases: ['番茄'], modes: ['plan', 'implement'], enabled: true },
    ],
  };
  const okSub = validateIdeaSubmission({ idea: '给番茄加版本字段' }, cfg);
  assert.equal(okSub.ok, true);
  assert.equal(okSub.value.repoCfg.repo, 'qiezixin-peng/fanqie-collector');

  assert.equal(validateIdeaSubmission({ idea: '' }, cfg).ok, false);
  assert.equal(validateIdeaReply({ reply: '选方案 A' }).ok, true);
  assert.equal(validateIdeaReply({ reply: '' }).ok, false);
});
