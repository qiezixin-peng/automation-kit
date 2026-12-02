#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addProjectDraftIssue,
  archiveProjectItem,
  deriveProjectStage,
  deriveProjectStatus,
  loadProjectMetadata,
  syncItemToProject,
  unarchiveProjectItem,
  updateProjectDraftIssue,
} from './project-sync.mjs';
import { discoverAllRepos } from './repo-discovery.mjs';
import { ghJson } from './antigravity-worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_ACTIVE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DONE_KEEP_MS = 48 * 60 * 60 * 1000;
const T3_MARKER_RE = /<!--\s*t3-thread:([^\s>]+)\s*-->/;
const ACTIVE_STATUSES = new Set(['running', 'waiting', 'starting', 'queued', 'preparing']);
const SKIP_TITLE_RE = /监控.*qBittorrent|同步.*Project\s*#?1|同步.*看板/i;

function normalizePath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * Resolve which GitHub `owner/repo` a T3 Code thread corresponds to, using linked PRs,
 * project git identity, local workspace path, or repo short name hints in the title.
 */
export function extractRepoForT3Thread(thread, projectsById = new Map(), discoveredRepos = []) {
  const prs = Array.isArray(thread?.pullRequests) ? thread.pullRequests : [];
  const openPr = prs.find((p) => p?.state === 'open') || prs[0];
  if (openPr?.repository) {
    const matched = (discoveredRepos || []).find((r) => r.repo.toLowerCase() === String(openPr.repository).toLowerCase());
    return matched?.repo || openPr.repository;
  }

  const project = thread?.projectId ? projectsById.get(thread.projectId) : null;
  const repoIdent = project?.repositoryIdentity;
  if (repoIdent) {
    const originName = repoIdent.origin?.displayName || repoIdent.displayName;
    if (originName && originName.includes('/')) {
      const matched = (discoveredRepos || []).find((r) => r.repo.toLowerCase() === originName.toLowerCase());
      return matched?.repo || originName;
    }
  }

  const wsRoot = normalizePath(project?.workspaceRoot);
  if (wsRoot) {
    const pathMatch = (discoveredRepos || []).find((r) => {
      const lp = normalizePath(r.localPath);
      return lp && (wsRoot === lp || wsRoot.startsWith(`${lp}/`));
    });
    if (pathMatch) return pathMatch.repo;
  }

  const titleLower = String(thread?.title || '').toLowerCase();
  if (titleLower) {
    const sorted = [...(discoveredRepos || [])].sort(
      (a, b) => (b.shortName || b.repo).length - (a.shortName || a.repo).length,
    );
    for (const r of sorted) {
      const s = String(r.shortName || r.repo.split('/').pop()).toLowerCase();
      if (s.length >= 4 && titleLower.includes(s)) {
        return r.repo;
      }
    }
  }
  return null;
}

/**
 * Derive GitHub Project #1 status column from a T3 Code thread's live state.
 */
export function deriveT3CardStatus(thread, { nowMs = Date.now(), maxDoneKeepMs = MAX_DONE_KEEP_MS } = {}) {
  if (!thread || typeof thread !== 'object') return null;
  if (thread.settled) return 'Done';
  if (thread.status === 'failed') return 'Blocked';
  if (ACTIVE_STATUSES.has(thread.status)) return 'In Progress';
  if ((thread.openPullRequestCount || 0) > 0) return 'Waiting Review';

  if (thread.status === 'completed' || thread.status === 'idle' || thread.status === 'interrupted') {
    const updatedMs = Date.parse(thread.updatedAt || thread.createdAt || '') || 0;
    if (updatedMs > 0 && nowMs - updatedMs <= maxDoneKeepMs) {
      return 'Done';
    }
  }
  return null;
}

function isScratchOrNonCodeThread(thread, matchedRepo, projectsById) {
  if ((thread.openPullRequestCount || 0) > 0 || matchedRepo) return false;
  const project = thread?.projectId ? projectsById.get(thread.projectId) : null;
  if (!project) return true;
  if (project.repositoryIdentity) return false;
  const root = normalizePath(project.workspaceRoot);
  return !root || root.endsWith('/.t3/scratch') || project.title === 'No project';
}

/**
 * Filter T3 Code threads down to active/recent engineering work appropriate for Project #1.
 */
