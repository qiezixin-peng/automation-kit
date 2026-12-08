#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runCommand } from './antigravity-worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DISCOVERY_TTL_MS = 300_000;
const DEFAULT_FRESH_REPO_AGE_MS = 14 * 24 * 60 * 60 * 1000;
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
 * Load persisted active-development repository overrides (`.state/active-dev-repos.json`).
 */
export function loadActiveDevRepos(filePath) {
  const empty = { updatedAt: null, handoffEnabledSince: null, repos: {} };
  if (!filePath || !fs.existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        updatedAt: parsed.updatedAt || null,
        handoffEnabledSince: parsed.handoffEnabledSince || null,
        repos: parsed.repos && typeof parsed.repos === 'object' ? parsed.repos : {},
      };
    }
  } catch {
    // Fall back cleanly.
  }
  return empty;
}

/**
 * Persist active-development repository overrides atomically via temp file + rename.
 */
export function saveActiveDevRepos(filePath, data = {}) {
  if (!filePath) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = {
    updatedAt: data?.updatedAt || new Date().toISOString(),
    handoffEnabledSince: data?.handoffEnabledSince || null,
    repos: data?.repos && typeof data.repos === 'object' ? data.repos : {},
  };
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function applyActiveDevPromotion(
  entry,
  { hasActiveT3Thread = false, isFreshNewOwnedRepo = false, isOwner = true, isCollaborator = false, isBackup = false, isArchived = false } = {},
) {
  if (!entry || isArchived || isBackup || entry.isThirdPartyMirror === true || entry.stage === 'backup') return entry;
  if (entry.enabled === false || entry.dashboardOnly === true || entry.readOnly === true) return entry;
  if (!hasActiveT3Thread && !isFreshNewOwnedRepo) return entry;

  if (entry.stage !== 'infra') {
    entry.stage = 'dev';
  }
  entry.promotedBy = hasActiveT3Thread ? 't3_active' : 'fresh_repo';
  if (isOwner && !isCollaborator && entry.canPush !== false) {
    entry.autonomyMode = entry.autonomyMode || 'sandbox';
    entry.sandboxBranch = entry.sandboxBranch || 'ai/dev';
    entry.useIsolatedClone = true;
    if (entry.prBabysitter === undefined) {
      entry.prBabysitter = true;
    }
  }
  return entry;
}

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

const THIRD_PARTY_BACKUP_DESC_RE =
  /私有备份|独立备份|源码备份|只读备份|镜像备份|项目备份|\b(?:private\s+mirror|mirror\s+of|source\s+backup|private\s+backup|backup\s+of|upstream\s+archive|v\d[\w.-]*\s+archive|read[- ]?only\s+(?:mirror|backup|clone))\b/i;
const THIRD_PARTY_BACKUP_TOPICS = new Set([
  'backup',
  'mirror',
  'archive',
  'third-party-backup',
  'clone',
  'readonly-mirror',
]);

/**
 * Return true if a short repository name represents a mirror/archive/backup repository.
 */
export function isBackupLikeRepoName(shortName) {
  return /^(?:backup[-_]|.*[-_]backup$|mirror[-_]|.*[-_]mirror$)/i.test(String(shortName || '').trim());
}

/**
 * Return true if a GitHub repository payload is a third-party clone, mirror, archive, or fork
 * that should never be tracked as the user's own development or maintenance project.
 */
export function isThirdPartyMirrorOrBackup(ghRepo) {
  if (!ghRepo || typeof ghRepo !== 'object') return false;
  if (ghRepo.fork) return true;
  const fullName = String(ghRepo.full_name || ghRepo.repo || '').trim();
  const shortName = String(ghRepo.name || fullName.split('/').pop() || '').trim();
  if (isBackupLikeRepoName(shortName)) return true;

  const desc = String(ghRepo.description || '').trim();
  if (desc && THIRD_PARTY_BACKUP_DESC_RE.test(desc)) return true;

  const topics = Array.isArray(ghRepo.topics) ? ghRepo.topics : [];
  if (topics.some((t) => THIRD_PARTY_BACKUP_TOPICS.has(String(t || '').trim().toLowerCase()))) {
    return true;
  }
  return false;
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
  { managedReposDir = path.join(__dirname, '.repos'), activeDevRepos = null, nowMs = Date.now() } = {},
) {
  const autoCfg = normalizeAutoDiscoverConfig(config);
  const activeDevMap =
    activeDevRepos && typeof activeDevRepos.repos === 'object' ? activeDevRepos.repos : activeDevRepos || {};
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
    const isThirdPartyMirror = !override && isThirdPartyMirrorOrBackup(ghRepo);
    const isMirrorOrBackup = isBackup || isThirdPartyMirror;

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
    const hasIssues = ghRepo.has_issues !== false;
    const isCollaborator = !isOwner;
    const useIsolatedClone = Boolean(
      override?.useIsolatedClone || isCollaborator || shortName.toLowerCase() === 'automation-kit',
    );
    const defaultCanDev = Boolean(!isArchived && canPush && !isMirrorOrBackup);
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
          canPush,
          hasIssues,
          isCollaborator,
          useIsolatedClone,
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
            : isMirrorOrBackup
              ? 'backup'
              : isCollaborator
                ? 'collab'
                : hasLocalClone
                  ? 'dev'
                  : 'cloud',
          modes: defaultCanDev ? ['plan', 'implement'] : [],
          bootstrap: 'none',
          enabled: defaultCanDev,
          readOnly: !defaultCanDev,
          dashboardOnly: !defaultCanDev,
          ...(isMirrorOrBackup
            ? {
                isThirdPartyMirror: true,
                projectSync: false,
                proactiveScout: false,
                prBabysitter: false,
              }
            : { isThirdPartyMirror: false }),
          autoDiscovered: true,
          hasLocalClone,
          cloneTargetDir: managedPath,
          canPush,
          hasIssues,
          isCollaborator,
          useIsolatedClone,
          isPrivate: Boolean(ghRepo.private),
          isFork,
          isArchived,
          updatedAt: ghRepo.updated_at || '',
          openIssuesHint: Number(ghRepo.open_issues_count ?? 0),
        };

    const createdMs = Date.parse(ghRepo.created_at || '') || 0;
    const hasActiveT3Thread = Boolean(activeDevMap[key]);
    const isFreshNewOwnedRepo = Boolean(
      !override &&
        isOwner &&
        !isFork &&
        !isMirrorOrBackup &&
        !isArchived &&
        createdMs > 0 &&
        nowMs - createdMs <= DEFAULT_FRESH_REPO_AGE_MS,
    );
    applyActiveDevPromotion(entry, {
      hasActiveT3Thread,
      isFreshNewOwnedRepo,
      isOwner,
      isCollaborator,
      isBackup: isMirrorOrBackup,
      isArchived,
    });
    entry.canDevelop = computeCanDevelop(entry);
    merged.set(key, entry);
  }

  for (const explicit of explicitRepos) {
    if (!explicit?.repo) continue;
    const key = String(explicit.repo).trim().toLowerCase();
    if (merged.has(key)) continue;

    const shortName = explicit.repo.split('/').pop();
    const owner = explicit.repo.split('/')[0];
    const isOwner = owner.toLowerCase() === allowedActor;
    const isCollaborator = explicit.isCollaborator ?? !isOwner;
    const isBackup = isBackupLikeRepoName(shortName);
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
      canPush: explicit.canPush !== false,
      hasIssues: explicit.hasIssues !== false,
      isCollaborator,
      useIsolatedClone: Boolean(
        explicit.useIsolatedClone || isCollaborator || shortName.toLowerCase() === 'automation-kit',
      ),
    };
    applyActiveDevPromotion(entry, {
      hasActiveT3Thread: Boolean(activeDevMap[key]),
      isFreshNewOwnedRepo: false,
      isOwner,
      isCollaborator,
      isBackup,
      isArchived: Boolean(explicit.isArchived),
    });
    entry.canDevelop = computeCanDevelop(entry);
    merged.set(key, entry);
  }

  if ((!Array.isArray(githubRepos) || githubRepos.length === 0) && localCloneMap instanceof Map) {
    for (const [key, localEntry] of localCloneMap.entries()) {
      if (merged.has(key)) continue;
      const fullName = String(localEntry?.repo || '').trim();
      if (!GITHUB_SLUG_RE.test(fullName)) continue;

      const [owner, shortName] = fullName.split('/');
      const isOwner = owner.toLowerCase() === allowedActor;
      if (!isOwner) continue;

      const isBackup = isBackupLikeRepoName(shortName);
      const managedPath = path.join(managedReposDir, fullName.replace('/', '--'));
      const localPath = String(localEntry?.localPath || '').trim();
      const hasLocalClone = Boolean(localPath && fs.existsSync(localPath));
      const entry = {
        repo: fullName,
        shortName,
        owner,
        localPath,
        defaultBranch: 'main',
        stage: isBackup ? 'backup' : 'dev',
        modes: isBackup ? [] : ['plan', 'implement'],
        bootstrap: 'none',
        enabled: !isBackup,
        readOnly: isBackup,
        dashboardOnly: isBackup,
        ...(isBackup ? { isThirdPartyMirror: true, projectSync: false } : { isThirdPartyMirror: false }),
        autoDiscovered: true,
        hasLocalClone,
        cloneTargetDir: managedPath,
        canPush: true,
        hasIssues: true,
        isCollaborator: false,
        useIsolatedClone: shortName.toLowerCase() === 'automation-kit',
        isPrivate: false,
        isFork: false,
        isArchived: false,
        updatedAt: '',
        openIssuesHint: 0,
      };
      applyActiveDevPromotion(entry, {
        hasActiveT3Thread: Boolean(activeDevMap[key]),
        isFreshNewOwnedRepo: false,
        isOwner: true,
        isCollaborator: false,
        isBackup,
        isArchived: false,
      });
      entry.canDevelop = computeCanDevelop(entry);
      merged.set(key, entry);
    }
  }

  const results = [...merged.values()];
  const rankOf = (r) => (Number(r.openIssuesHint || 0) > 0 ? 0 : 1);
  results.sort((a, b) => {
    const rDiff = rankOf(a) - rankOf(b);
    if (rDiff !== 0) return rDiff;
    const tDiff = (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
    if (tDiff !== 0) return tDiff;
    return String(a.shortName || a.repo).localeCompare(String(b.shortName || b.repo));
  });
  return results;
}

