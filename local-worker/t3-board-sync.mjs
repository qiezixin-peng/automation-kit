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
  syncAllReposToProject,
  syncItemToProject,
  unarchiveProjectItem,
  updateProjectDraftIssue,
} from './project-sync.mjs';
import { discoverAllRepos, loadActiveDevRepos, saveActiveDevRepos } from './repo-discovery.mjs';
import { ghJson, isSafeTargetBranchName, redactSecrets, runCommand } from './antigravity-worker.mjs';
import { notifyIfBlocked } from './notifier.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_ACTIVE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DONE_KEEP_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_HANDOFF_IDLE_MS = 20 * 60 * 1000;
const T3_MARKER_RE = /<!--\s*t3-thread:([^\s>]+)\s*-->/;
const DRAFT_STATUS_MARKER = '<!-- autopilot-status -->';
const HANDOFF_READY_MARKER = '<!-- t3-handoff:ready -->';
const HANDOFF_UNPUSHED_MARKER = '<!-- t3-handoff:unpushed -->';
const HANDOFF_META_RE = /<!--\s*t3-handoff-meta:([A-Za-z0-9+/=_-]+)\s*-->/;
const REPO_SLUG_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const ACTIVE_STATUSES = new Set(['running', 'waiting', 'starting', 'queued', 'preparing']);
const SKIP_TITLE_RE = /监控.*qBittorrent|同步.*Project\s*#?1|同步.*看板/i;

/**
 * Return a collision-free thread key incorporating remote `environmentId` when present.
 */
export function buildThreadKey(thread) {
  const tid = String(thread?.threadId || '').trim();
  const envId = String(thread?.environmentId || '').trim();
  return envId ? `${envId}:${tid}` : tid;
}

/**
 * Decode structured T3 handoff metadata embedded inside a Project #1 Draft Issue body.
 */
