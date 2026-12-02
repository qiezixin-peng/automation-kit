import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createDashboardServer,
  groupKanbanItems,
  isDependabotAuthor,
  parseRecentLogs,
  validateActionRequest,
  validateIdeaReply,
  validateIdeaSubmission,
  validateModelSettingsUpdate,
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
      autoDiscover: { enabled: false },
      project: { enabled: true, owner: 'qiezixin-peng', number: 1 },
      repos: [],
    }),
    'utf8',
  );
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uiPath = path.join(testDir, '..', 'ui', 'index.html');
  const uiAssetsDir = path.join(testDir, '..', 'ui');

  const { server, csrfToken } = createDashboardServer({
    configPath: cfgPath,
    uiHtmlPath: uiPath,
    uiAssetsDir,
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

    const cssRes = await fetch(`${baseUrl}/assets/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);

    const jsRes = await fetch(`${baseUrl}/assets/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);

    const unsupportedExt = await fetch(`${baseUrl}/assets/secret.json`);
    assert.equal(unsupportedExt.status, 403);

    const backslashTraversal = await fetch(`${baseUrl}/assets/..%5Capp.js`);
    assert.equal(backslashTraversal.status, 403);

    const normalizedEscape = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/assets/%2e%2e/dashboard-server.mjs`, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
    });
    assert.equal(normalizedEscape.status ?? normalizedEscape, 404);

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
  assert.equal(okSub.value.branchMode, 'auto');

  assert.equal(validateIdeaSubmission({ idea: '' }, cfg).ok, false);
  assert.equal(validateIdeaReply({ reply: '选方案 A' }).ok, true);
  assert.equal(validateIdeaReply({ reply: '' }).ok, false);
  const routeNew = validateIdeaReply({ branchMode: 'new' });
  assert.equal(routeNew.ok, true);
  assert.equal(routeNew.value.branchMode, 'new');
  assert.match(routeNew.value.reply, /新开独立分叉/);

  const routeStack = validateIdeaReply({ branchMode: 'stack', targetBranch: 'ai/issue-8' });
  assert.equal(routeStack.ok, true);
  assert.equal(routeStack.value.targetBranch, 'ai/issue-8');

  assert.equal(validateIdeaReply({ branchMode: 'stack', targetBranch: 'main' }).ok, false);
});

test('validateModelSettingsUpdate and /api/settings/* enforce CSRF, SSRF protection, masked secrets, and live probe', async () => {
  const baseCfg = {
    allowedActor: 'qiezixin-peng',
    autoDiscover: { enabled: false },
    project: { enabled: true, owner: 'qiezixin-peng', number: 1 },
    repos: [],
  };
  assert.equal(validateModelSettingsUpdate({ activeSubscription: 'codex' }, baseCfg).ok, true);
  assert.equal(validateModelSettingsUpdate({ activeSubscription: 'freellmapi' }, baseCfg).ok, false);
  assert.equal(
    validateModelSettingsUpdate({ freellmapi: { baseUrl: 'http://192.168.1.99:31415/v1' } }, baseCfg).ok,
    false,
  );

  const mockGateway = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      if (req.headers.authorization !== 'Bearer freellmapi-live-key-8899') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'auto:smart' }, { id: 'groq/llama-3.3-70b' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
  const gwPort = mockGateway.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-models-'));
  const cfgPath = path.join(tmp, 'repos.json');
  fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2), 'utf8');
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uiPath = path.join(testDir, '..', 'ui', 'index.html');
  const uiAssetsDir = path.join(testDir, '..', 'ui');

  const { server, csrfToken, buildOverview } = createDashboardServer({
    configPath: cfgPath,
    uiHtmlPath: uiPath,
    uiAssetsDir,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const srvPort = server.address().port;
  const srvUrl = `http://127.0.0.1:${srvPort}`;

  try {
    const noTokenRes = await fetch(`${srvUrl}/api/settings/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeSubscription: 'codex' }),
    });
    assert.equal(noTokenRes.status, 403);

    const ssrfRes = await fetch(`${srvUrl}/api/settings/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dashboard-Token': csrfToken },
      body: JSON.stringify({ freellmapi: { baseUrl: 'https://evil.example.com/v1' } }),
    });
    assert.equal(ssrfRes.status, 400);

    const updateRes = await fetch(`${srvUrl}/api/settings/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dashboard-Token': csrfToken },
      body: JSON.stringify({
        activeSubscription: 'codex',
        freellmapi: {
          baseUrl: `http://127.0.0.1:${gwPort}/v1`,
          apiKey: 'freellmapi-live-key-8899',
          model: 'auto:smart',
          enabled: true,
        },
      }),
    });
    assert.equal(updateRes.status, 200);
    const updateBody = await updateRes.json();
    assert.equal(updateBody.modelRouting.activeSubscription, 'codex');
    assert.equal(updateBody.modelRouting.providers.freellmapi.apiKey, undefined);
    assert.equal(updateBody.modelRouting.providers.freellmapi.hasApiKey, true);
    assert.equal(updateBody.modelRouting.resolvedRoles.developer.providerId, 'codex');
    assert.equal(updateBody.modelRouting.resolvedRoles.idea_refiner.providerId, 'freellmapi');
    assert.equal(updateBody.freeLlmApiHealth.reachable, true);
    assert.equal(updateBody.freeLlmApiHealth.modelCount, 2);

    const overview = await buildOverview(true);
    assert.equal(overview.modelRouting.activeSubscription, 'codex');
    assert.equal(overview.modelRouting.providers.freellmapi.apiKey, undefined);

    const testSavedKeyRes = await fetch(`${srvUrl}/api/settings/test-freellmapi`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Dashboard-Token': csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(testSavedKeyRes.status, 200);
    const testSavedKeyBody = await testSavedKeyRes.json();
    assert.equal(testSavedKeyBody.probe.reachable, true);
    assert.equal(testSavedKeyBody.probe.modelCount, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockGateway.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateIdeaSubmission enforces explicit repo selection, fork branch stacking rules, and rejects protected branches', () => {
  const cfg = {
    repos: [
      {
        repo: 'qiezixin-peng/fanqie-collector',
        defaultBranch: 'main',
        aliases: ['番茄'],
        modes: ['plan', 'implement'],
        enabled: true,
      },
    ],
  };

  const missingExplicit = validateIdeaSubmission({ idea: '加功能', requireExplicitRepo: true }, cfg);
  assert.equal(missingExplicit.ok, false);
  assert.match(missingExplicit.error, /先在左侧选择/);

  const badMain = validateIdeaSubmission(
    {
      idea: '加功能',
      repo: 'qiezixin-peng/fanqie-collector',
      requireExplicitRepo: true,
      branchMode: 'stack',
      targetBranch: 'main',
    },
    cfg,
  );
  assert.equal(badMain.ok, false);

  const badTraversal = validateIdeaSubmission(
    {
      idea: '加功能',
      repo: 'qiezixin-peng/fanqie-collector',
      branchMode: 'stack',
      targetBranch: '../evil',
    },
    cfg,
  );
  assert.equal(badTraversal.ok, false);

  const validStack = validateIdeaSubmission(
    {
      idea: '继续在这个分叉完善单测',
      repo: 'qiezixin-peng/fanqie-collector',
      requireExplicitRepo: true,
      branchMode: 'stack',
      targetBranch: 'ai/issue-8',
    },
    cfg,
  );
  assert.equal(validStack.ok, true);
  assert.equal(validStack.value.branchMode, 'stack');
  assert.equal(validStack.value.targetBranch, 'ai/issue-8');
});

