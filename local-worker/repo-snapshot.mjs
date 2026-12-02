#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

import { isPidAlive, isSafeTargetBranchName, runCommand } from './antigravity-worker.mjs';
import {
  buildWorkstreamsForRepo,
  extractLinkedIssues,
  extractPrSummary,
  inspectLocalBranchDiff,
} from './branch-intelligence.mjs';
import { deriveProjectStatus } from './project-sync.mjs';

const MAX_DIFF_CHARS = 28_000;

/**
 * Execute an external CLI asynchronously without blocking the dashboard HTTP loop.
 */
export function execAsync(bin, args = [], { cwd = process.cwd(), timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const lowerBin = String(bin).toLowerCase();
    const useCmd = isWin && (lowerBin.endsWith('.cmd') || lowerBin.endsWith('.bat'));
    const execBin = useCmd ? process.env.ComSpec || 'cmd.exe' : bin;
    const execArgs = useCmd ? ['/d', '/c', bin, ...args] : args;

    execFile(
      execBin,
      execArgs,
      { cwd, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: stdout || '',
          stderr: stderr || '',
          error: err ? err.message : null,
        });
      },
    );
  });
}

/**
 * Invoke `gh api <endpoint>` asynchronously and return parsed JSON, or `null` on failure.
 */
export async function ghApiJsonOrNull(endpoint) {
  const res = await execAsync('gh', ['api', endpoint], { timeoutMs: 20000 });
  if (!res.ok) return null;
  try {
    return JSON.parse(res.stdout || 'null');
  } catch {
    return null;
  }
}

/**
 * Run async worker jobs with bounded concurrency.
 */
export async function mapConcurrent(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runner()));
  return results;
}

/**
 * Return true when a PR author belongs to Dependabot automation.
 */
export function isDependabotAuthor(login) {
  return String(login || '').toLowerCase().includes('dependabot');
}

/**
 * Read and return up to `limit` newest JSONL log entries from worker log files.
 */
export function parseRecentLogs(logsDir, limit = 30) {
  if (!logsDir || !fs.existsSync(logsDir)) {
    return [];
  }
  const files = fs
    .readdirSync(logsDir)
    .filter((f) => /^worker-\d{8}\.jsonl$/.test(f))
    .sort()
    .reverse();

  const entries = [];
  for (const name of files) {
    const raw = fs.readFileSync(path.join(logsDir, name), 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Ignore truncated or invalid lines.
      }
      if (entries.length >= limit) {
        return entries;
      }
    }
  }
  return entries;
}

/**
 * Group normalized Issues and PRs into the 5 Kanban columns matching Project #1.
 */
