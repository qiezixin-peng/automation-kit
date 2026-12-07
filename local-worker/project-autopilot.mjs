#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireLock, ghJson, isSafeTargetBranchName, releaseLock } from './antigravity-worker.mjs';
import { callFreePoolJsonMember } from './council-engine.mjs';
import {
  buildUpdatedDraftBody,
  isFreePoolCouncilEnabled,
  loadIdeasStore,
  runIdeaPipeline,
} from './idea-pipeline.mjs';
import { notifyIfBlocked } from './notifier.mjs';
import {
  DEFAULT_BENCHMARK_TTL_MS,
  ensureFreeLlmApiHealthy,
  loadLeaderboard,
  runLiveMicroBenchmark,
} from './model-ranker.mjs';
import { recordBabysitOutcome, scanBabysitWorkItems } from './pr-babysitter.mjs';
import { runProactiveScoutPass } from './proactive-scout.mjs';
import {
  convertDraftItemToRepoIssue,
  deriveProjectStage,
  loadProjectMetadata,
  setProjectItemFields,
  syncAllReposToProject,
  updateProjectDraftIssue,
} from './project-sync.mjs';
import { discoverAllRepos } from './repo-discovery.mjs';
import { isHandoffReadyT3Card, parseT3HandoffMeta } from './t3-board-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DRAFT_STATUS_MARKER = '<!-- autopilot-status -->';
const AUTOPILOT_BOT_MARKER = '<!-- autopilot-bot -->';
const SYNC_BRANCH_CARD_RE = /<!--\s*sync-branch:/;
const T3_THREAD_CARD_RE = /<!--\s*t3-thread:/;
const OPT_OUT_LABELS = new Set(['no-ai', 'manual-only', 'status:triage', 'scout:proposal']);
const OPT_OUT_OR_ACTIVE_LABELS = new Set([
  'no-ai',
  'manual-only',
  'status:triage',
  'scout:proposal',
  'status:in-progress',
  'status:waiting-review',
  'status:blocked',
]);

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '').replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/**
 * Append a compact JSONL tick summary under .state/logs/autopilot-YYYYMMDD.jsonl and prune logs older than 14 days.
 */
export function appendAutopilotLog(logsDir, entry) {
  try {
    fs.mkdirSync(logsDir, { recursive: true });
    const now = new Date();
    const stamp = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('');
    const logFile = path.join(logsDir, `autopilot-${stamp}.jsonl`);
    fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8');

    const cutoffMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(logsDir)) {
      if (!/^autopilot-\d{8}\.jsonl$/.test(name)) continue;
      const p = path.join(logsDir, name);
      const stat = fs.lstatSync(p);
      if (!stat.isSymbolicLink() && stat.mtimeMs < cutoffMs) {
        fs.rmSync(p, { force: true });
      }
    }
  } catch {
    // Logging must never interrupt or fail an autopilot tick.
  }
}

export function hashDraftCard(title, body) {
  return sha256Text(`${String(title || '').trim()}\n---\n${String(body || '').replace(/\r\n/g, '\n').trimEnd()}`);
}

/**
 * Extract only the user-written portion of a Draft Issue body above the autopilot status marker.
 */
export function extractDraftUserText(rawBody) {
  const s = String(rawBody || '');
  const idx = s.indexOf(DRAFT_STATUS_MARKER);
  return (idx >= 0 ? s.slice(0, idx) : s).replace(/\n---\s*$/, '').trim();
}

export function loadAutopilotState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { items: {} };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? { items: parsed.items || {} } : { items: {} };
  } catch {
    return { items: {} };
  }
}

