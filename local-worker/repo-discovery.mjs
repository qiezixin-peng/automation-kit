#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runCommand } from './antigravity-worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DISCOVERY_TTL_MS = 300_000;
const SKIP_SCAN_DIRS = new Set([
  '临时文件',
  'tmp',
  'temp',
  'node_modules',
  '.venv',
  'venv',
  '.git',
  '.worktrees',
  '.state',
  '.repos',
  'dist',
  'build',
  '__pycache__',
  'upstream',
]);
const GITHUB_SLUG_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const discoveryCache = new Map();

/**
 * Parse a GitHub `owner/repo` slug from an HTTPS or SSH remote URL, returning null for non-GitHub URLs.
 */
export function parseGitHubRepoFromRemoteUrl(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return null;

  let match = raw.match(/^https?:\/\/(?:[^/@]+@)?github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (match) return match[1];

  match = raw.match(/^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (match) return match[1];

  return null;
}

/**
 * Return true if a short repository name represents a mirror/archive/backup repository.
 */
export function isBackupLikeRepoName(shortName) {
  return /^(?:backup[-_]|.*[-_]backup$)/i.test(String(shortName || '').trim());
}

/**
 * Normalize `autoDiscover` preferences cleanly with safe defaults and inferred scan roots.
 */
export function normalizeAutoDiscoverConfig(config = {}, baseDir = __dirname) {
  const raw = config?.autoDiscover && typeof config.autoDiscover === 'object' ? config.autoDiscover : {};
  const enabled = raw.enabled !== false;
  const includeCollaborator = raw.includeCollaborator !== false;
  const includeForks = raw.includeForks !== false;
  const includeArchived = Boolean(raw.includeArchived);
  const managedReposDir = path.resolve(baseDir, raw.managedReposDir || '.repos');
  const parsedTtl = Number(raw.ttlMs);
  const ttlMs = Number.isFinite(parsedTtl) && parsedTtl >= 0 ? parsedTtl : DEFAULT_DISCOVERY_TTL_MS;

  const scanRootSet = new Set();
  if (Array.isArray(raw.scanRoots) && raw.scanRoots.length > 0) {
    for (const r of raw.scanRoots) {
      const clean = String(r || '').trim();
      if (clean) scanRootSet.add(path.resolve(clean));
    }
  } else {
    for (const r of config?.repos || []) {
      const lp = String(r?.localPath || '').trim();
      if (lp) {
        scanRootSet.add(path.dirname(path.resolve(lp)));
      }
    }
  }

  return {
    enabled,
    includeCollaborator,
    includeForks,
    includeArchived,
    scanRoots: [...scanRootSet],
    managedReposDir,
    ttlMs,
  };
}

function localCloneRank(dirPath, dotGitIsDir) {
  const base = path.basename(dirPath);
  let score = dirPath.length;
  if (/(?:-dev|-review)$/i.test(base)) score += 1000;
  if (!dotGitIsDir) score += 500;
  return score;
}

/**
 * Scan local directories (bounded depth) for Git repositories whose `origin` remote points to GitHub.
 */
export function scanLocalGitClones(scanRoots = [], { maxDepth = 3, runCommandFn = runCommand } = {}) {
  const found = new Map();

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const gitEntry = entries.find((e) => e.name === '.git');
    if (gitEntry) {
      const res = runCommandFn('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
        allowFailure: true,
        timeoutMs: 5000,
      });
      if (res.ok) {
        const slug = parseGitHubRepoFromRemoteUrl(res.stdout);
        if (slug) {
          const key = slug.toLowerCase();
          const candidateScore = localCloneRank(dir, gitEntry.isDirectory());
          const prev = found.get(key);
          if (!prev || candidateScore < prev.score) {
            found.set(key, { repo: slug, localPath: dir, score: candidateScore });
          }
        }
      }
      return;
    }

    if (depth === maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  }

  for (const root of scanRoots || []) {
    const cleanRoot = String(root || '').trim();
    if (!cleanRoot || !fs.existsSync(cleanRoot)) continue;
    walk(cleanRoot, 0);
  }

  const out = new Map();
  for (const [key, val] of found.entries()) {
    out.set(key, { repo: val.repo, localPath: val.localPath });
  }
  return out;
}

function computeCanDevelop(entry) {
  return Boolean(
    entry.enabled !== false &&
      !entry.dashboardOnly &&
      !entry.readOnly &&
      (!Array.isArray(entry.modes) || entry.modes.includes('implement')),
  );
}

/**
 * Merge auto-discovered GitHub repositories and matched local clones with explicit `config.repos` overrides.
 */
export function mergeDiscoveredRepos(
  config,
  githubRepos = [],
  localCloneMap = new Map(),
  { managedReposDir = path.join(__dirname, '.repos') } = {},
) {
  const autoCfg = normalizeAutoDiscoverConfig(config);
  const allowedActor = String(config?.allowedActor || 'qiezixin-peng').trim().toLowerCase();
  const explicitRepos = Array.isArray(config?.repos) ? config.repos : [];
  const overrideMap = new Map();
  for (const r of explicitRepos) {
    if (r?.repo) overrideMap.set(String(r.repo).trim().toLowerCase(), r);
  }

  const merged = new Map();

  for (const ghRepo of githubRepos || []) {
    const fullName = String(ghRepo.full_name || ghRepo.repo || '').trim();
    if (!fullName || !fullName.includes('/')) continue;
    const key = fullName.toLowerCase();
    const override = overrideMap.get(key) || null;
    const owner = String(ghRepo.owner?.login || fullName.split('/')[0]).trim();
    const shortName = fullName.split('/').pop();
    const isOwner = owner.toLowerCase() === allowedActor;
    const isArchived = Boolean(ghRepo.archived);
    const isFork = Boolean(ghRepo.fork);
    const isBackup = isBackupLikeRepoName(shortName);

    if (!override) {
      if (!isOwner && !autoCfg.includeCollaborator) continue;
      if (isFork && !autoCfg.includeForks) continue;
      if (isArchived && !autoCfg.includeArchived) continue;
    }

    const managedPath = path.join(managedReposDir, fullName.replace('/', '--'));
    const hasManagedClone = fs.existsSync(path.join(managedPath, '.git'));
    const overridePath = override?.localPath ? String(override.localPath).trim() : '';
    const scannedPath = localCloneMap.get(key)?.localPath || '';
    const localPath = overridePath || scannedPath || (hasManagedClone ? managedPath : '');
    const hasLocalClone = Boolean(localPath && fs.existsSync(localPath));
    const canPush = ghRepo.permissions?.push !== false;
    const defaultCanDev = Boolean(isOwner && !isArchived && !isBackup && canPush);
    const defaultBranch = override?.defaultBranch || ghRepo.default_branch || 'main';

    const entry = override
      ? {
          ...override,
          repo: override.repo || fullName,
          shortName,
          owner,
          defaultBranch,
          localPath,
          autoDiscovered: false,
          hasLocalClone,
          cloneTargetDir: managedPath,
          isPrivate: Boolean(ghRepo.private),
          isFork,
          isArchived,
          updatedAt: ghRepo.updated_at || override.updatedAt || '',
          openIssuesHint: Number(ghRepo.open_issues_count ?? 0),
        }
      : {
          repo: fullName,
          shortName,
          owner,
          localPath,
          defaultBranch,
          stage: isArchived
            ? 'archived'
            : isBackup
              ? 'backup'
              : !isOwner
                ? 'collab'
                : hasLocalClone
                  ? 'dev'
                  : 'cloud',
          modes: defaultCanDev ? ['plan', 'implement'] : [],
          bootstrap: 'none',
          enabled: defaultCanDev,
          readOnly: !defaultCanDev,
          dashboardOnly: !defaultCanDev,
          autoDiscovered: true,
          hasLocalClone,
          cloneTargetDir: managedPath,
          isPrivate: Boolean(ghRepo.private),
          isFork,
          isArchived,
          updatedAt: ghRepo.updated_at || '',
          openIssuesHint: Number(ghRepo.open_issues_count ?? 0),
        };

    entry.canDevelop = computeCanDevelop(entry);
    merged.set(key, entry);
  }

  for (const explicit of explicitRepos) {
    if (!explicit?.repo) continue;
    const key = String(explicit.repo).trim().toLowerCase();
    if (merged.has(key)) continue;

    const shortName = explicit.repo.split('/').pop();
    const owner = explicit.repo.split('/')[0];
    const managedPath = path.join(managedReposDir, explicit.repo.replace('/', '--'));
    const hasManagedClone = fs.existsSync(path.join(managedPath, '.git'));
    const localPath = explicit.localPath || localCloneMap.get(key)?.localPath || (hasManagedClone ? managedPath : '');
    const hasLocalClone = Boolean(localPath && fs.existsSync(localPath));

    const entry = {
      ...explicit,
      shortName,
      owner,
      defaultBranch: explicit.defaultBranch || 'main',
      localPath,
      autoDiscovered: false,
      hasLocalClone,
      cloneTargetDir: managedPath,
    };
    entry.canDevelop = computeCanDevelop(entry);
    merged.set(key, entry);
  }

  const results = [...merged.values()];
  const rankOf = (r) => {
    if (r.canDevelop && (r.hasLocalClone || Number(r.openIssuesHint || 0) > 0)) return 0;
    if (r.canDevelop) return 1;
    return 2;
  };
  results.sort((a, b) => {
    const rDiff = rankOf(a) - rankOf(b);
    if (rDiff !== 0) return rDiff;
    const tDiff = (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
    if (tDiff !== 0) return tDiff;
    return String(a.shortName || a.repo).localeCompare(String(b.shortName || b.repo));
  });
  return results;
}

function ghFetchUserReposAsync() {
  return new Promise((resolve) => {
    const endpoint = 'user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member';
    execFile(
      'gh',
      ['api', '--paginate', '--slurp', endpoint],
      { timeout: 25000, windowsHide: true, encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, repos: [], error: stderr?.trim() || err.message });
          return;
        }
        try {
          const raw = JSON.parse(stdout || '[]');
          const flat = Array.isArray(raw) ? raw.flat() : [];
          const seen = new Set();
          const deduped = [];
          for (const item of flat) {
            const k = String(item?.full_name || '').trim().toLowerCase();
            if (!k || seen.has(k)) continue;
            seen.add(k);
            deduped.push(item);
          }
          resolve({ ok: true, repos: deduped, error: null });
        } catch (parseErr) {
          resolve({ ok: false, repos: [], error: parseErr.message });
        }
      },
    );
  });
}