export function groupKanbanItems(items = []) {
  const columns = {
    todo: [],
    in_progress: [],
    waiting_review: [],
    blocked: [],
    done_recent: [],
  };
  for (const item of items) {
    const status = item.statusName || deriveProjectStatus(item);
    if (status === 'Done') columns.done_recent.push(item);
    else if (status === 'Blocked') columns.blocked.push(item);
    else if (status === 'In Progress') columns.in_progress.push(item);
    else if (status === 'Waiting Review') columns.waiting_review.push(item);
    else columns.todo.push(item);
  }
  const byTimeDesc = (a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
  columns.done_recent = columns.done_recent.sort(byTimeDesc).slice(0, 12);
  return columns;
}

/**
 * Query Windows Task Scheduler state for the periodic worker task.
 */
export async function queryWindowsScheduledTask() {
  if (process.platform !== 'win32') {
    return { supported: false, exists: false, state: 'Unsupported' };
  }
  const psScript = `
    $t = Get-ScheduledTask -TaskName 'Antigravity-GitHub-Issue-Worker' -ErrorAction SilentlyContinue
    if (-not $t) { @{ exists = $false } | ConvertTo-Json -Compress; exit 0 }
    $info = Get-ScheduledTaskInfo -TaskName 'Antigravity-GitHub-Issue-Worker' -ErrorAction SilentlyContinue
    @{
      exists = $true
      state = [string]$t.State
      lastRunTime = if ($info -and $info.LastRunTime -gt [datetime]'2000-01-01') { $info.LastRunTime.ToString('o') } else { $null }
      nextRunTime = if ($info -and $info.NextRunTime -gt [datetime]'2000-01-01') { $info.NextRunTime.ToString('o') } else { $null }
      lastTaskResult = if ($info) { $info.LastTaskResult } else { $null }
    } | ConvertTo-Json -Compress
  `;
  const res = await execAsync('powershell.exe', ['-NoProfile', '-Command', psScript], { timeoutMs: 8000 });
  if (!res.ok) {
    return { supported: true, exists: false, state: 'Unknown', error: res.error };
  }
  try {
    return { supported: true, ...JSON.parse(res.stdout.trim()) };
  } catch {
    return { supported: true, exists: false, state: 'ParseError' };
  }
}

/**
 * Read current single-instance worker lockfile and verify PID liveness.
 */
export function readWorkerLockStatus(lockPath) {
  if (!fs.existsSync(lockPath)) {
    return { active: false, pid: null, startedAt: null };
  }
  try {
    const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const alive = Number.isInteger(info?.pid) && isPidAlive(info.pid);
    return { active: alive, pid: info?.pid || null, startedAt: info?.startedAt || null };
  } catch {
    return { active: false, pid: null, startedAt: null };
  }
}

/**
 * Normalize a GitHub Issue or PR into a compact Kanban card payload.
 */
export function normalizeKanbanCard(repoSnap, obj, kind) {
  const labels = (obj.labels || []).map((l) => l.name);
  const statusName = deriveProjectStatus({
    state: obj.state,
    labels,
    isPullRequest: kind === 'pr',
    isDraft: Boolean(obj.draft),
  });
  return {
    kind,
    repo: repoSnap.repo,
    shortRepo: repoSnap.repo.split('/').pop(),
    stage: repoSnap.stage,
    number: obj.number,
    title: obj.title,
    url: obj.html_url,
    labels,
    statusName,
    author: obj.user?.login || 'unknown',
    isDraft: Boolean(obj.draft),
    headBranch: obj.head?.ref || null,
    baseBranch: obj.base?.ref || null,
    updatedAt: obj.closed_at || obj.updated_at || obj.created_at || '',
  };
}

/**
 * Collect repository CI/Issue/PR status and enrich open fork workstreams from local git diffs.
 */
export async function collectRepoSnapshot(
  repoCfg,
  ideas = [],
  { lightweight = false, includeExtras = true, ghApiFn = ghApiJsonOrNull } = {},
) {
  const repo = repoCfg.repo;
  const branch = repoCfg.defaultBranch || 'main';
  const localExists = Boolean(repoCfg.localPath && fs.existsSync(repoCfg.localPath));
  const fetchCi = !lightweight && (includeExtras || !repoCfg.readOnly);
  const fetchExtras = !lightweight && includeExtras;

  const [gitBranchRes, gitStatusRes, ciData, healthData, openIssuesData, closedIssuesData, openPrsData] =
    await Promise.all([
      localExists
        ? execAsync('git', ['-C', repoCfg.localPath, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 8000 })
        : Promise.resolve({ ok: false, stdout: '' }),
      localExists
        ? execAsync('git', ['-C', repoCfg.localPath, 'status', '--short'], { timeoutMs: 8000 })
        : Promise.resolve({ ok: false, stdout: '' }),
      fetchCi
        ? ghApiFn(`repos/${repo}/actions/workflows/ci.yml/runs?branch=${encodeURIComponent(branch)}&per_page=1`)
        : Promise.resolve(null),
      fetchExtras
        ? ghApiFn(`repos/${repo}/actions/workflows/scheduled-health.yml/runs?per_page=1`)
        : Promise.resolve(null),
      lightweight ? Promise.resolve(null) : ghApiFn(`repos/${repo}/issues?state=open&per_page=50`),
      fetchExtras ? ghApiFn(`repos/${repo}/issues?state=closed&per_page=5`) : Promise.resolve(null),
      lightweight ? Promise.resolve(null) : ghApiFn(`repos/${repo}/pulls?state=open&per_page=50`),
    ]);

  const ciRun = ciData?.workflow_runs?.[0] || null;
  const healthRun = healthData?.workflow_runs?.[0] || null;
  const openIssues = (Array.isArray(openIssuesData) ? openIssuesData : []).filter((i) => !i.pull_request);
  const closedIssues = (Array.isArray(closedIssuesData) ? closedIssuesData : []).filter((i) => !i.pull_request);
  const allOpenPrs = Array.isArray(openPrsData) ? openPrsData : [];

  const reviewPrs = [];
  const dependabotPrs = [];
  for (const pr of allOpenPrs) {
    if (isDependabotAuthor(pr.user?.login)) dependabotPrs.push(pr);
    else reviewPrs.push(pr);
  }

  const openPrs = reviewPrs.map((pr) => ({
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    headBranch: pr.head?.ref || '',
    baseBranch: pr.base?.ref || branch,
    isDraft: Boolean(pr.draft),
    updatedAt: pr.updated_at || '',
    summary: extractPrSummary(pr.body, pr.title),
    linkedIssues: extractLinkedIssues(pr.body),
  }));

  const workstreams = buildWorkstreamsForRepo({
    repoCfg,
    openPrs: reviewPrs,
    ideas,
    includeUnmergedWithoutPr: true,
  });

  const dirtyLines = gitStatusRes.ok
    ? gitStatusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0)
    : [];

  return {
    repo,
    shortName: repoCfg.shortName || repo.split('/').pop(),
    owner: repoCfg.owner || repo.split('/')[0],
    stage: repoCfg.stage || 'maintenance',
    enabled: repoCfg.enabled !== false,
    readOnly: Boolean(repoCfg.readOnly),
    dashboardOnly: Boolean(repoCfg.dashboardOnly),
    autoDiscovered: Boolean(repoCfg.autoDiscovered),
    hasLocalClone: localExists,
    hasIssues: repoCfg.hasIssues !== false,
    canPush: repoCfg.canPush !== false,
    isCollaborator: Boolean(repoCfg.isCollaborator),
    useIsolatedClone: Boolean(repoCfg.useIsolatedClone),
    isPrivate: Boolean(repoCfg.isPrivate),
    isFork: Boolean(repoCfg.isFork),
    isArchived: Boolean(repoCfg.isArchived),
    updatedAt: repoCfg.updatedAt || '',
    openIssuesHint: repoCfg.openIssuesHint ?? openIssues.length + allOpenPrs.length,
    detailLoaded: !lightweight && (includeExtras || !repoCfg.readOnly),
    canDevelop: Boolean(
      repoCfg.enabled !== false &&
        !repoCfg.dashboardOnly &&
        !repoCfg.readOnly &&
        (!Array.isArray(repoCfg.modes) || repoCfg.modes.includes('implement')),
    ),
    defaultBranch: branch,
    local: {
      exists: localExists,
      path: repoCfg.localPath || '',
      branch: gitBranchRes.ok ? gitBranchRes.stdout.trim() : null,
      dirtyCount: dirtyLines.length,
    },
    ci: ciRun
      ? {
          status: ciRun.status,
          conclusion: ciRun.conclusion,
          url: ciRun.html_url,
          updatedAt: ciRun.updated_at,
        }
      : null,
    health: healthRun
      ? {
          status: healthRun.status,
          conclusion: healthRun.conclusion,
          url: healthRun.html_url,
          updatedAt: healthRun.updated_at,
        }
      : null,
    opsAlertCount: openIssues.filter((i) => (i.labels || []).some((l) => l.name === 'type:ops')).length,
    openIssuesCount: openIssues.length,
    reviewPrsCount: reviewPrs.length,
    dependabotPrsCount: dependabotPrs.length,
    openPrs,
    workstreams,
    raw: { openIssues, closedIssues, reviewPrs, dependabotPrs },
  };
}

