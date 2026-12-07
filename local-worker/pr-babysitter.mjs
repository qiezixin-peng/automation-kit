#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ghJson, runCommand } from './antigravity-worker.mjs';
import { getSandboxBranchName, isSandboxRepo } from './sandbox-branch.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AUTOPILOT_BOT_MARKER = '<!-- autopilot-bot -->';
const OPT_OUT_LABELS = new Set(['no-ai', 'manual-only', 'status:triage']);
const FAILED_CHECK_CONCLUSIONS = new Set(['FAILURE', 'FAILED', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

/**
 * Load persisted PR babysitter state (`babysitter-state.json`).
 */
export function loadBabysitterState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) return { prs: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.prs && typeof parsed.prs === 'object') {
      return { prs: parsed.prs };
    }
  } catch {
    // Fall back cleanly.
  }
  return { prs: {} };
}

/**
 * Save PR babysitter state atomically via temp file + rename.
 */
export function saveBabysitterState(statePath, state) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpFile = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, statePath);
}

/**
 * Determine whether an open PR is eligible for automated AI babysitting (never touches human or Dependabot branches).
 */
export function shouldBabysitPr(pr, repoCfg) {
  if (!pr || !repoCfg || repoCfg.prBabysitter !== true) return false;
  if (repoCfg.enabled === false || repoCfg.isArchived || repoCfg.canDevelop === false || repoCfg.canPush === false) {
    return false;
  }
  const author = String(pr.author?.login || pr.user?.login || '').trim().toLowerCase();
  const head = String(pr.headRefName || pr.head?.ref || '').trim();
  if (author.includes('dependabot') || /^dependabot\//i.test(head)) return false;

  if (!head || !/^ai\//i.test(head)) return false;

  // Never stack automated babysit commits onto the rollup sandbox branch itself.
  const sandboxBranch = getSandboxBranchName(repoCfg);
  if (head.toLowerCase() === sandboxBranch.toLowerCase()) return false;

  // In sandbox autonomy repos, NEVER babysit or auto-merge legacy/manual PRs targeting main.
  if (isSandboxRepo(repoCfg)) {
    const base = String(pr.baseRefName || pr.base?.ref || '').trim().toLowerCase();
    if (!base || base !== sandboxBranch.toLowerCase()) return false;
  }

  const labelNames = (Array.isArray(pr.labels) ? pr.labels : [])
    .map((l) => String(typeof l === 'string' ? l : l?.name || '').trim().toLowerCase())
    .filter(Boolean);
  if (labelNames.some((l) => OPT_OUT_LABELS.has(l))) return false;

  return true;
}

function extractCheckOutcome(check) {
  const conclusion = String(check?.conclusion || check?.state || '').trim().toUpperCase();
  const status = String(check?.status || '').trim().toUpperCase();
  return {
    name: String(check?.name || check?.context || 'CI check').trim(),
    conclusion,
    status,
    failed: FAILED_CHECK_CONCLUSIONS.has(conclusion),
    url: check?.detailsUrl || check?.targetUrl || check?.html_url || '',
  };
}

function isBotAuthoredComment(comment) {
  const login = String(comment?.user?.login || '').trim().toLowerCase();
  const body = String(comment?.body || '').trim();
  if (!body) return true;
  if (login.endsWith('[bot]')) return true;
  if (body.includes(AUTOPILOT_BOT_MARKER) || body.startsWith('### 🌿 同分叉叠加提交')) return true;
  return false;
}

/**
 * Inspect checks, merge conflicts, and new human review comments on one `ai/*` PR.
 */
export function evaluatePrHealth({
  pr,
  checkRollup = [],
  comments = [],
  tracked = {},
  allowedActor = 'qiezixin-peng',
  maxHealAttempts = 3,
} = {}) {
  const actorLower = String(allowedActor || '').trim().toLowerCase();
  const headSha = String(pr?.headRefOid || pr?.head?.sha || '').trim();
  // Cumulative per-PR attempt counter (never reset merely because a new failing SHA was pushed).
  const totalHealAttempts = Number(tracked?.totalHealAttempts ?? tracked?.healAttempts ?? 0);
  const watermarkId = Number(tracked?.lastCommentWatermarkId || 0);
  const isInitialized = Boolean(tracked?.initialized || watermarkId > 0);
  const maxSeenCommentId = (comments || []).reduce((acc, c) => Math.max(acc, Number(c?.id || 0)), watermarkId);

  const freshHumanComments = isInitialized
    ? (comments || []).filter((c) => {
        if (isBotAuthoredComment(c)) return false;
        const login = String(c?.user?.login || '').trim().toLowerCase();
        if (!login || login !== actorLower) return false;
        return Number(c?.id || 0) > watermarkId;
      })
    : [];

  const failedChecks = (checkRollup || []).map(extractCheckOutcome).filter((c) => c.failed);
  const isConflicting = String(pr?.mergeable || '').toUpperCase() === 'CONFLICTING';

  if (freshHumanComments.length > 0) {
    const latest = freshHumanComments[freshHumanComments.length - 1];
    return {
      actionable: true,
      kind: 'human_comment',
      headSha,
      totalHealAttempts,
      newWatermarkId: maxSeenCommentId,
      reason: `PR #${pr.number} 收到新的审核意见`,
      clarification: [
        `针对开放 PR #${pr.number} (${pr.url}) 的审核意见继续迭代修复：`,
        String(latest.body || '').trim(),
      ].join('\n\n'),
    };
  }

  if (totalHealAttempts >= maxHealAttempts) {
    return {
      actionable: false,
      reason: 'max_heal_attempts_reached',
      headSha,
      totalHealAttempts,
      newWatermarkId: maxSeenCommentId,
    };
  }

  if (failedChecks.length > 0 || isConflicting) {
    const reasons = [];
    if (failedChecks.length > 0) {
      reasons.push(`CI 失败 (${failedChecks.map((c) => c.name).join(', ')})`);
    }
    if (isConflicting) {
      reasons.push(`存在与 ${pr.baseRefName || 'base'} 的合并冲突`);
    }
    return {
      actionable: true,
      kind: failedChecks.length > 0 ? 'failed_ci' : 'conflict',
      headSha,
      totalHealAttempts,
      newWatermarkId: maxSeenCommentId,
      failedChecks,
      isConflicting,
      reason: `PR #${pr.number} ${reasons.join(' 且 ')}`,
      clarification: [
        `请修复现有 PR #${pr.number} (${pr.url}) 的问题，保持改动留在工作区并跑通本地测试（禁止自行执行 git push）：`,
        failedChecks.length > 0
          ? `- 失败检查：${failedChecks.map((c) => `${c.name} (${c.conclusion})`).join('；')}`
          : '',
        isConflicting
          ? `- 请在当前分支执行 \`git merge origin/${pr.baseRefName || 'main'}\` 解决冲突并用本地测试验证通过（不要 rebase 或 push）。`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  return { actionable: false, reason: 'healthy', headSha, totalHealAttempts, newWatermarkId: maxSeenCommentId };
}

function defaultFetchPrComments(repoSlug, prNumber) {
  try {
    const res = runCommand('gh', ['api', '--paginate', '--slurp', `repos/${repoSlug}/issues/${prNumber}/comments`], {
      allowFailure: true,
      timeoutMs: 25000,
    });
    if (!res.ok) return [];
    const parsed = JSON.parse(res.stdout || '[]');
    return Array.isArray(parsed) ? parsed.flat() : [];
  } catch {
    return [];
  }
}

/**
 * Record an executed babysit attempt cleanly so the same broken commit SHA never loops past maxHealAttempts.
 */
export function recordBabysitOutcome(statePath, repoSlug, prNumber, { headSha = '', watermarkId = 0, reason = '', resetAttempts = false } = {}) {
  const state = loadBabysitterState(statePath);
  const key = `${String(repoSlug || '').toLowerCase()}#${prNumber}`;
  const prev = state.prs[key] || {};
  const prevTotal = Number(prev.totalHealAttempts ?? prev.healAttempts ?? 0);
  const nextAttempts = resetAttempts ? 0 : prevTotal + 1;
  state.prs[key] = {
    initialized: true,
    sha: headSha || prev.sha || '',
    totalHealAttempts: nextAttempts,
    lastCommentWatermarkId: Math.max(Number(prev.lastCommentWatermarkId || 0), Number(watermarkId || 0)),
    lastReason: String(reason || '').slice(0, 200),
    updatedAt: new Date().toISOString(),
  };
  saveBabysitterState(statePath, state);
  return state.prs[key];
}

/**
 * Scan pilot repositories for `ai/*` PRs requiring autonomous CI fix, conflict resolution, or review follow-up.
 */
export function scanBabysitWorkItems(
  config,
  discoveredRepos = [],
  {
    stateDir = path.join(__dirname, '.state'),
    maxItems = 1,
    ghJsonFn = ghJson,
    fetchCommentsFn = defaultFetchPrComments,
  } = {},
) {
  const allowedActor = String(config?.allowedActor || config?.project?.owner || 'qiezixin-peng').trim().toLowerCase();
  const statePath = path.join(stateDir, 'babysitter-state.json');
  const state = loadBabysitterState(statePath);
  let stateDirty = false;
  const items = [];

  for (const repoCfg of discoveredRepos || []) {
    if (items.length >= maxItems) break;
    if (!repoCfg || repoCfg.prBabysitter !== true) continue;
    if (repoCfg.enabled === false || repoCfg.isArchived || repoCfg.canDevelop === false || repoCfg.canPush === false) {
      continue;
    }

    let openPrs = [];
    try {
      openPrs = ghJsonFn([
        'pr',
        'list',
        '--repo',
        repoCfg.repo,
        '--state',
        'open',
        '--limit',
        '15',
        '--json',
        'number,title,url,headRefName,headRefOid,baseRefName,isDraft,mergeable,author,labels,statusCheckRollup',
      ]);
    } catch {
      openPrs = [];
    }

    for (const pr of Array.isArray(openPrs) ? openPrs : []) {
      if (items.length >= maxItems) break;
      if (!shouldBabysitPr(pr, repoCfg)) continue;

      const key = `${repoCfg.repo.toLowerCase()}#${pr.number}`;
      let tracked = state.prs[key] || null;
      const comments = fetchCommentsFn(repoCfg.repo, pr.number) || [];
      if (!tracked || !tracked.initialized) {
        const baselineWatermark = comments.reduce((acc, c) => Math.max(acc, Number(c?.id || 0)), 0);
        tracked = {
          ...(tracked || {}),
          initialized: true,
          sha: String(pr.headRefOid || pr.head?.sha || ''),
          totalHealAttempts: Number(tracked?.totalHealAttempts ?? tracked?.healAttempts ?? 0),
          lastCommentWatermarkId: baselineWatermark,
          updatedAt: new Date().toISOString(),
        };
        state.prs[key] = tracked;
        stateDirty = true;
      }

      const health = evaluatePrHealth({
        pr,
        checkRollup: Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [],
        comments,
        tracked,
        allowedActor,
      });

      if (!health.actionable && health.reason === 'healthy' && Number(tracked.totalHealAttempts || 0) > 0) {
        state.prs[key] = { ...tracked, totalHealAttempts: 0, lastCommentWatermarkId: health.newWatermarkId, updatedAt: new Date().toISOString() };
        stateDirty = true;
      }

      if (health.actionable) {
        items.push({
          repoCfg,
          pr,
          health,
          statePath,
        });
      }
    }
  }

  if (stateDirty) {
    saveBabysitterState(statePath, state);
  }
  return items;
}