export function selectSyncableT3Threads(
  threads = [],
  {
    projectsById = new Map(),
    discoveredRepos = [],
    existingThreadIds = new Set(),
    nowMs = Date.now(),
    maxActiveAgeMs = MAX_ACTIVE_AGE_MS,
  } = {},
) {
  const selected = [];
  for (const t of threads || []) {
    if (!t || !t.threadId) continue;
    if (t.parentThreadId) continue;
    if (t.creationSource === 'scheduled') continue;
    if (SKIP_TITLE_RE.test(String(t.title || ''))) continue;

    const alreadyOnBoard = existingThreadIds.has(t.threadId);
    if (t.settled && !alreadyOnBoard) continue;

    const updatedMs = Date.parse(t.updatedAt || t.createdAt || '') || 0;
    const isActivelyRunning = ACTIVE_STATUSES.has(t.status) || t.status === 'failed' || (t.openPullRequestCount || 0) > 0;
    if (!alreadyOnBoard && !isActivelyRunning && updatedMs > 0 && nowMs - updatedMs > maxActiveAgeMs) {
      continue;
    }

    const matchedRepo = extractRepoForT3Thread(t, projectsById, discoveredRepos);
    if (!alreadyOnBoard && isScratchOrNonCodeThread(t, matchedRepo, projectsById)) {
      continue;
    }

    const status = deriveT3CardStatus(t, { nowMs });
    if (!status && !alreadyOnBoard) continue;

    selected.push({
      thread: t,
      matchedRepo,
      status: status || 'Done',
    });
  }
  return selected;
}

function buildT3CardContent({ thread, matchedRepo, projectsById }) {
  const project = thread.projectId ? projectsById.get(thread.projectId) : null;
  const shortRepo = matchedRepo ? matchedRepo.split('/').pop() : project?.title && project.title !== 'No project' ? project.title : '';
  const cleanTitle = String(thread.title || 'T3 Code Task').replace(/[\r\n]+/g, ' ').trim();
  const cardTitle = shortRepo && !cleanTitle.toLowerCase().includes(shortRepo.toLowerCase())
    ? `[T3 · ${shortRepo}] ${cleanTitle}`.slice(0, 120)
    : `[T3] ${cleanTitle}`.slice(0, 120);

  const prs = Array.isArray(thread.pullRequests) ? thread.pullRequests : [];
  const prLines = prs.map((p) => `- PR #${p.number} (${p.state}): ${p.url}`);
  const pendingBg = Array.isArray(thread.pendingBackgroundTasks) ? thread.pendingBackgroundTasks : [];
  const bgLines = pendingBg.slice(0, 3).map((b) => `- 后台子任务: ${b.description || b.kind}`);

  const cardBody = [
    `> 由 T3 Code 本地开发会话自动同步至 GitHub Project #1`,
    ``,
    `- **线程**：${cleanTitle}`,
    `- **运行状态**：\`${thread.status || 'unknown'}\`${thread.settled ? ' (settled)' : ''}`,
    matchedRepo ? `- **关联仓库**：\`${matchedRepo}\`` : '',
    project?.workspaceRoot ? `- **工作区**：\`${project.workspaceRoot}\`` : '',
    thread.model ? `- **当前模型**：\`${thread.providerInstanceId || 'agent'}/${thread.model}\`` : '',
    thread.updatedAt ? `- **最近活跃**：${thread.updatedAt}` : '',
    ...prLines,
    ...bgLines,
    ``,
    `<!-- t3-thread:${thread.threadId} -->`,
  ]
    .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
    .join('\n');

  return { cardTitle, cardBody };
}

const defaultProjectOps = {
  loadProjectMetadata,
  addProjectDraftIssue,
  updateProjectDraftIssue,
  syncItemToProject,
  archiveProjectItem,
  unarchiveProjectItem,
  resolvePrNodeId: (prUrl) => {
    try {
      const info = ghJson(['pr', 'view', prUrl, '--json', 'id,state,isDraft']);
      return info || null;
    } catch {
      return null;
    }
  },
};

/**
 * Synchronize active T3 Code development threads and their linked open PRs onto GitHub Project #1.
 */