test('/api/branch-detail and /api/ideas/route-preview enforce validation, CSRF, and return branch intel', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-intel-'));
  const bareDir = path.join(tmpRoot, 'origin.git');
  const localDir = path.join(tmpRoot, 'repo');
  const cfgPath = path.join(tmpRoot, 'repos.json');
  const git = (args, cwd = tmpRoot) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };

  try {
    git(['init', '--bare', bareDir]);
    git(['clone', bareDir, localDir]);
    git(['checkout', '-B', 'main'], localDir);
    fs.writeFileSync(path.join(localDir, 'app.js'), 'export const x = 1;\n', 'utf8');
    git(['add', 'app.js'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init'], localDir);
    git(['push', '-u', 'origin', 'main'], localDir);

    git(['checkout', '-b', 'ai/issue-10'], localDir);
    fs.writeFileSync(path.join(localDir, 'app.js'), 'export const x = 2;\n', 'utf8');
    git(['add', 'app.js'], localDir);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'feat: bump x'], localDir);
    git(['push', '-u', 'origin', 'ai/issue-10'], localDir);
    git(['checkout', 'main'], localDir);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        allowedActor: 'qiezixin-peng',
        autoDiscover: { enabled: false },
        repos: [
          {
            repo: 'qiezixin-peng/demo-app',
            localPath: localDir,
            defaultBranch: 'main',
            modes: ['plan', 'implement'],
            enabled: true,
          },
        ],
      }),
      'utf8',
    );

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const { server, csrfToken } = createDashboardServer({
      configPath: cfgPath,
      uiHtmlPath: path.join(testDir, '..', 'ui', 'index.html'),
      uiAssetsDir: path.join(testDir, '..', 'ui'),
      ghApiFn: async (endpoint) => {
        if (endpoint.includes('/pulls?')) {
          return [
            {
              number: 11,
              title: 'feat: bump x',
              html_url: 'https://github.com/qiezixin-peng/demo-app/pull/11',
              head: { ref: 'ai/issue-10' },
              base: { ref: 'main' },
              body: 'Closes #10',
              updated_at: '2026-12-02T05:00:00Z',
              user: { login: 'qiezixin-peng' },
            },
          ];
        }
        return [];
      },
      decideBranchRouteFn: async ({ rawIdea, workstreams }) => ({
        ok: true,
        action: 'stack',
        targetBranch: workstreams[0]?.branch || null,
        confidence: 'high',
        reason: `需求“${rawIdea}”与 PR #11 都改动了 app.js`,
        alternatives: [],
        question: '',
        routedBy: 'ai',
        providerLabel: 'FreeLLMAPI',
      }),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const badBranch = await fetch(`${baseUrl}/api/branch-detail?repo=qiezixin-peng/demo-app&branch=main`);
      assert.equal(badBranch.status, 400);

      const unknownRepo = await fetch(`${baseUrl}/api/branch-detail?repo=qiezixin-peng/none&branch=ai/issue-10`);
      assert.equal(unknownRepo.status, 404);

      const detailRes = await fetch(`${baseUrl}/api/branch-detail?repo=demo-app&branch=ai/issue-10`);
      assert.equal(detailRes.status, 200);
      const detailBody = await detailRes.json();
      assert.equal(detailBody.ok, true);
      assert.equal(detailBody.detail.shortName, 'demo-app');
      assert.equal(detailBody.detail.commits[0].subject, 'feat: bump x');
      assert.equal(detailBody.detail.totalAdded, 1);
      assert.equal(detailBody.detail.totalDeleted, 1);
      assert.match(detailBody.detail.diffText, /\+export const x = 2;/);

      const noCsrf = await fetch(`${baseUrl}/api/ideas/route-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: 'qiezixin-peng/demo-app', idea: '继续改 x' }),
      });
      assert.equal(noCsrf.status, 403);

      const previewRes = await fetch(`${baseUrl}/api/ideas/route-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dashboard-Token': csrfToken },
        body: JSON.stringify({ repo: 'qiezixin-peng/demo-app', idea: '继续改 x' }),
      });
      assert.equal(previewRes.status, 200);
      const previewBody = await previewRes.json();
      assert.equal(previewBody.decision.action, 'stack');
      assert.equal(previewBody.decision.targetBranch, 'ai/issue-10');
      assert.equal(previewBody.workstreams.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('/api/overview discovery, GET /api/repo-detail hydration, and POST /api/repos/sync work seamlessly', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-discover-'));
  const cfgPath = path.join(tmpRoot, 'repos.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ allowedActor: 'qiezixin-peng', repos: [] }),
    'utf8',
  );

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const { server, csrfToken, buildOverview } = createDashboardServer({
    configPath: cfgPath,
    uiHtmlPath: path.join(testDir, '..', 'ui', 'index.html'),
    uiAssetsDir: path.join(testDir, '..', 'ui'),
    discoverReposFn: async () => ({
      repos: [
        {
          repo: 'qiezixin-peng/cloud-only-tool',
          shortName: 'cloud-only-tool',
          owner: 'qiezixin-peng',
          defaultBranch: 'main',
          localPath: '',
          hasLocalClone: false,
          autoDiscovered: true,
          canDevelop: true,
          enabled: true,
          modes: ['plan', 'implement'],
          openIssuesHint: 0,
        },
      ],
      meta: {
        enabled: true,
        githubSynced: true,
        totalCount: 1,
        ownedDevCount: 1,
        localCloneCount: 0,
        cloudOnlyCount: 1,
        collabCount: 0,
      },
    }),
    ghApiFn: async (endpoint) => {
      if (endpoint.includes('/actions/workflows/ci.yml/runs')) {
        return { workflow_runs: [{ status: 'completed', conclusion: 'success', html_url: 'https://gh/ci/1', updated_at: '2026-12-02T01:00:00Z' }] };
      }
      return [];
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const ov = await buildOverview(true);
    assert.equal(ov.discoveryMeta.totalCount, 1);
    assert.equal(ov.repos[0].repo, 'qiezixin-peng/cloud-only-tool');
    assert.equal(ov.repos[0].detailLoaded, false);
    assert.equal(ov.repos[0].ci, null);

    const detailRes = await fetch(`${baseUrl}/api/repo-detail?repo=qiezixin-peng/cloud-only-tool`);
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.ok, true);
    assert.equal(detailBody.repo.detailLoaded, true);
    assert.equal(detailBody.repo.ci?.conclusion, 'success');

    const badSync = await fetch(`${baseUrl}/api/repos/sync`, { method: 'POST' });
    assert.equal(badSync.status, 403);

    const syncRes = await fetch(`${baseUrl}/api/repos/sync`, {
      method: 'POST',
      headers: { 'X-Dashboard-Token': csrfToken },
    });
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.ok, true);
    assert.equal(syncBody.totalRepos, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