export function parseT3HandoffMeta(body) {
  const match = String(body || '').match(HANDOFF_META_RE);
  if (!match?.[1]) return null;
  try {
    const json = Buffer.from(match[1], 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Return true only if a Draft Issue card is marked ready for autonomous T3 continuation.
 */
export function isHandoffReadyT3Card(body) {
  const text = String(body || '');
  return text.includes(HANDOFF_READY_MARKER) && parseT3HandoffMeta(text) !== null;
}

/**
 * Inspect local git workspace cleanliness and unpushed commits (read-only) so handoffs never collide with local WIP.
 */
export function inspectLocalWorkspaceGitState(workspaceRoot, runCommandFn = runCommand) {
  const empty = { ok: false, dirty: false, branch: null, unpushedCount: 0, hasUnpushedLocalWork: false };
  const root = String(workspaceRoot || '').trim();
  if (!root || !fs.existsSync(path.join(root, '.git'))) return empty;

  const stRes = runCommandFn('git', ['-C', root, 'status', '--porcelain'], { allowFailure: true, timeoutMs: 10000 });
  if (!stRes.ok) return empty;
  const dirty = Boolean(String(stRes.stdout || '').trim());

  const brRes = runCommandFn('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true, timeoutMs: 10000 });
  const rawBr = String(brRes.stdout || '').trim();
  const branch = brRes.ok && rawBr && rawBr !== 'HEAD' ? rawBr : null;

  let unpushedCount = 0;
  const upRes = runCommandFn('git', ['-C', root, 'rev-list', '--count', '@{u}..HEAD'], { allowFailure: true, timeoutMs: 10000 });
  if (upRes.ok) {
    unpushedCount = Number.parseInt(String(upRes.stdout || '0').trim(), 10) || 0;
  } else {
    for (const baseRef of ['origin/main', 'origin/master']) {
      const hasBase = runCommandFn('git', ['-C', root, 'show-ref', '--verify', '--quiet', `refs/remotes/${baseRef}`], {
        allowFailure: true,
        timeoutMs: 5000,
      }).ok;
      if (!hasBase) continue;
      const fallbackRes = runCommandFn('git', ['-C', root, 'rev-list', '--count', `${baseRef}..HEAD`], {
        allowFailure: true,
        timeoutMs: 10000,
      });
      if (fallbackRes.ok) {
        unpushedCount = Number.parseInt(String(fallbackRes.stdout || '0').trim(), 10) || 0;
        break;
      }
    }
    if (unpushedCount === 0 && branch) {
      const anyRemote = runCommandFn('git', ['-C', root, 'for-each-ref', '--count=1', 'refs/remotes/origin'], {
        allowFailure: true,
        timeoutMs: 5000,
      });
      if (anyRemote.ok && !String(anyRemote.stdout || '').trim()) {
        const localCommits = runCommandFn('git', ['-C', root, 'rev-list', '--count', 'HEAD'], {
          allowFailure: true,
          timeoutMs: 5000,
        });
        if (localCommits.ok) {
          unpushedCount = Number.parseInt(String(localCommits.stdout || '0').trim(), 10) || 0;
        }
      }
    }
  }

  return {
    ok: true,
    dirty,
    branch,
    unpushedCount,
    hasUnpushedLocalWork: dirty || unpushedCount > 0,
  };
}

/**
 * Load persisted T3 goal-extraction / handoff baseline state (`.state/t3-handoff-state.json`).
 */
export function loadT3HandoffState(statePath) {
  const empty = { updatedAt: null, handoffEnabledSince: null, threads: {} };
  if (!statePath || !fs.existsSync(statePath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        updatedAt: parsed.updatedAt || null,
        handoffEnabledSince: parsed.handoffEnabledSince || null,
        threads: parsed.threads && typeof parsed.threads === 'object' ? parsed.threads : {},
      };
    }
  } catch {
    // Fall back cleanly.
  }
  return empty;
}

/**
 * Save T3 handoff state atomically via temp file + rename.
 */
export function saveT3HandoffState(statePath, data = {}) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const payload = {
    updatedAt: new Date().toISOString(),
    handoffEnabledSince: data?.handoffEnabledSince || null,
    threads: data?.threads && typeof data.threads === 'object' ? data.threads : {},
  };
  const tmpFile = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpFile, statePath);
}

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
export function extractRepoForT3Thread(
  thread,
  projectsById = new Map(),
  discoveredRepos = [],
  goalAssessment = null,
) {
  const prs = Array.isArray(thread?.pullRequests) ? thread.pullRequests : [];
  const openPr = prs.find((p) => p?.state === 'open') || prs[0];
  if (openPr?.repository) {
    const matched = (discoveredRepos || []).find((r) => r.repo.toLowerCase() === String(openPr.repository).toLowerCase());
    return matched?.repo || openPr.repository;
  }

  const project = thread?.projectId
    ? (thread.environmentId && projectsById.get(`${thread.environmentId}:${thread.projectId}`)) ||
      projectsById.get(thread.projectId) ||
      null
    : null;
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

  const assessedSlug = String(goalAssessment?.repo || '').trim();
  if (assessedSlug && REPO_SLUG_RE.test(assessedSlug)) {
    const matched = (discoveredRepos || []).find((r) => r.repo.toLowerCase() === assessedSlug.toLowerCase());
    return matched?.repo || assessedSlug;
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

/**
 * Decide whether an unsettled T3 thread should stay display-only, wait in 20m grace window,
 * notify for unpushed WIP, preserve existing autopilot progress, or hand off to Todo.
 */
export function deriveT3HandoffDecision({
  thread,
  matchedRepo,
  assessment = null,
  handoffEnabledSinceMs = 0,
  autopilotHandled = null,
  nowMs = Date.now(),
  idleMs = DEFAULT_HANDOFF_IDLE_MS,
} = {}) {
  const currentRunId = String(thread?.latestRunId || thread?.updatedAt || '').trim();
  if (!matchedRepo) {
    return {
      mode: 'non_repo',
      status: deriveT3CardStatus(thread, { nowMs }),
      activeDev: false,
      handoffMarker: null,
      preserveExistingCard: false,
    };
  }
  if (thread?.settled) {
    return { mode: 'done', status: 'Done', activeDev: false, handoffMarker: null, preserveExistingCard: false };
  }
  if (ACTIVE_STATUSES.has(thread?.status)) {
    return { mode: 'active_in_t3', status: 'In Progress', activeDev: true, handoffMarker: null, preserveExistingCard: false };
  }
  if (autopilotHandled && currentRunId && autopilotHandled.t3HandoffRunId === currentRunId) {
    return {
      mode: 'autopilot_owned',
      status: null,
      activeDev: autopilotHandled.stage !== 'sandbox_merged',
      handoffMarker: null,
      preserveExistingCard: true,
    };
  }
  if (assessment?.goalCompleted === true) {
    return {
      mode: 'goal_done',
      status: (thread?.openPullRequestCount || 0) > 0 ? 'Waiting Review' : 'Done',
      activeDev: false,
      handoffMarker: null,
      preserveExistingCard: false,
    };
  }

  const updatedMs = Date.parse(thread?.updatedAt || thread?.createdAt || '') || 0;
  if (handoffEnabledSinceMs > 0 && updatedMs > 0 && updatedMs < handoffEnabledSinceMs) {
    return {
      mode: 'historical_readonly',
      status: deriveT3CardStatus(thread, { nowMs }),
      activeDev: false,
      handoffMarker: null,
      preserveExistingCard: false,
    };
  }

  if (assessment && assessment.goalCompleted === false && Array.isArray(assessment.remainingTasks) && assessment.remainingTasks.length > 0) {
    if (assessment.hasUnpushedLocalWork === true) {
      return {
        mode: 'unpushed_blocked',
        status: 'Blocked',
        activeDev: true,
        handoffMarker: 'unpushed',
        notifyUnpushed: true,
        preserveExistingCard: false,
      };
    }
    if (
      thread?.status === 'failed' ||
      thread?.status === 'interrupted' ||
      (updatedMs > 0 && nowMs - updatedMs >= idleMs)
    ) {
      return {
        mode: 'handoff_ready',
        status: 'Todo',
        activeDev: true,
        handoffMarker: 'ready',
        currentRunId,
        preserveExistingCard: false,
      };
    }
    return {
      mode: 'grace_wait',
      status: 'In Progress',
      activeDev: true,
      handoffMarker: null,
      preserveExistingCard: false,
    };
  }

  return {
    mode: 'display_only',
    status: deriveT3CardStatus(thread, { nowMs }),
    activeDev: false,
    handoffMarker: null,
    preserveExistingCard: false,
  };
}

function isExcludedMirrorRepo(matchedRepo, discoveredRepos = []) {
  if (!matchedRepo) return false;
  const found = (discoveredRepos || []).find(
    (r) => String(r?.repo || '').toLowerCase() === String(matchedRepo).toLowerCase(),
  );
  if (!found) return false;
  return Boolean(
    found.isThirdPartyMirror === true ||
      found.stage === 'backup' ||
      found.projectSync === false ||
      found.readOnly === true,
  );
}

function isScratchOrNonCodeThread(thread, matchedRepo, projectsById) {
  if ((thread.openPullRequestCount || 0) > 0 || matchedRepo) return false;
  const project = thread?.projectId
    ? (thread.environmentId && projectsById.get(`${thread.environmentId}:${thread.projectId}`)) ||
      projectsById.get(thread.projectId) ||
      null
    : null;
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
    goalAssessments = {},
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

    const threadKey = buildThreadKey(t);
    const alreadyOnBoard = existingThreadIds.has(threadKey) || existingThreadIds.has(t.threadId);
    if (t.settled && !alreadyOnBoard) continue;

    const updatedMs = Date.parse(t.updatedAt || t.createdAt || '') || 0;
    const isActivelyRunning = ACTIVE_STATUSES.has(t.status) || t.status === 'failed' || (t.openPullRequestCount || 0) > 0;
    if (!alreadyOnBoard && !isActivelyRunning && updatedMs > 0 && nowMs - updatedMs > maxActiveAgeMs) {
      continue;
    }

    const assessment = goalAssessments?.[threadKey] || goalAssessments?.[t.threadId] || null;
    const matchedRepo = extractRepoForT3Thread(t, projectsById, discoveredRepos, assessment);
    if (!alreadyOnBoard && isExcludedMirrorRepo(matchedRepo, discoveredRepos)) {
      continue;
    }
    if (!alreadyOnBoard && isScratchOrNonCodeThread(t, matchedRepo, projectsById)) {
      continue;
    }

    const status = deriveT3CardStatus(t, { nowMs });
    if (!status && !alreadyOnBoard && !assessment) continue;

    selected.push({
      thread: t,
      threadKey,
      matchedRepo,
      assessment,
      status: status || 'Done',
    });
  }
  return selected;
}

function buildT3CardContent({
  thread,
  threadKey,
  matchedRepo,
  repoCfg = null,
  projectsById,
  assessment = null,
  decision = null,
  environmentsById = new Map(),
  existingBody = '',
}) {
  const project = thread.projectId
    ? (thread.environmentId && projectsById.get(`${thread.environmentId}:${thread.projectId}`)) ||
      projectsById.get(thread.projectId) ||
      null
    : null;
  const envObj = thread.environmentId ? environmentsById.get(thread.environmentId) : null;
  const envLabel = assessment?.envLabel || envObj?.label || (thread.environmentId ? String(thread.environmentId).slice(0, 8) : '本机');
  const shortRepo = matchedRepo ? matchedRepo.split('/').pop() : project?.title && project.title !== 'No project' ? project.title : '';
  const cleanTitle = redactSecrets(String(thread.title || 'T3 Code Task').replace(/[\r\n]+/g, ' ').trim());
  const cardTitle = shortRepo && !cleanTitle.toLowerCase().includes(shortRepo.toLowerCase())
    ? `[T3 · ${shortRepo}] ${cleanTitle}`.slice(0, 120)
    : `[T3] ${cleanTitle}`.slice(0, 120);

  const defaultBranch = repoCfg?.defaultBranch || 'main';
  const sandboxLower = String(repoCfg?.sandboxBranch || 'ai/dev').toLowerCase();
  const candidateBranch = String(assessment?.branchName || '').trim();
  const safeBranch =
    candidateBranch &&
    isSafeTargetBranchName(candidateBranch, defaultBranch) &&
    candidateBranch.toLowerCase() !== sandboxLower
      ? candidateBranch
      : null;

  const prs = Array.isArray(thread.pullRequests) ? thread.pullRequests : [];
  const prLines = prs.map((p) => `- PR #${p.number} (${p.state}): ${p.url}`);
  const pendingBg = Array.isArray(thread.pendingBackgroundTasks) ? thread.pendingBackgroundTasks : [];
  const bgLines = pendingBg.slice(0, 3).map((b) => `- 后台子任务: ${redactSecrets(b.description || b.kind)}`);

  const completedList = Array.isArray(assessment?.completedSummary) ? assessment.completedSummary.filter(Boolean) : [];
  const remainingList = Array.isArray(assessment?.remainingTasks) ? assessment.remainingTasks.filter(Boolean) : [];

  const bodyLines = [
    `> 由 T3 Code 跨设备开发会话自动同步至 GitHub Project #1`,
    ``,
    `- **线程**：${cleanTitle}`,
    `- **运行状态**：\`${thread.status || 'unknown'}\`${thread.settled ? ' (settled)' : ''}`,
    `- **开发设备**：${redactSecrets(envLabel)}`,
    matchedRepo ? `- **关联仓库**：\`${matchedRepo}\`` : '',
    safeBranch ? `- **开发分支**：\`${safeBranch}\`` : '',
    thread.model ? `- **当前模型**：\`${thread.providerInstanceId || 'agent'}/${thread.model}\`` : '',
    thread.updatedAt ? `- **最近活跃**：${thread.updatedAt}` : '',
    ...prLines,
    ...bgLines,
  ];

  if (assessment?.goalSummary) {
    bodyLines.push('', `### 🎯 当前目标`, redactSecrets(String(assessment.goalSummary).trim()));
  }
  if (completedList.length > 0) {
    bodyLines.push('', `### ✅ 已完成（请勿重复开发）`, ...completedList.map((c) => `- ${redactSecrets(String(c).trim())}`));
  }
  if (remainingList.length > 0) {
    bodyLines.push('', `### 📋 待继续完成`, ...remainingList.map((r) => `- [ ] ${redactSecrets(String(r).trim())}`));
  }
  if (decision?.handoffMarker === 'unpushed') {
    bodyLines.push(
      '',
      `> ⚠️ **检测到远端/本地工作区尚有未推送改动**：为防止跨设备冲突或覆盖你的代码，已暂挂在 \`Blocked\`，请先 push 当前提交或说明处理方式。`,
    );
  } else if (decision?.handoffMarker === 'ready') {
    bodyLines.push(
      '',
      `> 🚀 **自动接力已就绪**：T3 已空闲/暂停但目标未完成，后台接力引擎将直接基于现有进度继续完成剩余任务（绝不重复开发）。`,
    );
  }

  bodyLines.push('', `<!-- t3-thread:${threadKey} -->`);
  if (decision?.handoffMarker === 'ready') {
    const metaPayload = {
      threadKey,
      repo: matchedRepo,
      runId: decision.currentRunId || String(thread.latestRunId || thread.updatedAt || ''),
      branchName: safeBranch,
      envLabel,
    };
    const encodedMeta = Buffer.from(JSON.stringify(metaPayload), 'utf8').toString('base64');
    bodyLines.push(HANDOFF_READY_MARKER);
    bodyLines.push(`<!-- t3-handoff-meta:${encodedMeta} -->`);
  } else if (decision?.handoffMarker === 'unpushed') {
    bodyLines.push(HANDOFF_UNPUSHED_MARKER);
  }

  const prevStatusIdx = String(existingBody || '').indexOf(DRAFT_STATUS_MARKER);
  if (prevStatusIdx >= 0) {
    bodyLines.push('', '---', String(existingBody).slice(prevStatusIdx).trimEnd());
  }

  const cardBody = bodyLines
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
  goalAssessments = {},
  environments = [],
  stateDir = null,
  autopilotState = null,
  handoffEnabledSince = null,
  idleMs = DEFAULT_HANDOFF_IDLE_MS,
  notifyFn = notifyIfBlocked,
  inspectLocalGitFn = inspectLocalWorkspaceGitState,
} = {}) {
  const owner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
  const number = Number(config.project?.number ?? 1);
  const projectMeta = projectOps.loadProjectMetadata(owner, number);

  const projectsById = new Map();
  for (const p of projects || []) {
    if (!p?.id) continue;
    projectsById.set(p.id, p);
    if (p.environmentId) {
      projectsById.set(`${p.environmentId}:${p.id}`, p);
    }
  }
  const environmentsById = new Map((environments || []).filter((e) => e?.environmentId).map((e) => [e.environmentId, e]));
  const reposBySlug = new Map((discoveredRepos || []).map((r) => [r.repo.toLowerCase(), r]));

  const handoffStatePath = stateDir ? path.join(stateDir, 't3-handoff-state.json') : null;
  const handoffState = handoffStatePath ? loadT3HandoffState(handoffStatePath) : { handoffEnabledSince: null, threads: {} };
  const effectiveEnabledSinceIso =
    handoffEnabledSince || handoffState.handoffEnabledSince || (stateDir ? new Date(nowMs).toISOString() : null);
  const handoffEnabledSinceMs = effectiveEnabledSinceIso ? Date.parse(effectiveEnabledSinceIso) || 0 : 0;

  let effectiveAutopilotState = autopilotState;
  if (!effectiveAutopilotState && stateDir) {
    const apPath = path.join(stateDir, 'autopilot-state.json');
    if (fs.existsSync(apPath)) {
      try {
        effectiveAutopilotState = JSON.parse(fs.readFileSync(apPath, 'utf8'));
      } catch {
        effectiveAutopilotState = null;
      }
    }
  }
  const autopilotByThreadKey = new Map();
  for (const entry of Object.values(effectiveAutopilotState?.items || {})) {
    if (entry?.t3HandoffThreadKey) {
      autopilotByThreadKey.set(entry.t3HandoffThreadKey, entry);
    }
  }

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
    goalAssessments,
    nowMs,
  });

  let createdCount = 0;
  let updatedCount = 0;
  let archivedCount = 0;
  let syncedPrCount = 0;
  let handoffReadyCount = 0;
  const nextActiveDevRepos = {};
  const nextThreadRecords = { ...(handoffState.threads || {}) };

  for (const { thread, threadKey, matchedRepo, assessment, status } of syncList) {
    if (isExcludedMirrorRepo(matchedRepo, discoveredRepos)) {
      continue;
    }
    const repoCfg = matchedRepo ? reposBySlug.get(matchedRepo.toLowerCase()) : null;
    const threadProject = thread.projectId
      ? (thread.environmentId && projectsById.get(`${thread.environmentId}:${thread.projectId}`)) ||
        projectsById.get(thread.projectId) ||
        null
      : null;
    let effectiveAssessment = assessment;
    if (!thread.environmentId && effectiveAssessment && effectiveAssessment.goalCompleted === false && threadProject?.workspaceRoot) {
      const gitState = inspectLocalGitFn(threadProject.workspaceRoot);
      if (gitState?.ok) {
        effectiveAssessment = {
          ...effectiveAssessment,
          hasUnpushedLocalWork: Boolean(effectiveAssessment.hasUnpushedLocalWork || gitState.hasUnpushedLocalWork),
          branchName: effectiveAssessment.branchName || gitState.branch || null,
        };
      }
    }

    const autopilotHandled = autopilotByThreadKey.get(threadKey) || autopilotByThreadKey.get(thread.threadId) || null;
    const decision = deriveT3HandoffDecision({
      thread,
      matchedRepo,
      assessment: effectiveAssessment,
      handoffEnabledSinceMs,
      autopilotHandled,
      nowMs,
      idleMs,
    });
    const effectiveStatus = decision.status || status || 'Done';
    const stageName = decision.activeDev ? '开发中' : deriveProjectStage(repoCfg || { stage: 'dev' });

    if (matchedRepo && decision.activeDev) {
      const repoKey = matchedRepo.toLowerCase();
      const prev = nextActiveDevRepos[repoKey] || { repo: matchedRepo, source: 't3', threadKeys: [], lastActiveAt: '' };
      if (!prev.threadKeys.includes(threadKey)) prev.threadKeys.push(threadKey);
      const ts = String(thread.updatedAt || new Date(nowMs).toISOString());
      if (!prev.lastActiveAt || ts > prev.lastActiveAt) prev.lastActiveAt = ts;
      nextActiveDevRepos[repoKey] = prev;
    }
    if (decision.handoffMarker === 'ready') {
      handoffReadyCount += 1;
    }

    nextThreadRecords[threadKey] = {
      latestRunId: String(thread.latestRunId || thread.updatedAt || ''),
      updatedAt: thread.updatedAt || null,
      repo: matchedRepo || null,
      assessment: effectiveAssessment || null,
      lastMode: decision.mode,
    };

    const existing = existingByThreadId.get(threadKey) || existingByThreadId.get(thread.threadId);
    const { cardTitle, cardBody } = buildT3CardContent({
      thread,
      threadKey,
      matchedRepo,
      repoCfg,
      projectsById,
      assessment: effectiveAssessment,
      decision,
      environmentsById,
      existingBody: existing?.body || '',
    });

    if (decision.preserveExistingCard && existing) {
      // Autopilot already claimed this exact T3 runId: preserve live autopilot card status/progress.
    } else if (existing) {
      if (existing.isArchived && !thread.settled && projectOps.unarchiveProjectItem) {
        projectOps.unarchiveProjectItem({ projectMeta, itemId: existing.id });
      }
      const changed =
        existing.title !== cardTitle ||
        existing.body !== cardBody ||
        existing.currentStatus !== effectiveStatus ||
        (existing.isArchived && !thread.settled);

      if (changed) {
        projectOps.updateProjectDraftIssue({
          projectMeta,
          itemId: existing.id,
          draftIssueId: existing.draftIssueId,
          title: cardTitle,
          body: cardBody,
          statusName: effectiveStatus,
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
        statusName: effectiveStatus,
        stageName,
      });
      createdCount += 1;
    }

    if (decision.notifyUnpushed && stateDir) {
      notifyFn(config, stateDir, {
        eventType: 'blocked',
        repo: matchedRepo,
        issueNumber: 0,
        title: cardTitle,
        reason: 'T3 会话目标尚未完成，但检测到未推送的本地改动；请先 push 再由后台接力',
        url: projectMeta.url,
      });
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

  let activeDevChanged = false;
  if (stateDir) {
    saveT3HandoffState(handoffStatePath, {
      handoffEnabledSince: effectiveEnabledSinceIso,
      threads: nextThreadRecords,
    });
    const activeDevPath = path.join(stateDir, 'active-dev-repos.json');
    const prevActive = loadActiveDevRepos(activeDevPath);
    const prevKeys = Object.keys(prevActive.repos || {}).sort();
    const nextKeys = Object.keys(nextActiveDevRepos).sort();
    activeDevChanged = JSON.stringify(prevKeys) !== JSON.stringify(nextKeys);
    if (activeDevChanged || !prevActive.handoffEnabledSince || nextKeys.length > 0) {
      saveActiveDevRepos(activeDevPath, {
        updatedAt: new Date(nowMs).toISOString(),
        handoffEnabledSince: effectiveEnabledSinceIso,
        repos: nextActiveDevRepos,
      });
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
    handoffReadyCount,
    activeDevRepos: Object.keys(nextActiveDevRepos),
    activeDevChanged,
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
    const goalAssessments = payload.goalAssessments && typeof payload.goalAssessments === 'object' ? payload.goalAssessments : {};
    const environments = Array.isArray(payload.environments) ? payload.environments : [];
    const stateDir = path.join(__dirname, '.state');
    const discovery = await discoverAllRepos(config, { baseDir: __dirname });
    const summary = await syncT3ThreadsToProject({
      config,
      threads,
      projects,
      discoveredRepos: discovery.repos,
      goalAssessments,
      environments,
      stateDir,
    });
    if (summary.activeDevChanged) {
      try {
        const refreshed = await discoverAllRepos(config, { baseDir: __dirname, forceRefresh: true });
        await syncAllReposToProject({ ...config, repos: refreshed.repos }, { setupBoard: false });
      } catch {
        // Non-fatal: next autopilot tick will refresh Project stage fields.
      }
    }
    console.log(JSON.stringify(summary, null, 2));
  })().catch((err) => {
    console.error(`[t3-board-sync] ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