export async function syncT3ThreadsToProject({
  config = {},
  threads = [],
  projects = [],
  discoveredRepos = [],
  projectOps = defaultProjectOps,
  nowMs = Date.now(),
} = {}) {
  const owner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
  const number = Number(config.project?.number ?? 1);
  const projectMeta = projectOps.loadProjectMetadata(owner, number);

  const projectsById = new Map((projects || []).map((p) => [p.id, p]));
  const reposBySlug = new Map((discoveredRepos || []).map((r) => [r.repo.toLowerCase(), r]));

  const existingByThreadId = new Map();
  for (const item of projectMeta.items || []) {
    if (item.itemType !== 'DRAFT_ISSUE') continue;
    const match = String(item.body || '').match(T3_MARKER_RE);
    if (match && match[1]) {
      existingByThreadId.set(match[1], item);
    }
  }

  const syncList = selectSyncableT3Threads(threads, {
    projectsById,
    discoveredRepos,
    existingThreadIds: new Set(existingByThreadId.keys()),
    nowMs,
  });

  let createdCount = 0;
  let updatedCount = 0;
  let archivedCount = 0;
  let syncedPrCount = 0;

  for (const { thread, matchedRepo, status } of syncList) {
    const repoCfg = matchedRepo ? reposBySlug.get(matchedRepo.toLowerCase()) : null;
    const stageName = deriveProjectStage(repoCfg || { stage: 'dev' });
    const { cardTitle, cardBody } = buildT3CardContent({ thread, matchedRepo, projectsById });
    const existing = existingByThreadId.get(thread.threadId);

    if (existing) {
      if (existing.isArchived && !thread.settled && projectOps.unarchiveProjectItem) {
        projectOps.unarchiveProjectItem({ projectMeta, itemId: existing.id });
      }
      const changed =
        existing.title !== cardTitle ||
        existing.body !== cardBody ||
        existing.currentStatus !== status ||
        (existing.isArchived && !thread.settled);

      if (changed) {
        projectOps.updateProjectDraftIssue({
          projectMeta,
          itemId: existing.id,
          draftIssueId: existing.draftIssueId,
          title: cardTitle,
          body: cardBody,
          statusName: status,
          stageName,
        });
        updatedCount += 1;
      }

      if (thread.settled && !existing.isArchived) {
        projectOps.archiveProjectItem({ projectMeta, itemId: existing.id });
        archivedCount += 1;
      }
    } else {
      projectOps.addProjectDraftIssue({
        projectMeta,
        title: cardTitle,
        body: cardBody,
        statusName: status,
        stageName,
      });
      createdCount += 1;
    }

    for (const pr of Array.isArray(thread.pullRequests) ? thread.pullRequests : []) {
      if (pr?.state !== 'open' || !pr?.url) continue;
      const prInfo = projectOps.resolvePrNodeId ? projectOps.resolvePrNodeId(pr.url) : null;
      if (prInfo?.id && !projectMeta.itemsByContentId.has(prInfo.id)) {
        const prStatus = deriveProjectStatus({
          state: prInfo.state || 'OPEN',
          isPullRequest: true,
          isDraft: Boolean(prInfo.isDraft),
        });
        projectOps.syncItemToProject({
          projectMeta,
          contentNodeId: prInfo.id,
          statusName: prStatus,
          stageName,
        });
        syncedPrCount += 1;
      }
    }
  }

  return {
    ok: true,
    projectUrl: projectMeta.url,
    evaluatedThreads: (threads || []).length,
    syncedThreads: syncList.length,
    createdCount,
    updatedCount,
    archivedCount,
    syncedPrCount,
  };
}

function parseCliArgs(argv) {
  const opts = {
    configPath: path.join(__dirname, 'repos.local.json'),
    inputFile: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config' && i + 1 < argv.length) {
      i += 1;
      opts.configPath = path.resolve(argv[i]);
    } else if (arg === '--input' && i + 1 < argv.length) {
      i += 1;
      opts.inputFile = path.resolve(argv[i]);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();

if (isEntryPoint) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    const config = JSON.parse(fs.readFileSync(opts.configPath, 'utf8'));
    const rawJson = opts.inputFile
      ? fs.readFileSync(opts.inputFile, 'utf8')
      : fs.readFileSync(0, 'utf8');
    const payload = JSON.parse(rawJson || '{}');
    const threads = Array.isArray(payload.threads) ? payload.threads : Array.isArray(payload) ? payload : [];
    const projects = Array.isArray(payload.projects) ? payload.projects : [];
    const discovery = await discoverAllRepos(config, { baseDir: __dirname });
    const summary = await syncT3ThreadsToProject({
      config,
      threads,
      projects,
      discoveredRepos: discovery.repos,
    });
    console.log(JSON.stringify(summary, null, 2));
  })().catch((err) => {
    console.error(`[t3-board-sync] ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