export function saveAutopilotState(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify({ updatedAt: new Date().toISOString(), items: state?.items || {} }, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function choosePreferredCollision(candidates = [], config = {}) {
  if (candidates.length === 1) return candidates[0];
  const explicitSet = new Set((config?.repos || []).filter((r) => r.enabled !== false && !r.dashboardOnly).map((r) => r.repo.toLowerCase()));
  const explicitHits = candidates.filter((c) => explicitSet.has(c.repo.toLowerCase()));
  if (explicitHits.length === 1) return explicitHits[0];

  const actor = String(config?.allowedActor || 'qiezixin-peng').trim().toLowerCase();
  const ownedHits = candidates.filter((c) => c.owner?.toLowerCase() === actor);
  if (ownedHits.length === 1) return ownedHits[0];
  return null;
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolve which GitHub repository a Project #1 Draft Issue targets (`owner/repo`, `[repo]`, `#repo`, `repo:`, or free-pool fallback).
 */
export async function resolveDraftTargetRepo(
  item,
  discoveredRepos = [],
  config = {},
  { councilFn = callFreePoolJsonMember } = {},
) {
  const developable = (discoveredRepos || []).filter((r) => r.canDevelop !== false && r.canPush !== false && !r.isArchived);
  const title = String(item?.title || '').trim();
  const userBody = extractDraftUserText(item?.body || '');
  const fullText = [title, userBody].filter(Boolean).join('\n');
  const fullLower = fullText.toLowerCase();

  // 1. Exact `owner/repo` slug anywhere in title or body
  const exactHits = developable.filter((r) => fullLower.includes(r.repo.toLowerCase()));
  if (exactHits.length === 1) {
    return { ok: true, repoCfg: exactHits[0], matchedBy: 'full_slug' };
  }
  if (exactHits.length > 1) {
    return {
      ok: false,
      error: `卡片同时提及了多个仓库（${exactHits.map((r) => r.repo).join('、')}），请保留唯一目标仓库标识。`,
      candidates: exactHits.map((r) => r.repo),
    };
  }

  // 2. Explicit tag/prefix patterns only (`[short]`, `【short】`, `#short`, leading `short:` / `short：`)
  const tagMatchedByShort = new Map();
  for (const r of developable) {
    const shortName = String(r.shortName || r.repo.split('/').pop()).trim();
    const escShort = escapeRegExp(shortName);
    const re = new RegExp(
      `(?:\\[${escShort}\\]|【${escShort}】|(?:^|\\s)#${escShort}(?=$|[\\s:：,，。；;])|^${escShort}\\s*[:：])`,
      'i',
    );
    if (re.test(fullText)) {
      const key = shortName.toLowerCase();
      if (!tagMatchedByShort.has(key)) tagMatchedByShort.set(key, []);
      tagMatchedByShort.get(key).push(r);
    }
  }
  if (tagMatchedByShort.size === 1) {
    const group = [...tagMatchedByShort.values()][0];
    const picked = choosePreferredCollision(group, config);
    if (picked) return { ok: true, repoCfg: picked, matchedBy: 'short_tag' };
    return {
      ok: false,
      error: `短仓库名 "${group[0].shortName}" 存在多个属主分支（${group.map((g) => g.repo).join(' / ')}），请直接写完整 \`owner/repo\`。`,
      candidates: group.map((g) => g.repo),
    };
  }
  if (tagMatchedByShort.size > 1) {
    const allMatched = [...tagMatchedByShort.values()].flat();
    return {
      ok: false,
      error: `卡片同时匹配多个仓库（${allMatched.map((r) => r.repo).join('、')}），请用 \`[仓库名]\` 或 \`#仓库名\` 明确目标。`,
      candidates: allMatched.map((r) => r.repo),
    };
  }

  // 3. Aliases from config
  const aliasHits = [];
  for (const r of developable) {
    for (const alias of Array.isArray(r.aliases) ? r.aliases : []) {
      const a = String(alias || '').trim().toLowerCase();
      if (a.length >= 2 && fullLower.includes(a)) {
        aliasHits.push(r);
        break;
      }
    }
  }
  if (aliasHits.length === 1) {
    return { ok: true, repoCfg: aliasHits[0], matchedBy: 'alias' };
  }

  // 4. Optional free-pool council inference when user wrote a plain idea without prefix
  if (isFreePoolCouncilEnabled(config) && fullText.trim() && typeof councilFn === 'function') {
    const repoListText = developable.map((r) => `${r.repo} (${r.shortName || r.repo.split('/').pop()})`).join(', ');
    const prompt = [
      `# Match User Idea Card to Target GitHub Repository`,
      `Available Repositories: ${repoListText}`,
      ``,
      `<CARD_TEXT>`,
      fullText.slice(0, 1500),
      `</CARD_TEXT>`,
      ``,
      `If one repository clearly matches, return JSON: {"repo":"owner/repo","confidence":"high","reason":"..."}. Otherwise return {"repo":null,"confidence":"low","reason":"..."}.`,
    ].join('\n');
    const cRes = await councilFn({ config, prompt, strictTopTier: true, timeoutMs: 25000 });
    const guessedSlug = String(cRes?.verdict?.repo || '').trim().toLowerCase();
    const guessedConf = String(cRes?.verdict?.confidence || '').toLowerCase();
    if (guessedSlug && guessedConf === 'high') {
      const matched = developable.find((r) => r.repo.toLowerCase() === guessedSlug);
      if (matched) return { ok: true, repoCfg: matched, matchedBy: 'council' };
    }
  }

  return {
    ok: false,
    error: '未能识别这条卡片对应哪个仓库。请在标题或正文写明 `[仓库名]` 或 `#仓库名`（例如 `[ArtCooker] ...` 或 `#fanqie-collector ...`）。',
    candidates: developable.slice(0, 12).map((r) => r.repo),
  };
}

function defaultFetchIssueComments(repo, issueNumber) {
  try {
    const res = ghJson(
      ['api', '--paginate', '--slurp', `repos/${repo}/issues/${issueNumber}/comments?per_page=100`],
      { allowFailure: true },
    );
    return Array.isArray(res) ? res.flat() : [];
  } catch {
    return [];
  }
}

function isAutopilotBotComment(comment) {
  const login = String(comment?.user?.login || '').toLowerCase();
  const body = String(comment?.body || '');
  if (login.endsWith('[bot]')) return true;
  if (body.includes(AUTOPILOT_BOT_MARKER)) return true;
  const trimmed = body.trimStart();
  return (
    trimmed.startsWith('⚠️ AI 自动化流水线') ||
    trimmed.startsWith('⚠️ AI 接力流水线') ||
    trimmed.startsWith('✅ 4-AI 接力流水线') ||
    trimmed.startsWith('✅ 自动化流水线已完成') ||
    trimmed.startsWith('### 🌿 同分叉叠加提交')
  );
}

/**
 * Select actionable Project #1 `Blocked` resume items and fresh `Todo` items with strict `allowedActor` enforcement.
 */
export function selectActionableProjectItems(
  projectMeta,
  {
    config = {},
    discoveredRepos = [],
    autopilotState = { items: {} },
    fetchCommentsFn = defaultFetchIssueComments,
  } = {},
) {
  const allowedActor = String(config.allowedActor || config.project?.owner || 'qiezixin-peng').trim().toLowerCase();
  const stateItems = autopilotState?.items || {};
  const openPrIssueNumbers = new Set();

  for (const item of projectMeta?.items || []) {
    if (item.itemType === 'PULL_REQUEST' && item.state === 'OPEN' && item.repo) {
      const m = String(item.title || '').match(/#(\d+)/);
      if (m) openPrIssueNumbers.add(`${item.repo.toLowerCase()}#${m[1]}`);
    }
  }

  const resumes = [];
  const todos = [];

  for (const item of projectMeta?.items || []) {
    if (!item || item.isArchived) continue;
    if (item.itemType !== 'ISSUE' && item.itemType !== 'DRAFT_ISSUE') continue;
    if (item.itemType === 'ISSUE' && String(item.state || '').toUpperCase() === 'CLOSED') continue;
    const rawItemBody = String(item.body || '');
    if (SYNC_BRANCH_CARD_RE.test(rawItemBody)) continue;
    const isT3Card = T3_THREAD_CARD_RE.test(rawItemBody);
    const t3HandoffReady = isT3Card && isHandoffReadyT3Card(rawItemBody);

    const actorLogin = String(
      item.itemType === 'ISSUE' ? item.authorLogin || '' : item.creatorLogin || '',
    )
      .trim()
      .toLowerCase();
    if (!actorLogin || actorLogin !== allowedActor) continue;

    const tracked = stateItems[item.id] || null;
    const status = item.currentStatus || '';
    const issueLabelSet = new Set((item.labels || []).map((l) => String(l).toLowerCase()));
    const hasOptOutLabel = [...OPT_OUT_LABELS].some((lbl) => issueLabelSet.has(lbl));
    const issueRepoCfg = item.repo
      ? (discoveredRepos || []).find((r) => r.repo.toLowerCase() === String(item.repo || '').toLowerCase())
      : null;

    // 1. Check Blocked -> Resume triggers (comment reply on Issue, card edit on Draft, or user dragging back to Todo)
    if (tracked && tracked.stage === 'blocked' && (status === 'Blocked' || status === 'Todo')) {
      if (item.itemType === 'ISSUE' && item.repo && item.number) {
        if (hasOptOutLabel || !issueRepoCfg || !issueRepoCfg.canDevelop || issueRepoCfg.canPush === false || issueRepoCfg.isArchived) {
          continue;
        }
        const comments = fetchCommentsFn(item.repo, item.number) || [];
        const blockedAtMs = Date.parse(tracked.blockedAt || '') || 0;
        const watermarkId = Number(tracked.blockedCommentWatermarkId || 0);
        const freshHumanComments = comments.filter((c) => {
          if (isAutopilotBotComment(c)) return false;
          const author = String(c?.user?.login || '').trim().toLowerCase();
          if (author !== allowedActor) return false;
          if (watermarkId > 0 && c?.id) {
            return Number(c.id) > watermarkId;
          }
          const createdMs = Date.parse(c?.created_at || c?.updated_at || '') || 0;
          return createdMs > blockedAtMs;
        });
        if (freshHumanComments.length > 0) {
          const latest = freshHumanComments[freshHumanComments.length - 1];
          resumes.push({
            kind: 'resume',
            item,
            tracked,
            clarification: String(latest.body || '').trim(),
          });
          continue;
        }
        if (status === 'Todo') {
          if (tracked.syncedBlockedStatus === false) {
            continue;
          }
          resumes.push({
            kind: 'resume',
            item,
            tracked,
            clarification: '用户已将卡片拖回 Todo 确认继续执行',
          });
          continue;
        }
        continue;
      }

      if (item.itemType === 'DRAFT_ISSUE') {
        const draftRepoCfg = tracked.repo
          ? (discoveredRepos || []).find((r) => r.repo.toLowerCase() === String(tracked.repo).toLowerCase())
          : null;
        if (tracked.repo && draftRepoCfg && (!draftRepoCfg.canDevelop || draftRepoCfg.canPush === false || draftRepoCfg.isArchived)) {
          continue;
        }
        const currentHash = hashDraftCard(item.title, item.body || '');
        const bodyEdited = Boolean(tracked.blockedBodyHash && currentHash !== tracked.blockedBodyHash);
        if (bodyEdited || (status === 'Todo' && tracked.syncedBlockedStatus !== false)) {
          resumes.push({
            kind: 'resume',
            item,
            tracked,
            clarification: bodyEdited ? extractDraftUserText(item.body || '') : '用户已将卡片拖回 Todo 确认继续执行',
          });
          continue;
        }
        continue;
      }
    }

    // 2. Fresh Todo items
    if (status !== 'Todo') continue;

    if (item.itemType === 'ISSUE') {
      const hasSkipLabel = [...OPT_OUT_OR_ACTIVE_LABELS].some((lbl) => issueLabelSet.has(lbl));
      if (hasSkipLabel) continue;
      if (item.repo && item.number && openPrIssueNumbers.has(`${item.repo.toLowerCase()}#${item.number}`)) {
        continue;
      }
      if (tracked && (tracked.stage === 'pr_ready' || tracked.stage === 'sandbox_merged' || tracked.stage === 'in_progress')) {
        continue;
      }
      if (!issueRepoCfg || !issueRepoCfg.canDevelop || issueRepoCfg.canPush === false || issueRepoCfg.isArchived) {
        continue;
      }
      todos.push({ kind: 'todo', item, tracked, clarification: '' });
      continue;
    }

    if (item.itemType === 'DRAFT_ISSUE') {
      if (isT3Card && !t3HandoffReady) continue;
      if (t3HandoffReady) {
        const meta = parseT3HandoffMeta(rawItemBody);
        if (
          tracked &&
          tracked.t3HandoffRunId &&
          meta?.runId &&
          tracked.t3HandoffRunId === meta.runId &&
          ['pr_ready', 'sandbox_merged', 'in_progress'].includes(tracked.stage)
        ) {
          continue;
        }
      }
      if (tracked && tracked.stage === 'blocked' && tracked.blockedBodyHash === hashDraftCard(item.title, item.body || '')) {
        continue;
      }
      if (tracked && (tracked.stage === 'pr_ready' || tracked.stage === 'sandbox_merged') && !t3HandoffReady) {
        continue;
      }
      todos.push({ kind: 'todo', item, tracked, clarification: '' });
    }
  }

  return { resumes, todos };
}

/**
 * Execute one autonomous poll-sync-develop tick against GitHub Project #1.
 */
export async function runAutopilotOnce(
  config,
  {
    baseDir = __dirname,
    maxItems = 2,
    dryRun = false,
    skipSync = false,
    forceScout = false,
    discoverReposFn = discoverAllRepos,
    syncProjectFn = syncAllReposToProject,
    loadProjectMetaFn = loadProjectMetadata,
    setProjectFieldsFn = setProjectItemFields,
    updateDraftFn = updateProjectDraftIssue,
    convertDraftFn = convertDraftItemToRepoIssue,
    fetchCommentsFn = defaultFetchIssueComments,
    resolveDraftRepoFn = resolveDraftTargetRepo,
    runIdeaPipelineFn = runIdeaPipeline,
    notifyFn = notifyIfBlocked,
    ensureFreeLlmHealthFn = ensureFreeLlmApiHealthy,
    runMicroBenchmarkFn = runLiveMicroBenchmark,
    scanBabysitFn = scanBabysitWorkItems,
    runScoutFn = runProactiveScoutPass,
  } = {},
) {
  const stateDir = path.join(baseDir, '.state');
  const dirs = {
    state: stateDir,
    logs: path.join(stateDir, 'logs'),
    briefs: path.join(stateDir, 'briefs'),
    tmp: path.join(stateDir, 'tmp'),
    worktrees: path.join(baseDir, '.worktrees'),
  };
  const lockPath = path.join(stateDir, 'worker.lock');
  const autopilotStatePath = path.join(stateDir, 'autopilot-state.json');
  const ideaStorePath = path.join(stateDir, 'ideas.json');
  const startedAtMs = Date.now();

  try {
    acquireLock(lockPath);
  } catch (err) {
    if (/already running|lock/i.test(String(err?.message || ''))) {
      if (!dryRun) {
        appendAutopilotLog(dirs.logs, {
          ts: new Date().toISOString(),
          status: 'locked',
          dryRun: false,
          durationMs: Date.now() - startedAtMs,
          message: String(err.message || '').slice(0, 300),
          processedCount: 0,
        });
      }
      return { ok: true, status: 'locked', message: err.message, processed: [] };
    }
    throw err;
  }

  try {
    const discovery = await discoverReposFn(config, { baseDir });
    const discoveredRepos = discovery?.repos || config?.repos || [];
    const fullConfig = { ...config, repos: discoveredRepos };

    let freePoolHealth = { ok: false, startedNow: false, modelCount: 0, error: 'skipped_in_dry_run' };
    let benchmarkSummary = null;
    if (!dryRun) {
      try {
        freePoolHealth = await ensureFreeLlmHealthFn(fullConfig, { stateDir: dirs.state });
      } catch (healthErr) {
        freePoolHealth = { ok: false, startedNow: false, modelCount: 0, error: String(healthErr?.message || healthErr) };
      }

      if (freePoolHealth.ok) {
        try {
          const boardPath = path.join(dirs.state, 'model-leaderboard.json');
          const board = loadLeaderboard(boardPath);
          const ttlHours = Number(fullConfig.pipeline?.modelRanker?.benchmarkTtlHours || 0);
          const effectiveTtlMs = ttlHours > 0 ? ttlHours * 3600 * 1000 : board.ttlMs || DEFAULT_BENCHMARK_TTL_MS;
          const lastBenchIso = board.lastBenchmarkedAt || board.updatedAt;
          const benchAgeMs = lastBenchIso ? Date.now() - (Date.parse(lastBenchIso) || 0) : Infinity;
          if (!lastBenchIso || Object.keys(board.models || {}).length === 0 || benchAgeMs > effectiveTtlMs) {
            benchmarkSummary = await runMicroBenchmarkFn(fullConfig, { statePath: boardPath, maxProbes: 4 });
          }
        } catch (benchErr) {
          benchmarkSummary = { ok: false, error: String(benchErr?.message || benchErr).slice(0, 300) };
        }
      }
    }

    let syncSummary = null;
    let syncWarning = null;
    if (!skipSync && !dryRun) {
      try {
        syncSummary = await syncProjectFn(fullConfig, { setupBoard: false });
      } catch (syncErr) {
        syncWarning = String(syncErr?.message || syncErr).slice(0, 500);
        console.warn(`[project-autopilot] Board sync warning: ${syncWarning}`);
      }
    }

    const owner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
    const number = Number(config.project?.number ?? 1);
    const projectMeta = loadProjectMetaFn(owner, number);
    const autopilotState = loadAutopilotState(autopilotStatePath);
    const existingIdeas = loadIdeasStore(ideaStorePath);

    const { resumes, todos } = selectActionableProjectItems(projectMeta, {
      config: fullConfig,
      discoveredRepos,
      autopilotState,
      fetchCommentsFn,
    });

    const selectedQueue = [...resumes, ...todos].slice(0, Math.max(1, maxItems));
    if (dryRun) {
      const dryResult = {
        ok: true,
        status: 'dry_run',
        totalRepos: discoveredRepos.length,
        resumesFound: resumes.length,
        todosFound: todos.length,
        queuePreview: selectedQueue.map((q) => ({
          kind: q.kind,
          itemId: q.item.id,
          itemType: q.item.itemType,
          repo: q.item.repo || '(Draft)',
          number: q.item.number || null,
          title: q.item.title,
        })),
      };
      appendAutopilotLog(dirs.logs, {
        ts: new Date().toISOString(),
        status: 'dry_run',
        dryRun: true,
        durationMs: Date.now() - startedAtMs,
        totalRepos: discoveredRepos.length,
        syncWarning: null,
        syncSummary: null,
        resumesFound: resumes.length,
        todosFound: todos.length,
        processedCount: 0,
        processed: [],
      });
      return dryResult;
    }

    const processed = [];
    for (const work of selectedQueue) {
      const { item, tracked, clarification } = work;
      let repoCfg = null;
      let activeItemId = item.id;
      let activeDraftId = item.draftIssueId || null;
      let issueNumber = item.number || tracked?.issueNumber || null;
      let issueUrl = item.url || tracked?.issueUrl || null;
      let issueNodeId = item.contentId && item.itemType === 'ISSUE' ? item.contentId : tracked?.issueNodeId || null;
      let rawDraftBody = item.itemType === 'DRAFT_ISSUE' ? extractDraftUserText(item.body || '') : '';
      const t3Meta =
        item.itemType === 'DRAFT_ISSUE' && isHandoffReadyT3Card(item.body || '') ? parseT3HandoffMeta(item.body || '') : null;

      if (item.itemType === 'ISSUE') {
        repoCfg = discoveredRepos.find((r) => r.repo.toLowerCase() === String(item.repo || '').toLowerCase());
      } else if (t3Meta?.repo) {
        repoCfg = discoveredRepos.find((r) => r.repo.toLowerCase() === String(t3Meta.repo).toLowerCase()) || null;
        if (!repoCfg) {
          const resolved = await resolveDraftRepoFn(item, discoveredRepos, fullConfig);
          if (resolved.ok) repoCfg = resolved.repoCfg;
        }
      } else {
        const resolved = await resolveDraftRepoFn(item, discoveredRepos, fullConfig);
        if (!resolved.ok) {
          const warnBody = buildUpdatedDraftBody(
            rawDraftBody,
            `### ⚠️ Blocked（未识别目标仓库）\n\n${resolved.error}\n\n${
              resolved.candidates?.length ? `- **可选参考**：${resolved.candidates.map((c) => `\`${c}\``).join('、')}\n` : ''
            }\n> 修改标题/正文补充 \`[仓库名]\` 后拖回 \`Todo\`，后台会自动继续。`,
          );
          updateDraftFn({
            projectMeta,
            itemId: item.id,
            draftIssueId: item.draftIssueId,
            body: warnBody,
            statusName: 'Blocked',
          });
          autopilotState.items[item.id] = {
            ...(tracked || {}),
            itemId: item.id,
            stage: 'blocked',
            blockedAt: new Date().toISOString(),
            blockedBodyHash: hashDraftCard(item.title, warnBody),
            updatedAt: new Date().toISOString(),
          };
          saveAutopilotState(autopilotStatePath, autopilotState);
          notifyFn(fullConfig, dirs.state, {
            eventType: 'blocked',
            repo: owner,
            issueNumber: 0,
            title: item.title,
            reason: resolved.error,
            url: projectMeta.url,
          });
          processed.push({ itemId: item.id, stage: 'blocked', reason: resolved.error });
          continue;
        }
        repoCfg = resolved.repoCfg;
      }

      if (!repoCfg || !repoCfg.canDevelop || repoCfg.canPush === false || repoCfg.isArchived) {
        continue;
      }

      try {
        // Convert Draft Issue -> real Repo Issue in-place whenever the target repo supports Issues (never convert synced T3 cards)
        if (item.itemType === 'DRAFT_ISSUE' && !t3Meta && repoCfg.hasIssues !== false) {
          const converted = convertDraftFn({
            projectMeta,
            itemId: item.id,
            repoSlug: repoCfg.repo,
          });
          activeItemId = converted.itemId || item.id;
          activeDraftId = null;
          issueNumber = converted.number;
          issueUrl = converted.url;
          issueNodeId = converted.issueId;
        }

        // Immediately mark Project #1 card as In Progress
        const stageName = deriveProjectStage(repoCfg);
        if (activeDraftId) {
          const wipBody = buildUpdatedDraftBody(
            rawDraftBody,
            `### 🔵 In Progress（多模型自动接力研发中）\n- **目标仓库**：\`${repoCfg.repo}\``,
          );
          updateDraftFn({
            projectMeta,
            itemId: activeItemId,
            draftIssueId: activeDraftId,
            body: wipBody,
            statusName: 'In Progress',
            stageName,
          });
        } else {
          setProjectFieldsFn({
            projectMeta,
            itemId: activeItemId,
            statusName: 'In Progress',
            stageName,
          });
        }

        const prevIdea =
          (tracked?.ideaId && existingIdeas.find((x) => x.id === tracked.ideaId)) ||
          (issueNumber && existingIdeas.find((x) => x.repo === repoCfg.repo && x.issueNumber === issueNumber)) ||
          null;

        const userIdeaText =
          item.itemType === 'DRAFT_ISSUE'
            ? [item.title, rawDraftBody].filter(Boolean).join('\n\n')
            : [item.title, item.body].filter(Boolean).join('\n\n');
        const handoffPreamble = t3Meta
          ? '【T3 跨设备自动接力 — 严禁重复开发已完成部分，请直接基于当前仓库代码继续完成「待继续完成」项】'
          : '';
        const nextClarification =
          prevIdea && item.itemType === 'DRAFT_ISSUE'
            ? [handoffPreamble, rawDraftBody && rawDraftBody !== prevIdea.rawDraftBody ? rawDraftBody : '']
                .filter(Boolean)
                .join('\n\n')
            : [handoffPreamble, clarification].filter(Boolean).join('\n\n');

        const defaultBranch = repoCfg.defaultBranch || 'main';
        const sandboxLower = String(repoCfg.sandboxBranch || 'ai/dev').toLowerCase();
        const t3StackBranch =
          t3Meta?.branchName &&
          isSafeTargetBranchName(t3Meta.branchName, defaultBranch) &&
          String(t3Meta.branchName).toLowerCase() !== sandboxLower
            ? String(t3Meta.branchName)
            : null;

        const ideaRecord = prevIdea
          ? {
              ...prevIdea,
              rawIdea: item.itemType === 'DRAFT_ISSUE' ? userIdeaText : prevIdea.rawIdea,
              stage: 'queued',
              clarification: [prevIdea.clarification, nextClarification].filter(Boolean).join('\n\n'),
              ...(t3StackBranch
                ? {
                    branchMode: 'stack',
                    targetBranch: t3StackBranch,
                    branchDecision: { action: 'stack', targetBranch: t3StackBranch, routedBy: 't3_handoff', reason: '延续 T3 原有开发分支' },
                    branchDecisionResolved: true,
                    branch: t3StackBranch,
                  }
                : {}),
              blockedReason: null,
              questionsForUser: [],
              projectItemId: activeItemId,
              draftIssueId: activeDraftId,
              rawDraftBody: rawDraftBody || prevIdea.rawDraftBody || '',
              repoMeta: {
                ...(prevIdea.repoMeta || {}),
                hasIssues: repoCfg.hasIssues,
                canPush: repoCfg.canPush,
                isCollaborator: repoCfg.isCollaborator,
                useIsolatedClone: repoCfg.useIsolatedClone,
                localPath: repoCfg.localPath,
                defaultBranch: repoCfg.defaultBranch,
                stage: repoCfg.stage,
              },
            }
          : {
              id: crypto.randomUUID(),
              repo: repoCfg.repo,
              rawIdea: userIdeaText,
              clarification: nextClarification,
              branchMode: t3StackBranch ? 'stack' : 'auto',
              targetBranch: t3StackBranch,
              branchDecision: t3StackBranch
                ? { action: 'stack', targetBranch: t3StackBranch, routedBy: 't3_handoff', reason: '延续 T3 原有开发分支' }
                : null,
              branchDecisionResolved: Boolean(t3StackBranch),
              routeCandidates: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              stage: 'queued',
              currentStep: 0,
              activeRole: t3Meta ? '已从 T3 跨设备卡片接力认领' : '已从 Project #1 Todo 认领',
              issueNumber,
              issueUrl,
              issueNodeId,
              issuesDisabled: Boolean(t3Meta) || repoCfg.hasIssues === false,
              projectItemId: activeItemId,
              draftIssueId: activeDraftId,
              rawDraftBody,
              prNumber: null,
              prUrl: null,
              branch: t3StackBranch,
              draft: false,
              spec: null,
              specReviewerNotes: null,
              codeReviewSummary: null,
              questionsForUser: [],
              blockedReason: null,
              modelTrace: {},
              timeline: [],
              repoMeta: {
                hasIssues: repoCfg.hasIssues,
                canPush: repoCfg.canPush,
                isCollaborator: repoCfg.isCollaborator,
                useIsolatedClone: repoCfg.useIsolatedClone,
                localPath: repoCfg.localPath,
                defaultBranch: repoCfg.defaultBranch,
                stage: repoCfg.stage,
              },
            };

        const result = await runIdeaPipelineFn({
          config: fullConfig,
          ideaRecord,
          dirs,
          effort: fullConfig.defaultEffort || null,
          lockAlreadyHeld: true,
        });

        let blockedCommentWatermarkId = tracked?.blockedCommentWatermarkId || null;
        if (result.stage === 'blocked' && result.issueNumber) {
          const latestComments = fetchCommentsFn(repoCfg.repo, result.issueNumber) || [];
          const maxId = latestComments.reduce((acc, c) => Math.max(acc, Number(c?.id || 0)), 0);
          if (maxId > 0) blockedCommentWatermarkId = maxId;
        }

        autopilotState.items[activeItemId] = {
          itemId: activeItemId,
          ideaId: result.id,
          repo: repoCfg.repo,
          stage: result.stage,
          issueNumber: result.issueNumber || null,
          issueUrl: result.issueUrl || null,
          issueNodeId: result.issueNodeId || null,
          draftIssueId: activeDraftId,
          t3HandoffThreadKey: t3Meta?.threadKey || tracked?.t3HandoffThreadKey || null,
          t3HandoffRunId: t3Meta?.runId || tracked?.t3HandoffRunId || null,
          blockedAt: result.stage === 'blocked' ? new Date().toISOString() : null,
          blockedCommentWatermarkId,
          blockedBodyHash:
            result.stage === 'blocked' && activeDraftId
              ? hashDraftCard(item.title, result.lastDraftBody || item.body || '')
              : null,
          prUrl: result.prUrl || null,
          updatedAt: new Date().toISOString(),
        };
        saveAutopilotState(autopilotStatePath, autopilotState);

        if (t3Meta && (result.stage === 'pr_ready' || result.stage === 'sandbox_merged')) {
          notifyFn(fullConfig, dirs.state, {
            eventType: 'handoff_done',
            repo: repoCfg.repo,
            issueNumber: result.prNumber || 0,
            title: item.title,
            reason:
              result.stage === 'sandbox_merged'
                ? '已自动接力完成剩余目标并合入 ai/dev 沙盒线'
                : '已自动接力完成剩余目标并提交 PR 待审阅',
            url: result.rollupPrUrl || result.prUrl || projectMeta.url,
          });
        }

        processed.push({
          itemId: activeItemId,
          ideaId: result.id,
          repo: repoCfg.repo,
          stage: result.stage,
          prUrl: result.prUrl || null,
        });
      } catch (itemErr) {
        const msg = String(itemErr?.message || itemErr).slice(0, 400);
        console.warn(`[project-autopilot] Failed processing item ${activeItemId}: ${msg}`);
        let syncedBlockedStatus = false;
        try {
          if (activeDraftId) {
            const errBody = buildUpdatedDraftBody(rawDraftBody, `### ⚠️ Blocked（执行异常）\n\n${msg}`);
            updateDraftFn({
              projectMeta,
              itemId: activeItemId,
              draftIssueId: activeDraftId,
              body: errBody,
              statusName: 'Blocked',
            });
            syncedBlockedStatus = true;
          } else {
            setProjectFieldsFn({
              projectMeta,
              itemId: activeItemId,
              statusName: 'Blocked',
            });
            syncedBlockedStatus = true;
          }
        } catch {
          syncedBlockedStatus = false;
        }
        autopilotState.items[activeItemId] = {
          ...(tracked || {}),
          itemId: activeItemId,
          repo: repoCfg?.repo || tracked?.repo || null,
          stage: 'blocked',
          syncedBlockedStatus,
          issueNumber,
          draftIssueId: activeDraftId,
          blockedAt: new Date().toISOString(),
          blockedBodyHash: activeDraftId ? hashDraftCard(item.title, item.body || '') : null,
          updatedAt: new Date().toISOString(),
        };
        saveAutopilotState(autopilotStatePath, autopilotState);
        processed.push({ itemId: activeItemId, repo: repoCfg?.repo || null, stage: 'error', reason: msg });
      }
    }

    const babysitterActions = [];
    if (processed.length < maxItems) {
      try {
        const babysitItems = scanBabysitFn(fullConfig, discoveredRepos, {
          stateDir: dirs.state,
          maxItems: Math.max(1, maxItems - processed.length),
        });
        for (const workItem of Array.isArray(babysitItems) ? babysitItems : []) {
          const { repoCfg, pr, health, statePath } = workItem;
          try {
            const babysitRecord = {
              id: crypto.randomUUID(),
              repo: repoCfg.repo,
              rawIdea: `自动维护 PR #${pr.number} (${pr.title})：${health.reason}`,
              clarification: health.clarification || '',
              branchMode: 'stack',
              targetBranch: pr.headRefName,
              branchDecision: {
                action: 'stack',
                targetBranch: pr.headRefName,
                routedBy: 'babysitter',
                reason: health.reason,
              },
              branchDecisionResolved: true,
              routeCandidates: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              stage: 'queued',
              currentStep: 0,
              activeRole: 'PR 保姆自动自愈',
              issuesDisabled: true,
              prNumber: pr.number,
              prUrl: pr.url,
              branch: pr.headRefName,
              spec: {
                decision: 'READY',
                title: pr.title || `fix(pr-#${pr.number}): resolve PR check/comment`,
                issueType: 'type:chore',
                priority: 'priority:p2',
                problem: health.reason,
                proposedSolution: health.clarification || health.reason,
                targetFiles: [],
                acceptanceCriteria: ['Existing CI / verification passes completely on updated PR branch'],
              },
              modelTrace: {},
              timeline: [],
              repoMeta: { ...repoCfg },
            };
            const res = await runIdeaPipelineFn({
              config: fullConfig,
              ideaRecord: babysitRecord,
              dirs,
              effort: fullConfig.defaultEffort || null,
              lockAlreadyHeld: true,
            });
            let postWatermark = Number(health.newWatermarkId || 0);
            try {
              const latestPrComments = fetchCommentsFn(repoCfg.repo, pr.number) || [];
              postWatermark = latestPrComments.reduce((acc, c) => Math.max(acc, Number(c?.id || 0)), postWatermark);
            } catch {
              // Non-fatal.
            }
            recordBabysitOutcome(statePath, repoCfg.repo, pr.number, {
              headSha: health.headSha,
              watermarkId: postWatermark,
              reason: health.reason,
              resetAttempts: res.stage === 'sandbox_merged',
            });
            babysitterActions.push({
              repo: repoCfg.repo,
              prNumber: pr.number,
              kind: health.kind,
              stage: res.stage,
            });
            processed.push({
              itemId: `babysit:${repoCfg.repo}#${pr.number}`,
              ideaId: res.id,
              repo: repoCfg.repo,
              stage: res.stage,
              prUrl: res.prUrl || pr.url || null,
            });
          } catch (singleBsErr) {
            recordBabysitOutcome(statePath, repoCfg.repo, pr.number, {
              headSha: health.headSha,
              watermarkId: health.newWatermarkId,
              reason: String(singleBsErr?.message || singleBsErr).slice(0, 150),
              resetAttempts: false,
            });
            babysitterActions.push({
              repo: repoCfg.repo,
              prNumber: pr.number,
              kind: health.kind,
              ok: false,
              error: String(singleBsErr?.message || singleBsErr).slice(0, 200),
            });
          }
        }
      } catch (bsErr) {
        babysitterActions.push({ ok: false, error: String(bsErr?.message || bsErr).slice(0, 300) });
      }
    }

    let scoutSummary = null;
    if ((processed.length === 0 || forceScout) && freePoolHealth.ok) {
      try {
        scoutSummary = await runScoutFn(fullConfig, discoveredRepos, {
          dirs,
          boardMeta: projectMeta,
          force: Boolean(forceScout),
          dryRun: false,
          maxReposPerTick: 1,
        });
      } catch (scoutErr) {
        scoutSummary = { ok: false, error: String(scoutErr?.message || scoutErr).slice(0, 300) };
      }
    }

    const result = {
      ok: true,
      status: 'completed',
      totalRepos: discoveredRepos.length,
      freePoolHealth,
      benchmarkSummary,
      syncWarning,
      syncSummary,
      resumesFound: resumes.length,
      todosFound: todos.length,
      babysitterActions,
      scoutSummary,
      processed,
    };
    appendAutopilotLog(dirs.logs, {
      ts: new Date().toISOString(),
      status: 'completed',
      dryRun: false,
      durationMs: Date.now() - startedAtMs,
      totalRepos: discoveredRepos.length,
      freePoolHealth,
      syncWarning,
      syncSummary,
      resumesFound: resumes.length,
      todosFound: todos.length,
      babysitterCount: babysitterActions.length,
      scoutRan: scoutSummary?.ran ?? 0,
      processedCount: processed.length,
      processed,
    });
    return result;
  } catch (fatalErr) {
    appendAutopilotLog(dirs.logs, {
      ts: new Date().toISOString(),
      status: 'error',
      dryRun: Boolean(dryRun),
      durationMs: Date.now() - startedAtMs,
      error: String(fatalErr?.message || fatalErr).slice(0, 500),
      processedCount: 0,
    });
    throw fatalErr;
  } finally {
    releaseLock(lockPath);
  }
}

function parseCliArgs(argv) {
  const opts = {
    configPath: path.join(__dirname, 'repos.local.json'),
    once: true,
    dryRun: false,
    skipSync: false,
    forceScout: false,
    maxItems: 2,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') opts.once = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-sync') opts.skipSync = true;
    else if (arg === '--scout-now') opts.forceScout = true;
    else if (arg === '--max-items' && i + 1 < argv.length) {
      i += 1;
      opts.maxItems = Math.max(1, Number.parseInt(argv[i], 10) || 2);
    } else if (arg === '--config' && i + 1 < argv.length) {
      i += 1;
      opts.configPath = path.resolve(argv[i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node local-worker/project-autopilot.mjs [--once] [--dry-run] [--skip-sync] [--max-items 2] [--config path]');
      process.exit(0);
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
    const summary = await runAutopilotOnce(config, {
      baseDir: __dirname,
      maxItems: opts.maxItems,
      dryRun: opts.dryRun,
      skipSync: opts.skipSync,
      forceScout: opts.forceScout,
    });
    console.log(JSON.stringify(summary, null, 2));
  })().catch((err) => {
    console.error(`[project-autopilot] ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
