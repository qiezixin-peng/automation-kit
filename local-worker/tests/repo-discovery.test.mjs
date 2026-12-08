import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  discoverAllRepos,
  ensureLocalRepoClone,
  isBackupLikeRepoName,
  isThirdPartyMirrorOrBackup,
  loadActiveDevRepos,
  mergeDiscoveredRepos,
  parseGitHubRepoFromRemoteUrl,
  saveActiveDevRepos,
  scanLocalGitClones,
} from '../repo-discovery.mjs';

test('parseGitHubRepoFromRemoteUrl and isBackupLikeRepoName handle HTTPS, SSH, and backup repo patterns', () => {
  assert.equal(parseGitHubRepoFromRemoteUrl('https://github.com/qiezixin-peng/fanqie-ingestor.git'), 'qiezixin-peng/fanqie-ingestor');
  assert.equal(parseGitHubRepoFromRemoteUrl('https://github.com/qiezixin-peng/ks-pub'), 'qiezixin-peng/ks-pub');
  assert.equal(parseGitHubRepoFromRemoteUrl('git@github.com:GeojoL/codex-selector.git'), 'GeojoL/codex-selector');
  assert.equal(parseGitHubRepoFromRemoteUrl('ssh://git@github.com/qiezixin-peng/ops-hub.git'), 'qiezixin-peng/ops-hub');
  assert.equal(parseGitHubRepoFromRemoteUrl('https://gitlab.com/org/repo.git'), null);
  assert.equal(parseGitHubRepoFromRemoteUrl('//100.73.132.61/share/repo'), null);

  assert.equal(isBackupLikeRepoName('backup-CharlesPikachu-musicdl'), true);
  assert.equal(isBackupLikeRepoName('zixin-backup'), true);
  assert.equal(isBackupLikeRepoName('fanqie-ingestor'), false);
});

