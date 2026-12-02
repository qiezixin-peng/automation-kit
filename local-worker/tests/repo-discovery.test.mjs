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
  mergeDiscoveredRepos,
  parseGitHubRepoFromRemoteUrl,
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
        permissions: { push: true },
        open_issues_count: 5,
        updated_at: '2026-11-08T10:00:00Z',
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
    assert.equal(merged.length, 5);

    const ks = merged.find((r) => r.repo === 'qiezixin-peng/ks-pub');
    const tagger = merged.find((r) => r.repo === 'qiezixin-peng/music-tagger');
    const backup = merged.find((r) => r.repo === 'qiezixin-peng/zixin-backup');
    const collab = merged.find((r) => r.repo === 'GeojoL/codex-selector');
    const kit = merged.find((r) => r.repo === 'qiezixin-peng/automation-kit');

    assert.equal(ks.canDevelop, true);
    assert.equal(ks.hasLocalClone, true);
    assert.equal(ks.localPath, existingLocal);

    assert.equal(tagger.canDevelop, true);
    assert.equal(tagger.hasLocalClone, false);
    assert.equal(tagger.stage, 'cloud');

    assert.equal(backup.canDevelop, false);
    assert.equal(backup.readOnly, true);
    assert.equal(backup.stage, 'backup');

    assert.equal(collab.canDevelop, false);
    assert.equal(collab.readOnly, true);
    assert.equal(collab.stage, 'collab');

    // Explicit config override wins
    assert.equal(kit.canDevelop, false);
    assert.equal(kit.dashboardOnly, true);

    const discovered = await discoverAllRepos(config, {
      baseDir: tmpRoot,
      ghFetchReposFn: async () => ({ ok: true, repos: githubRepos, error: null }),
    });
    assert.equal(discovered.meta.enabled, true);
    assert.equal(discovered.meta.githubSynced, true);
    assert.equal(discovered.meta.totalCount, 5);
    assert.equal(discovered.meta.ownedDevCount, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureLocalRepoClone returns existing clone, clones missing repo safely, and rejects bad slugs', () => {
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

    assert.throws(() => ensureLocalRepoClone({ repo: '../evil' }, { managedReposDir: managed }), /非法/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