function moduleFromPath(relPath) {
  const parts = String(relPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return parts[0] || '';
  if ((parts[0] === 'src' || parts[0] === 'apps' || parts[0] === 'packages') && parts.length > 2) {
    return parts[1];
  }
  return parts[0];
}

/**
 * Collect on-demand commit history, changed files, overlap warnings, and bounded unified diff
 * for the slide-over Branch Detail drawer.
 */
export async function collectBranchDetail({
  repoCfg,
  branchName,
  openPr = null,
  siblingWorkstreams = [],
  ideas = [],
  ghApiFn = ghApiJsonOrNull,
  runCommandFn = runCommand,
}) {
  const defaultBranch = repoCfg.defaultBranch || 'main';
  const cleanBranch = String(branchName || '').trim();
  if (!isSafeTargetBranchName(cleanBranch, defaultBranch)) {
    throw new Error(`受保护主线或非法分支不允许查看详情: ${cleanBranch || '(empty)'}`);
  }

  const localDiff = inspectLocalBranchDiff(repoCfg.localPath, defaultBranch, cleanBranch, { runCommandFn });
  let commits = localDiff.commits;
  let files = localDiff.files;
  let totalAdded = localDiff.totalAdded;
  let totalDeleted = localDiff.totalDeleted;
  let modules = localDiff.modules;
  let aheadCount = localDiff.aheadCount;
  let behindCount = localDiff.behindCount;
  let diffText = '';
  let diffTruncated = false;

  if (localDiff.available && localDiff.baseRef && localDiff.headRef) {
    const fullDiffRes = runCommandFn(
      'git',
      ['-C', repoCfg.localPath, 'diff', '--no-color', `${localDiff.baseRef}...${localDiff.headRef}`],
      { allowFailure: true, timeoutMs: 12000 },
    );
    if (fullDiffRes.ok) {
      const rawDiff = String(fullDiffRes.stdout || '');
      diffTruncated = rawDiff.length > MAX_DIFF_CHARS;
      diffText = rawDiff.slice(0, MAX_DIFF_CHARS);
    }
  } else if (openPr?.number) {
    const [prFilesData, prCommitsData] = await Promise.all([
      ghApiFn(`repos/${repoCfg.repo}/pulls/${openPr.number}/files?per_page=30`),
      ghApiFn(`repos/${repoCfg.repo}/pulls/${openPr.number}/commits?per_page=15`),
    ]);

    if (Array.isArray(prFilesData)) {
      const modSet = new Set();
      files = [];
      totalAdded = 0;
      totalDeleted = 0;
      const patchChunks = [];

      for (const f of prFilesData) {
        const added = Number(f.additions) || 0;
        const deleted = Number(f.deletions) || 0;
        files.push({ path: f.filename, added, deleted });
        totalAdded += added;
        totalDeleted += deleted;
        const m = moduleFromPath(f.filename);
        if (m && modSet.size < 5) modSet.add(m);
        if (f.patch) {
          patchChunks.push(`diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}`);
        }
      }
      modules = [...modSet];
      const joinedPatch = patchChunks.join('\n\n');
      diffTruncated = joinedPatch.length > MAX_DIFF_CHARS;
      diffText = joinedPatch.slice(0, MAX_DIFF_CHARS);
    }

    if (Array.isArray(prCommitsData)) {
      commits = prCommitsData.slice(-12).reverse().map((c) => ({
        sha: String(c.sha || '').slice(0, 7),
        subject: String(c.commit?.message || '').split(/\r?\n/)[0].trim(),
        date: c.commit?.author?.date || '',
      }));
      aheadCount = prCommitsData.length;
    }
  }

  const fileSet = new Set(files.map((f) => f.path));
  const overlappingWith = [];
  if (fileSet.size > 0) {
    for (const sib of siblingWorkstreams || []) {
      if (!sib || sib.branch === cleanBranch) continue;
      const shared = (sib.files || []).map((f) => f.path).filter((p) => fileSet.has(p));
      if (shared.length > 0) {
        overlappingWith.push({
          branch: sib.branch,
          prNumber: sib.pr?.number ?? null,
          files: shared,
        });
      }
    }
  }

  const stackedIdeas = (ideas || [])
    .filter(
      (i) =>
        i &&
        i.repo === repoCfg.repo &&
        (i.branch === cleanBranch ||
          i.targetBranch === cleanBranch ||
          (openPr?.number && i.prNumber === openPr.number)),
    )
    .map((i) => ({
      id: i.id,
      title: i.spec?.title || String(i.rawIdea || '').slice(0, 80),
      stage: i.stage || 'queued',
      updatedAt: i.updatedAt || '',
    }));

  const summary =
    openPr?.summary ||
    extractPrSummary(openPr?.body, openPr?.title) ||
    commits[0]?.subject ||
    stackedIdeas[0]?.title ||
    cleanBranch;

  const canStack = Boolean(
    repoCfg.enabled !== false &&
      !repoCfg.dashboardOnly &&
      !repoCfg.readOnly &&
      (!Array.isArray(repoCfg.modes) || repoCfg.modes.includes('implement')),
  );

  return {
    repo: repoCfg.repo,
    shortName: repoCfg.repo.split('/').pop(),
    branch: cleanBranch,
    baseBranch: openPr?.baseBranch || defaultBranch,
    pr: openPr
      ? {
          number: openPr.number,
          title: openPr.title,
          url: openPr.url,
          isDraft: Boolean(openPr.isDraft),
          updatedAt: openPr.updatedAt || '',
          linkedIssues: openPr.linkedIssues || [],
        }
      : null,
    summary,
    commits,
    aheadCount,
    behindCount,
    files,
    totalAdded,
    totalDeleted,
    modules,
    stackedIdeas,
    overlappingWith,
    diffText,
    diffTruncated,
    canStack,
  };
}