const TRANSIENT_GH_ERROR_RE = /connectex|timeout|timed out|eof|reset|tls|dial tcp|socket|network|502|503|504/i;

function isTransientGhError(errorText) {
  return TRANSIENT_GH_ERROR_RE.test(String(errorText || ''));
}

function ghFetchUserReposOnce() {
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

async function ghFetchUserReposAsync({ maxAttempts = 3, retryDelayMs = 1500 } = {}) {
  let lastResult = { ok: false, repos: [], error: 'unknown error' };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    lastResult = await ghFetchUserReposOnce();
    if (lastResult.ok) return lastResult;
    if (attempt < maxAttempts && isTransientGhError(lastResult.error)) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      continue;
    }
    break;
  }
  return lastResult;
}

function readGithubReposDiskCache(cacheFilePath) {
  try {
    if (!cacheFilePath || !fs.existsSync(cacheFilePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
    return Array.isArray(parsed?.repos) ? parsed.repos : [];
  } catch {
    return [];
  }
}

function writeGithubReposDiskCache(cacheFilePath, repos) {
  try {
    if (!cacheFilePath || !Array.isArray(repos) || repos.length === 0) return;
    fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
    const tmpPath = `${cacheFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ savedAt: new Date().toISOString(), repos }), 'utf8');
    fs.renameSync(tmpPath, cacheFilePath);
  } catch {
    // Non-fatal cache write failure; live discovery result still succeeds.
  }
}

function buildMeta(repos, enabled, githubSynced, error = null, { usingCachedRepos = false } = {}) {
  let developableCount = 0;
  let readOnlyCount = 0;
  let localCloneCount = 0;
  let cloudOnlyCount = 0;
  let collabCount = 0;
  for (const r of repos) {
    if (r.hasLocalClone) localCloneCount += 1;
    else cloudOnlyCount += 1;
    if (r.isCollaborator) collabCount += 1;
    if (r.canDevelop) developableCount += 1;
    else readOnlyCount += 1;
  }
  return {
    enabled,
    githubSynced,
    usingCachedRepos: Boolean(usingCachedRepos),
    error,
    totalCount: repos.length,
    developableCount,
    readOnlyCount,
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
  {
    forceRefresh = false,
    baseDir = __dirname,
    cacheFilePath = null,
    activeDevPath = null,
    ghFetchReposFn = null,
    runCommandFn = runCommand,
  } = {},
) {
  const effectiveActiveDevPath = activeDevPath || path.join(baseDir, '.state', 'active-dev-repos.json');
  const activeDevRepos = loadActiveDevRepos(effectiveActiveDevPath);
  const autoCfg = normalizeAutoDiscoverConfig(config, baseDir);
  if (!autoCfg.enabled) {
    const staticMerged = mergeDiscoveredRepos(config, [], new Map(), {
      managedReposDir: autoCfg.managedReposDir,
      activeDevRepos,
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
    activeDevUpdatedAt: activeDevRepos.updatedAt || '',
    activeDevKeys: Object.keys(activeDevRepos.repos || {}).sort(),
  });

  if (!forceRefresh && !ghFetchReposFn) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.result;
    }
  }

  const diskCachePath = cacheFilePath || path.join(baseDir, '.state', 'github-repos-cache.json');
  const ghRes = ghFetchReposFn ? await ghFetchReposFn() : await ghFetchUserReposAsync();
  const githubRepos = Array.isArray(ghRes) ? ghRes : Array.isArray(ghRes?.repos) ? ghRes.repos : [];
  const githubSynced = Array.isArray(ghRes) ? true : Boolean(ghRes?.ok);
  const ghError = Array.isArray(ghRes) ? null : ghRes?.error || null;

  let effectiveGithubRepos = githubRepos;
  let usingCachedRepos = false;
  if (githubSynced && githubRepos.length > 0) {
    writeGithubReposDiskCache(diskCachePath, githubRepos);
  } else if (!githubSynced && githubRepos.length === 0) {
    const cachedRepos = readGithubReposDiskCache(diskCachePath);
    if (cachedRepos.length > 0) {
      effectiveGithubRepos = cachedRepos;
      usingCachedRepos = true;
    }
  }

  const localCloneMap = scanLocalGitClones(autoCfg.scanRoots, { maxDepth: 3, runCommandFn });
  const repos = mergeDiscoveredRepos(config, effectiveGithubRepos, localCloneMap, {
    managedReposDir: autoCfg.managedReposDir,
    activeDevRepos,
  });
  const result = {
    repos,
    meta: buildMeta(repos, true, githubSynced, ghError, { usingCachedRepos }),
  };

  if (!ghFetchReposFn) {
    const cacheTtlMs = githubSynced ? autoCfg.ttlMs : Math.min(autoCfg.ttlMs, 15_000);
    discoveryCache.set(cacheKey, { expiresAt: Date.now() + cacheTtlMs, result });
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
  if (!repoCfg?.useIsolatedClone && existingPath && fs.existsSync(path.join(existingPath, '.git'))) {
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