test('scanLocalGitClones finds GitHub clones, ignores 临时文件, and prefers primary over -dev folders', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-clones-'));
  const gitInitWithOrigin = (dir, remoteUrl) => {
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, encoding: 'utf8' }).status, 0);
  };

  try {
    const primary = path.join(tmpRoot, 'Agent项目', 'fanqie-ingestor');
    const devCopy = path.join(tmpRoot, 'Agent项目', 'fanqie-ingestor-dev');
    const skippedTemp = path.join(tmpRoot, '临时文件', 'ignored-repo');

    gitInitWithOrigin(primary, 'https://github.com/qiezixin-peng/fanqie-ingestor.git');
    gitInitWithOrigin(devCopy, 'https://github.com/qiezixin-peng/fanqie-ingestor.git');
    gitInitWithOrigin(skippedTemp, 'https://github.com/qiezixin-peng/temp-review.git');

    const map = scanLocalGitClones([tmpRoot], { maxDepth: 3 });
    assert.equal(map.get('qiezixin-peng/fanqie-ingestor')?.localPath, primary);
    assert.equal(map.has('qiezixin-peng/temp-review'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mergeDiscoveredRepos and discoverAllRepos classify own dev/cloud, collaborator, backup, and overrides cleanly', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-repos-'));
  const existingLocal = path.join(tmpRoot, 'ks-pub');
  fs.mkdirSync(existingLocal, { recursive: true });

  try {
    const config = {
      allowedActor: 'qiezixin-peng',
      autoDiscover: { enabled: true, includeCollaborator: true, includeForks: true, includeArchived: false },
      repos: [
        {
          repo: 'qiezixin-peng/automation-kit',
          dashboardOnly: true,
          enabled: false,
          modes: [],
          localPath: existingLocal,
        },
      ],
    };

    const githubRepos = [
      {
        full_name: 'qiezixin-peng/ks-pub',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        private: false,
        archived: false,
        fork: false,
        permissions: { push: true },
        open_issues_count: 0,
        updated_at: '2026-12-01T10:00:00Z',
      },
      {
        full_name: 'qiezixin-peng/music-tagger',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        private: true,
        archived: false,
        fork: false,
        permissions: { push: true },
        open_issues_count: 2,
        updated_at: '2026-11-20T10:00:00Z',
      },
      {
        full_name: 'qiezixin-peng/zixin-backup',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        private: true,
        archived: false,
        fork: false,
        permissions: { push: true },
        open_issues_count: 0,
        updated_at: '2026-11-10T10:00:00Z',
      },
      {
        full_name: 'GeojoL/codex-selector',
        owner: { login: 'GeojoL' },
        default_branch: 'main',
        private: true,
        archived: false,
        fork: false,
        has_issues: false,
        permissions: { push: true },
        open_issues_count: 5,
        updated_at: '2026-11-08T10:00:00Z',
      },
      {
        full_name: 'org/read-only-mirror',
        owner: { login: 'org' },
        default_branch: 'main',
        private: false,
        archived: false,
        fork: false,
        permissions: { push: false },
        open_issues_count: 0,
        updated_at: '2026-11-01T10:00:00Z',
      },
      {
        full_name: 'qiezixin-peng/automation-kit',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        private: false,
        archived: false,
        fork: false,
        permissions: { push: true },
        open_issues_count: 0,
        updated_at: '2026-12-02T01:00:00Z',
      },
    ];

    const localMap = new Map([
      ['qiezixin-peng/ks-pub', { repo: 'qiezixin-peng/ks-pub', localPath: existingLocal }],
    ]);

    const merged = mergeDiscoveredRepos(config, githubRepos, localMap, { managedReposDir: path.join(tmpRoot, '.repos') });
    assert.equal(merged.length, 6);

    const ks = merged.find((r) => r.repo === 'qiezixin-peng/ks-pub');
    const tagger = merged.find((r) => r.repo === 'qiezixin-peng/music-tagger');
    const backup = merged.find((r) => r.repo === 'qiezixin-peng/zixin-backup');
    const collab = merged.find((r) => r.repo === 'GeojoL/codex-selector');
    const roMirror = merged.find((r) => r.repo === 'org/read-only-mirror');
    const kit = merged.find((r) => r.repo === 'qiezixin-peng/automation-kit');

    assert.equal(ks.canDevelop, true);
    assert.equal(ks.hasLocalClone, true);
    assert.equal(ks.localPath, existingLocal);

    assert.equal(tagger.canDevelop, true);
    assert.equal(tagger.hasLocalClone, false);
    assert.equal(tagger.stage, 'cloud');

    assert.equal(backup.canDevelop, false);
    assert.equal(backup.readOnly, true);
    assert.equal(backup.projectSync, false);
    assert.equal(backup.isThirdPartyMirror, true);
    assert.equal(backup.stage, 'backup');

    assert.equal(collab.canDevelop, true);
    assert.equal(collab.isCollaborator, true);
    assert.equal(collab.hasIssues, false);
    assert.equal(collab.useIsolatedClone, true);
    assert.equal(collab.stage, 'collab');

    assert.equal(roMirror.canDevelop, false);
    assert.equal(roMirror.readOnly, true);

    // Explicit config override wins
    assert.equal(kit.canDevelop, false);
    assert.equal(kit.dashboardOnly, true);

    const discovered = await discoverAllRepos(config, {
      baseDir: tmpRoot,
      ghFetchReposFn: async () => ({ ok: true, repos: githubRepos, error: null }),
    });
    assert.equal(discovered.meta.enabled, true);
    assert.equal(discovered.meta.githubSynced, true);
    assert.equal(discovered.meta.totalCount, 6);
    assert.equal(discovered.meta.developableCount, 3);
    assert.equal(discovered.meta.readOnlyCount, 3);
    assert.equal(discovered.meta.collabCount, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureLocalRepoClone returns existing clone, honors useIsolatedClone, clones missing repo safely, and rejects bad slugs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-clone-'));
  const existing = path.join(tmpRoot, 'existing');
  const managed = path.join(tmpRoot, '.repos');
  fs.mkdirSync(path.join(existing, '.git'), { recursive: true });

  try {
    assert.equal(ensureLocalRepoClone({ repo: 'qiezixin-peng/demo', localPath: existing }), existing);

    const calls = [];
    const target = ensureLocalRepoClone(
      { repo: 'qiezixin-peng/music-tagger', localPath: '' },
      {
        managedReposDir: managed,
        runCommandFn: (bin, args) => {
          calls.push({ bin, args });
          fs.mkdirSync(path.join(args[3], '.git'), { recursive: true });
          return { ok: true, stdout: '' };
        },
      },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 'gh');
    assert.deepEqual(calls[0].args.slice(0, 3), ['repo', 'clone', 'qiezixin-peng/music-tagger']);
    assert.equal(target, path.join(managed, 'qiezixin-peng--music-tagger'));

    const isolatedTarget = ensureLocalRepoClone(
      { repo: 'GeojoL/ArtCooker', localPath: existing, useIsolatedClone: true },
      {
        managedReposDir: managed,
        runCommandFn: (bin, args) => {
          calls.push({ bin, args });
          fs.mkdirSync(path.join(args[3], '.git'), { recursive: true });
          return { ok: true, stdout: '' };
        },
      },
    );
    assert.equal(isolatedTarget, path.join(managed, 'GeojoL--ArtCooker'));
    assert.equal(calls.length, 2);

    assert.throws(() => ensureLocalRepoClone({ repo: '../evil' }, { managedReposDir: managed }), /非法/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('discoverAllRepos persists GitHub cache, falls back on transient fetch error, and surfaces standalone local clones', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'discover-cache-'));
  const standaloneLocal = path.join(tmpRoot, 'standalone-repo');
  fs.mkdirSync(path.join(standaloneLocal, '.git'), { recursive: true });

  try {
    const config = {
      allowedActor: 'qiezixin-peng',
      autoDiscover: { enabled: true, includeCollaborator: true, includeForks: true, includeArchived: false },
      repos: [],
    };
    const githubRepos = [
      {
        full_name: 'qiezixin-peng/music-tagger',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        private: true,
        archived: false,
        fork: false,
        has_issues: true,
        permissions: { push: true },
        open_issues_count: 1,
        updated_at: '2026-12-01T10:00:00Z',
      },
      {
        full_name: 'GeojoL/ArtCooker',
        owner: { login: 'GeojoL' },
        default_branch: 'main',
        private: true,
        archived: false,
        fork: false,
        has_issues: false,
        permissions: { push: true },
        open_issues_count: 0,
        updated_at: '2026-11-30T10:00:00Z',
      },
    ];

    const liveRes = await discoverAllRepos(config, {
      baseDir: tmpRoot,
      ghFetchReposFn: async () => ({ ok: true, repos: githubRepos, error: null }),
    });
    assert.equal(liveRes.meta.githubSynced, true);
    assert.equal(liveRes.meta.usingCachedRepos, false);
    assert.equal(liveRes.meta.totalCount, 2);
    assert.equal(liveRes.meta.developableCount, 2);

    const cacheFile = path.join(tmpRoot, '.state', 'github-repos-cache.json');
    assert.equal(fs.existsSync(cacheFile), true);
    const cacheJson = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(Array.isArray(cacheJson.repos), true);
    assert.equal(cacheJson.repos.length, 2);

    const fallbackRes = await discoverAllRepos(config, {
      baseDir: tmpRoot,
      forceRefresh: true,
      ghFetchReposFn: async () => ({
        ok: false,
        repos: [],
        error: 'dial tcp 198.18.1.12:443: connectex: A connection attempt failed',
      }),
    });
    assert.equal(fallbackRes.meta.githubSynced, false);
    assert.equal(fallbackRes.meta.usingCachedRepos, true);
    assert.equal(fallbackRes.meta.totalCount, 2);
    assert.equal(fallbackRes.meta.developableCount, 2);
    assert.match(fallbackRes.meta.error || '', /connectex/);

    const localMap = new Map([
      ['qiezixin-peng/standalone-repo', { repo: 'qiezixin-peng/standalone-repo', localPath: standaloneLocal }],
      ['diygod/rsshub', { repo: 'DIYgod/RSSHub', localPath: standaloneLocal }],
    ]);
    const offlineLocal = mergeDiscoveredRepos(config, [], localMap, {
      managedReposDir: path.join(tmpRoot, '.repos'),
    });
    assert.equal(offlineLocal.length, 1);
    assert.equal(offlineLocal[0].repo, 'qiezixin-peng/standalone-repo');
    assert.equal(offlineLocal[0].canDevelop, true);
    assert.equal(offlineLocal[0].hasLocalClone, true);
    assert.equal(offlineLocal[0].useIsolatedClone, false);

    const onlineWithForeignClone = mergeDiscoveredRepos(config, githubRepos, localMap, {
      managedReposDir: path.join(tmpRoot, '.repos'),
    });
    assert.equal(onlineWithForeignClone.length, githubRepos.length);
    assert.equal(onlineWithForeignClone.some((r) => r.repo === 'DIYgod/RSSHub'), false);
    assert.equal(onlineWithForeignClone.some((r) => r.repo === 'qiezixin-peng/standalone-repo'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mergeDiscoveredRepos and discoverAllRepos auto-promote active T3 threads and fresh owned repos to dev with sandbox defaults', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'active-dev-promo-'));
  const activeDevPath = path.join(tmpRoot, '.state', 'active-dev-repos.json');
  const nowMs = Date.parse('2026-12-07T09:00:00Z');
  try {
    const config = {
      allowedActor: 'qiezixin-peng',
      autoDiscover: { enabled: true, includeCollaborator: false, includeForks: false, includeArchived: false },
      repos: [
        { repo: 'qiezixin-peng/OmniSearch', stage: 'maintenance', modes: ['plan', 'implement'], enabled: true },
      ],
    };
    const githubRepos = [
      {
        full_name: 'qiezixin-peng/OmniSearch',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        archived: false,
        fork: false,
        permissions: { push: true },
        created_at: '2026-10-01T00:00:00Z',
        updated_at: '2026-12-06T00:00:00Z',
      },
      {
        full_name: 'qiezixin-peng/brand-new-app',
        owner: { login: 'qiezixin-peng' },
        default_branch: 'main',
        archived: false,
        fork: false,
        permissions: { push: true },
        created_at: '2026-12-06T12:00:00Z',
        updated_at: '2026-12-06T12:00:00Z',
      },
    ];

    saveActiveDevRepos(activeDevPath, {
      updatedAt: '2026-12-07T09:00:00Z',
      handoffEnabledSince: '2026-12-07T08:00:00Z',
      repos: {
        'qiezixin-peng/omnisearch': { repo: 'qiezixin-peng/OmniSearch', source: 't3', threadKeys: ['t1'], lastActiveAt: '2026-12-07T09:00:00Z' },
      },
    });

    const loadedActive = loadActiveDevRepos(activeDevPath);
    const merged = mergeDiscoveredRepos(config, githubRepos, new Map(), {
      managedReposDir: path.join(tmpRoot, '.repos'),
      activeDevRepos: loadedActive,
      nowMs,
    });
    const omni = merged.find((r) => r.repo === 'qiezixin-peng/OmniSearch');
    const fresh = merged.find((r) => r.repo === 'qiezixin-peng/brand-new-app');
    assert.equal(omni.stage, 'dev');
    assert.equal(omni.autonomyMode, 'sandbox');
    assert.equal(omni.sandboxBranch, 'ai/dev');
    assert.equal(omni.useIsolatedClone, true);
    assert.equal(omni.prBabysitter, true);
    assert.equal(Boolean(omni.proactiveScout), false);

    assert.equal(fresh.stage, 'dev');
    assert.equal(fresh.promotedBy, 'fresh_repo');
    assert.equal(fresh.autonomyMode, 'sandbox');
    assert.equal(fresh.useIsolatedClone, true);

    const disc1 = await discoverAllRepos(config, {
      baseDir: tmpRoot,
      ghFetchReposFn: async () => ({ ok: true, repos: githubRepos, error: null }),
    });
    assert.equal(disc1.repos.find((r) => r.repo === 'qiezixin-peng/OmniSearch')?.stage, 'dev');

    // Clearing active-dev-repos reverts explicit maintenance repo cleanly
    saveActiveDevRepos(activeDevPath, {
      updatedAt: '2026-12-07T09:10:00Z',
      handoffEnabledSince: '2026-12-07T08:00:00Z',
      repos: {},
    });
    const disc2 = await discoverAllRepos(config, {
      baseDir: tmpRoot,
      ghFetchReposFn: async () => ({ ok: true, repos: githubRepos, error: null }),
    });
    assert.equal(disc2.repos.find((r) => r.repo === 'qiezixin-peng/OmniSearch')?.stage, 'maintenance');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('isThirdPartyMirrorOrBackup and mergeDiscoveredRepos exclude cloned/mirrored/forked repos while honoring explicit fork overrides', () => {
  const nowMs = Date.parse('2026-12-08T08:30:00Z');
  const recentCreated = new Date(nowMs - 3600_000).toISOString();

  assert.equal(isThirdPartyMirrorOrBackup({ full_name: 'qiezixin-peng/rea', description: 'morluto/rea 的私有备份' }), true);
  assert.equal(isThirdPartyMirrorOrBackup({ full_name: 'qiezixin-peng/rederive', description: 'Private mirror of https://github.com/EricJujianZou/rederive' }), true);
  assert.equal(isThirdPartyMirrorOrBackup({ full_name: 'qiezixin-peng/ARTEX', description: 'Original Autumn-27/ARTEX v0.3.15 archive (commit e6ec569)' }), true);
  assert.equal(isThirdPartyMirrorOrBackup({ full_name: 'qiezixin-peng/some-fork', fork: true, description: 'Random upstream' }), true);
  assert.equal(isThirdPartyMirrorOrBackup({ full_name: 'qiezixin-peng/custom', topics: ['backup'], description: 'misc' }), true);
  assert.equal(isThirdPartyMirrorOrBackup({ full_name: 'qiezixin-peng/my-real-tool', fork: false, description: '我自己的命令行工具', topics: ['cli'] }), false);

  const config = {
    allowedActor: 'qiezixin-peng',
    autoDiscover: { enabled: true, includeCollaborator: false, includeForks: true, includeArchived: false },
    repos: [
      { repo: 'qiezixin-peng/durable-pi', stage: 'maintenance', modes: ['plan', 'implement'], enabled: true },
    ],
  };

  const githubRepos = [
    { full_name: 'qiezixin-peng/rea', owner: { login: 'qiezixin-peng' }, fork: false, archived: false, permissions: { push: true }, description: 'morluto/rea 的私有备份', created_at: recentCreated },
    { full_name: 'qiezixin-peng/rederive', owner: { login: 'qiezixin-peng' }, fork: false, archived: false, permissions: { push: true }, description: 'Private mirror of https://github.com/EricJujianZou/rederive', created_at: recentCreated },
    { full_name: 'qiezixin-peng/ARTEX', owner: { login: 'qiezixin-peng' }, fork: false, archived: false, permissions: { push: true }, description: 'Original Autumn-27/ARTEX v0.3.15 archive', created_at: recentCreated },
    { full_name: 'qiezixin-peng/some-fork', owner: { login: 'qiezixin-peng' }, fork: true, archived: false, permissions: { push: true }, description: 'Upstream fork', created_at: recentCreated },
    { full_name: 'qiezixin-peng/durable-pi', owner: { login: 'qiezixin-peng' }, fork: true, archived: false, permissions: { push: true }, description: 'Explicit override fork', created_at: '2026-11-19T00:00:00Z' },
  ];

  const merged = mergeDiscoveredRepos(config, githubRepos, new Map(), {
    activeDevRepos: {
      repos: {
        'qiezixin-peng/rea': { repo: 'qiezixin-peng/rea' },
      },
    },
    nowMs,
  });

  for (const slug of ['qiezixin-peng/rea', 'qiezixin-peng/rederive', 'qiezixin-peng/ARTEX', 'qiezixin-peng/some-fork']) {
    const r = merged.find((x) => x.repo === slug);
    assert.equal(r.stage, 'backup', `${slug} stage`);
    assert.equal(r.canDevelop, false, `${slug} canDevelop`);
    assert.equal(r.projectSync, false, `${slug} projectSync`);
    assert.equal(r.readOnly, true, `${slug} readOnly`);
    assert.equal(r.isThirdPartyMirror, true, `${slug} isThirdPartyMirror`);
  }

  const dpi = merged.find((x) => x.repo === 'qiezixin-peng/durable-pi');
  assert.equal(dpi.canDevelop, true);
  assert.equal(dpi.stage, 'maintenance');
});