function buildMeta(repos, enabled, githubSynced, error = null) {
  let ownedDevCount = 0;
  let localCloneCount = 0;
  let cloudOnlyCount = 0;
  let collabCount = 0;
  for (const r of repos) {
    if (r.hasLocalClone) localCloneCount += 1;
    if (r.canDevelop) {
      ownedDevCount += 1;
      if (!r.hasLocalClone) cloudOnlyCount += 1;
    } else {
      collabCount += 1;
    }
  }
  return {
    enabled,
    githubSynced,
    error,
    totalCount: repos.length,
    ownedDevCount,
    localCloneCount,
    cloudOnlyCount,
    collabCount,
    syncedAt: new Date().toISOString(),
  };
}

/**
 * Discover all accessible GitHub repositories and local clones, merging cleanly with explicit config overrides.
 */
export async function discoverAllRepos(
  config,
  { forceRefresh = false, baseDir = __dirname, ghFetchReposFn = null, runCommandFn = runCommand } = {},
) {
  const autoCfg = normalizeAutoDiscoverConfig(config, baseDir);
  if (!autoCfg.enabled) {
    const staticMerged = mergeDiscoveredRepos(config, [], new Map(), {
      managedReposDir: autoCfg.managedReposDir,
    });
    return {
      repos: staticMerged,
      meta: buildMeta(staticMerged, false, false, null),
    };
  }

  const cacheKey = JSON.stringify({
    actor: config?.allowedActor || '',
    roots: autoCfg.scanRoots,
    managed: autoCfg.managedReposDir,
    explicitCount: (config?.repos || []).length,
  });

  if (!forceRefresh && !ghFetchReposFn) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < autoCfg.ttlMs) {
      return cached.result;
    }
  }

  const ghRes = ghFetchReposFn ? await ghFetchReposFn() : await ghFetchUserReposAsync();
  const githubRepos = Array.isArray(ghRes) ? ghRes : Array.isArray(ghRes?.repos) ? ghRes.repos : [];
  const githubSynced = Array.isArray(ghRes) ? true : Boolean(ghRes?.ok);
  const ghError = Array.isArray(ghRes) ? null : ghRes?.error || null;

  const localCloneMap = scanLocalGitClones(autoCfg.scanRoots, { maxDepth: 3, runCommandFn });
  const repos = mergeDiscoveredRepos(config, githubRepos, localCloneMap, {
    managedReposDir: autoCfg.managedReposDir,
  });
  const result = {
    repos,
    meta: buildMeta(repos, true, githubSynced, ghError),
  };

  if (!ghFetchReposFn) {
    discoveryCache.set(cacheKey, { ts: Date.now(), result });
  }
  return result;
}

/**
 * Ensure a local Git clone exists for `repoCfg`, automatically cloning cloud-only repos into `.repos/` on demand.
 */
export function ensureLocalRepoClone(
  repoCfg,
  { managedReposDir = path.join(__dirname, '.repos'), runCommandFn = runCommand } = {},
) {
  const existingPath = String(repoCfg?.localPath || '').trim();
  if (existingPath && fs.existsSync(path.join(existingPath, '.git'))) {
    return existingPath;
  }

  const slug = String(repoCfg?.repo || '').trim();
  if (!GITHUB_SLUG_RE.test(slug) || slug.includes('..')) {
    throw new Error(`非法或不完整的 GitHub 仓库标识: ${slug || '(empty)'}`);
  }

  const targetDir = path.join(managedReposDir, slug.replace('/', '--'));
  if (fs.existsSync(path.join(targetDir, '.git'))) {
    return targetDir;
  }

  fs.mkdirSync(managedReposDir, { recursive: true });
  runCommandFn('gh', ['repo', 'clone', slug, targetDir], { timeoutMs: 180000 });
  return targetDir;
}
