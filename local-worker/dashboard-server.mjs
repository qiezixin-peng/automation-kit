#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isSafeTargetBranchName } from './antigravity-worker.mjs';
import {
  DEFAULT_ROLE_ROUTING,
  isLoopbackHttpUrl,
  normalizeProvidersConfig,
  probeOpenAiEndpoint,
  resolveProviderApiKey,
  sanitizeModelRoutingForUi,
} from './agent-runner.mjs';
import {
  buildWorkstreamsForRepo,
  decideBranchRoute,
  extractLinkedIssues,
  extractPrSummary,
} from './branch-intelligence.mjs';
import { loadIdeasStore, resolveTargetRepo, upsertIdeaRecord } from './idea-pipeline.mjs';
import { discoverAllRepos } from './repo-discovery.mjs';
import {
  collectBranchDetail,
  collectRepoSnapshot,
  ghApiJsonOrNull,
  groupKanbanItems,
  isDependabotAuthor,
  mapConcurrent,
  normalizeKanbanCard,
  parseRecentLogs,
  queryWindowsScheduledTask,
  readWorkerLockStatus,
} from './repo-snapshot.mjs';

export { groupKanbanItems, isDependabotAuthor, parseRecentLogs };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CACHE_TTL_MS = 60_000;
const MAX_JOB_OUTPUT_CHARS = 65_536;
const ASSET_MIME_TYPES = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
});

/**
 * Validate and sanitize a `POST /api/actions/run-worker` payload against `repos.local.json`.
 */
export function validateActionRequest(body, config) {
  const payload = body && typeof body === 'object' ? body : {};
  const mode = String(payload.mode || 'all').trim().toLowerCase();
  if (!['all', 'plan', 'implement'].includes(mode)) {
    return { ok: false, error: `无效的执行模式: ${mode}` };
  }

  const rawMax = payload.maxIssues === undefined ? 2 : Number(payload.maxIssues);
  if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > 10) {
    return { ok: false, error: 'maxIssues 必须是 1 到 10 之间的整数' };
  }

  const repo = payload.repo ? String(payload.repo).trim() : '';
  if (repo) {
    const allowed = (config?.repos || []).some((r) => r.repo === repo && r.enabled !== false && !r.dashboardOnly);
    if (!allowed) {
      return { ok: false, error: `仓库未启用 AI 自动执行或不在白名单: ${repo}` };
    }
  }

  return {
    ok: true,
    value: {
      repo,
      mode,
      continuous: payload.continuous !== false,
      maxIssues: rawMax,
      dryRun: Boolean(payload.dryRun),
    },
  };
}

/**
 * Validate a natural-language idea submission payload and resolve target repo & branch strategy.
 */
export function validateIdeaSubmission(body, config) {
  const payload = body && typeof body === 'object' ? body : {};
  const idea = String(payload.idea || '').trim();
  if (!idea) {
    return { ok: false, error: '请先输入你的想法或需求描述。' };
  }
  if (idea.length > 4000) {
    return { ok: false, error: '单条想法描述请控制在 4000 字符以内。' };
  }
  const explicitRepo = payload.repo ? String(payload.repo).trim() : '';
  if (payload.requireExplicitRepo === true && !explicitRepo) {
    return { ok: false, error: '请先在左侧选择一个目标仓库，再输入想法。' };
  }
  const target = resolveTargetRepo(idea, explicitRepo, config);
  if (!target.ok) {
    return { ok: false, error: target.error, candidates: target.candidates || [] };
  }

  const branchMode = String(payload.branchMode || 'auto').trim().toLowerCase();
  if (!['auto', 'new', 'stack'].includes(branchMode)) {
    return { ok: false, error: `无效的分叉模式: ${branchMode}` };
  }
  let targetBranch = null;
  if (branchMode === 'stack') {
    targetBranch = String(payload.targetBranch || '').trim();
    const defaultBranch = target.repoCfg.defaultBranch || 'main';
    if (!isSafeTargetBranchName(targetBranch, defaultBranch)) {
      return { ok: false, error: '叠加分叉模式必须选择已有的非主线分支（禁止 main / master）。' };
    }
  }

  return { ok: true, value: { idea, repoCfg: target.repoCfg, branchMode, targetBranch } };
}

/**
 * Validate a human clarification or 1-click branch routing reply for a blocked idea.
 */
export function validateIdeaReply(body, defaultBranch = 'main') {
  const payload = body && typeof body === 'object' ? body : {};
  let reply = String(payload.reply || '').trim();
  const rawMode = payload.branchMode ? String(payload.branchMode).trim().toLowerCase() : '';

  let branchMode = null;
  let targetBranch = null;
  if (rawMode) {
    if (rawMode !== 'new' && rawMode !== 'stack') {
      return { ok: false, error: `无效的分叉决策模式: ${rawMode}` };
    }
    branchMode = rawMode;
    if (branchMode === 'stack') {
      targetBranch = String(payload.targetBranch || '').trim();
      if (!isSafeTargetBranchName(targetBranch, defaultBranch)) {
        return { ok: false, error: '叠加分叉决策必须选择非主线安全分支（禁止 main / master）。' };
      }
      if (!reply) {
        reply = `确定叠加到已有分叉 ${targetBranch} 继续开发`;
      }
    } else if (!reply) {
      reply = '确定从 main 新开独立分叉开发';
    }
  }

  if (!reply) {
    return { ok: false, error: '回复内容不能为空。' };
  }
  if (reply.length > 4000) {
    return { ok: false, error: '回复内容请控制在 4000 字符以内。' };
  }
  return { ok: true, value: { reply, branchMode, targetBranch } };
}

/**
 * Validate and sanitize model routing & FreeLLMAPI settings updates against `repos*.json`.
 */
export function validateModelSettingsUpdate(body, config) {
  const payload = body && typeof body === 'object' ? body : null;
  if (!payload) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }

  const normalized = normalizeProvidersConfig(config);
  const result = {};

  if (payload.activeSubscription !== undefined) {
    const subId = String(payload.activeSubscription || '').trim();
    const candidate = normalized.providers[subId];
    if (!candidate || candidate.isFreePool) {
      return { ok: false, error: `不支持的主力订阅提供商: ${subId}` };
    }
    result.activeSubscription = subId;
  }

  if (payload.freellmapi !== undefined) {
    const fl = payload.freellmapi;
    if (!fl || typeof fl !== 'object') {
      return { ok: false, error: 'freellmapi 配置格式无效' };
    }
    const nextFl = {};
    if (fl.enabled !== undefined) {
      nextFl.enabled = Boolean(fl.enabled);
    }
    if (fl.baseUrl !== undefined) {
      const url = String(fl.baseUrl || '').trim();
      if (!isLoopbackHttpUrl(url)) {
        return { ok: false, error: 'FreeLLMAPI 地址仅允许本机回环地址 (127.0.0.1 / localhost / ::1)' };
      }
      nextFl.baseUrl = url;
    }
    if (fl.model !== undefined) {
      const model = String(fl.model || '').trim();
      if (!model || model.length > 120) {
        return { ok: false, error: 'FreeLLMAPI 模型名不能为空且不能超过 120 字符' };
      }
      nextFl.model = model;
    }
    if (fl.clearApiKey === true) {
      nextFl.clearApiKey = true;
    } else if (fl.apiKey !== undefined) {
      const apiKey = String(fl.apiKey || '').trim();
      if (apiKey.length > 512) {
        return { ok: false, error: 'API Key 长度超出限制' };
      }
      if (apiKey) {
        nextFl.apiKey = apiKey;
      }
    }
    result.freellmapi = nextFl;
  }

  if (payload.roleRouting !== undefined) {
    const rr = payload.roleRouting;
    if (!rr || typeof rr !== 'object' || Array.isArray(rr)) {
      return { ok: false, error: 'roleRouting 配置格式无效' };
    }
    const validRoles = new Set(Object.keys(DEFAULT_ROLE_ROUTING));
    const nextRouting = {};
    for (const [role, target] of Object.entries(rr)) {
      if (!validRoles.has(role)) {
        return { ok: false, error: `未知路由角色: ${role}` };
      }
      const targetStr = String(target || '').trim();
      if (targetStr !== 'subscription' && !normalized.providers[targetStr]) {
        return { ok: false, error: `角色 "${role}" 指定了无效提供商 "${targetStr}"` };
      }
      nextRouting[role] = targetStr;
    }
    result.roleRouting = nextRouting;
  }

  return { ok: true, value: result };
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return true;
  const hostOnly = String(hostHeader).split(':')[0].trim().toLowerCase();
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost';
}

function isLoopbackOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  } catch {
    return false;
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, limitBytes = 32_768) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticUiAsset(res, uiAssetsDir, rawRelPath) {
  let relName = '';
  try {
    relName = decodeURIComponent(rawRelPath || '').replace(/^\/+/, '');
  } catch {
    sendJson(res, 400, { error: 'Invalid asset path' });
    return;
  }
  if (!relName || relName.includes('\0') || relName.includes('\\') || relName.split('/').includes('..')) {
    sendJson(res, 403, { error: 'Forbidden asset path' });
    return;
  }
  const baseDir = path.resolve(uiAssetsDir);
  const resolved = path.resolve(baseDir, relName);
  if (resolved !== baseDir && !resolved.startsWith(`${baseDir}${path.sep}`)) {
    sendJson(res, 403, { error: 'Forbidden asset traversal' });
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const mime = ASSET_MIME_TYPES[ext];
  if (!mime) {
    sendJson(res, 403, { error: 'Unsupported asset extension' });
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    sendJson(res, 404, { error: 'Asset not found' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-store',
  });
  res.end(fs.readFileSync(resolved));
}

/**
 * Create the local 127.0.0.1 Web dashboard server with modular UI, branch introspection,
 * AI 0 route-preview, and CSRF-protected trigger endpoints.
 */
export function createDashboardServer({
  configPath = path.join(__dirname, 'repos.local.json'),
  csrfToken = crypto.randomBytes(32).toString('hex'),
  uiHtmlPath = path.join(__dirname, 'ui', 'index.html'),
  uiAssetsDir = path.join(__dirname, 'ui'),
  workerScriptPath = path.join(__dirname, 'antigravity-worker.mjs'),
  syncScriptPath = path.join(__dirname, 'project-sync.mjs'),
  ideaPipelineScriptPath = path.join(__dirname, 'idea-pipeline.mjs'),
  decideBranchRouteFn = decideBranchRoute,
  discoverReposFn = discoverAllRepos,
  ghApiFn = ghApiJsonOrNull,
} = {}) {
  const stateDir = path.join(path.dirname(workerScriptPath), '.state');
  const logsDir = path.join(stateDir, 'logs');
  const lockPath = path.join(stateDir, 'worker.lock');
  const ideasPath = path.join(stateDir, 'ideas.json');
  const briefsDir = path.join(stateDir, 'briefs');
  const tmpDir = path.join(stateDir, 'tmp');
  const startedAt = new Date().toISOString();

  let overviewCache = { ts: 0, promise: null, data: null };
  let activeJob = null;

  function loadConfig() {
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }

  async function loadEffectiveConfig(forceRefresh = false) {
    const rawConfig = loadConfig();
    const discovery = await discoverReposFn(rawConfig, {
      forceRefresh,
      baseDir: path.dirname(configPath),
    });
    return {
      rawConfig,
      config: { ...rawConfig, repos: discovery?.repos || [] },
      discoveryMeta: discovery?.meta || null,
    };
  }

  async function resolveRepoOpenPrsAndWorkstreams(repoCfg, ideas) {
    const cachedRepo =
      overviewCache.data && Date.now() - overviewCache.ts < CACHE_TTL_MS
        ? (overviewCache.data.repos || []).find((r) => r.repo === repoCfg.repo)
        : null;
    if (cachedRepo) {
      return {
        openPrs: cachedRepo.openPrs || [],
        workstreams: cachedRepo.workstreams || [],
      };
    }

    const prsData = await ghApiFn(`repos/${repoCfg.repo}/pulls?state=open&per_page=50`);
    const reviewPrs = (Array.isArray(prsData) ? prsData : []).filter((p) => !isDependabotAuthor(p.user?.login));
    const defaultBranch = repoCfg.defaultBranch || 'main';
    const openPrs = reviewPrs.map((pr) => ({
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      headBranch: pr.head?.ref || '',
      baseBranch: pr.base?.ref || defaultBranch,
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
    return { openPrs, workstreams };
  }

  async function buildOverview(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && overviewCache.data && now - overviewCache.ts < CACHE_TTL_MS) {
      return { ...overviewCache.data, activeJob };
    }
    if (!forceRefresh && overviewCache.promise) {
      const data = await overviewCache.promise;
      return { ...data, activeJob };
    }

    const loader = (async () => {
      const { config, discoveryMeta } = await loadEffectiveConfig(forceRefresh);
      const norm = normalizeProvidersConfig(config);
      const flCfg = norm.providers.freellmapi || {};
      const flKey = resolveProviderApiKey(flCfg);
      const ideas = loadIdeasStore(ideasPath);
      const [scheduler, repoResults, freeLlmApiHealth] = await Promise.all([
        queryWindowsScheduledTask(),
        mapConcurrent(config.repos || [], 10, (repoCfg) =>
          collectRepoSnapshot(repoCfg, ideas, {
            lightweight: repoCfg.openIssuesHint === 0,
            includeExtras: false,
            ghApiFn,
          }),
        ),
        isLoopbackHttpUrl(flCfg.baseUrl || '')
          ? probeOpenAiEndpoint({ baseUrl: flCfg.baseUrl, apiKey: flKey, timeoutMs: 1200 })
          : Promise.resolve({ reachable: false, serverUp: false, authOk: false, modelCount: 0, error: 'Invalid URL' }),
      ]);

      const allCards = [];
      const dependabotPrs = [];
      const repos = [];

      for (const r of repoResults) {
        for (const issue of r.raw.openIssues) allCards.push(normalizeKanbanCard(r, issue, 'issue'));
        for (const issue of r.raw.closedIssues) allCards.push(normalizeKanbanCard(r, issue, 'issue'));
        for (const pr of r.raw.reviewPrs) allCards.push(normalizeKanbanCard(r, pr, 'pr'));
        for (const pr of r.raw.dependabotPrs) {
          dependabotPrs.push({
            repo: r.repo,
            stage: r.stage,
            number: pr.number,
            title: pr.title,
            url: pr.html_url,
            updatedAt: pr.updated_at,
          });
        }
        const { raw, ...summaryRepo } = r;
        repos.push(summaryRepo);
      }

      const projectOwner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
      const projectNumber = Number(config.project?.number ?? 1);
      const result = {
        generatedAt: new Date().toISOString(),
        projectUrl: `https://github.com/users/${projectOwner}/projects/${projectNumber}`,
        notificationPolicy: config.notifications?.policy || 'blocked-only',
        discoveryMeta,
        scheduler,
        workerLock: readWorkerLockStatus(lockPath),
        recentRuns: parseRecentLogs(logsDir, 30),
        ideas,
        modelRouting: sanitizeModelRoutingForUi(config),
        freeLlmApiHealth,
        repos,
        kanban: groupKanbanItems(allCards),
        dependabotPrs: dependabotPrs.sort(
          (a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0),
        ),
      };
      overviewCache = { ts: Date.now(), promise: null, data: result };
      return result;
    })().catch((err) => {
      overviewCache.promise = null;
      throw err;
    });

    overviewCache.promise = loader;
    const data = await loader;
    return { ...data, activeJob };
  }

  function launchBackgroundJob(action, commandLabel, scriptPath, args) {
    if (activeJob && activeJob.status === 'running') {
      return null;
    }
    const job = {
      id: crypto.randomUUID(),
      action,
      commandLabel,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      output: '',
    };
    activeJob = job;

    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: path.dirname(scriptPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const appendOutput = (chunk) => {
      job.output = (job.output + chunk.toString('utf8')).slice(-MAX_JOB_OUTPUT_CHARS);
    };
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.on('error', (err) => {
      appendOutput(`\n[spawn error] ${err.message}\n`);
      job.status = 'failed';
      job.exitCode = 1;
      job.finishedAt = new Date().toISOString();
    });
    child.on('close', (code) => {
      job.exitCode = code ?? 1;
      job.status = code === 0 ? 'success' : 'failed';
      job.finishedAt = new Date().toISOString();
      overviewCache.ts = 0;
    });
    return job;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, pid: process.pid, startedAt });
        return;
      }

      if (req.method === 'GET' && pathname === '/') {
        const template = fs.readFileSync(uiHtmlPath, 'utf8');
        const config = loadConfig();
        const owner = config.project?.owner || config.allowedActor || 'qiezixin-peng';
        const num = Number(config.project?.number ?? 1);
        const html = template
          .replaceAll('__DASHBOARD_CSRF_TOKEN__', JSON.stringify(csrfToken))
          .replaceAll('__CLOUD_PROJECT_URL__', `https://github.com/users/${owner}/projects/${num}`);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/assets/')) {
        serveStaticUiAsset(res, uiAssetsDir, pathname.slice('/assets/'.length));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/overview') {
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        const data = await buildOverview(forceRefresh);
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/repo-detail') {
        const repoParam = String(reqUrl.searchParams.get('repo') || '').trim();
        const { config } = await loadEffectiveConfig(false);
        const paramLower = repoParam.toLowerCase();
        const repoCfg =
          (config.repos || []).find((r) => r.repo.toLowerCase() === paramLower) ||
          (config.repos || []).find((r) => r.repo.split('/').pop().toLowerCase() === paramLower);
        if (!repoCfg) {
          sendJson(res, 404, { error: `未找到仓库配置: ${repoParam}` });
          return;
        }
        const ideas = loadIdeasStore(ideasPath);
        const fullSnap = await collectRepoSnapshot(repoCfg, ideas, {
          lightweight: false,
          includeExtras: true,
          ghApiFn,
        });
        const { raw, ...summaryRepo } = fullSnap;
        if (overviewCache.data && Array.isArray(overviewCache.data.repos)) {
          const idx = overviewCache.data.repos.findIndex((r) => r.repo === summaryRepo.repo);
          if (idx >= 0) overviewCache.data.repos[idx] = summaryRepo;
        }
        sendJson(res, 200, { ok: true, repo: summaryRepo });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/branch-detail') {
        const repoParam = String(reqUrl.searchParams.get('repo') || '').trim();
        const branchParam = String(reqUrl.searchParams.get('branch') || '').trim();
        const { config } = await loadEffectiveConfig(false);
        const paramLower = repoParam.toLowerCase();
        const repoCfg =
          (config.repos || []).find((r) => r.repo.toLowerCase() === paramLower) ||
          (config.repos || []).find((r) => r.repo.split('/').pop().toLowerCase() === paramLower);
        if (!repoCfg) {
          sendJson(res, 404, { error: `未找到仓库配置: ${repoParam}` });
          return;
        }
        if (!isSafeTargetBranchName(branchParam, repoCfg.defaultBranch || 'main')) {
          sendJson(res, 400, { error: `不允许查看受保护主线或非法分支: ${branchParam || '(empty)'}` });
          return;
        }
        const ideas = loadIdeasStore(ideasPath);
        const { openPrs, workstreams } = await resolveRepoOpenPrsAndWorkstreams(repoCfg, ideas);
        const openPr = openPrs.find((p) => p.headBranch === branchParam) || null;
        const detail = await collectBranchDetail({
          repoCfg,
          branchName: branchParam,
          openPr,
          siblingWorkstreams: workstreams,
          ideas,
          ghApiFn,
        });
        sendJson(res, 200, { ok: true, detail });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/actions/status') {
        sendJson(res, 200, {
          activeJob,
          recentRuns: parseRecentLogs(logsDir, 15),
          ideas: loadIdeasStore(ideasPath),
          workerLock: readWorkerLockStatus(lockPath),
        });
        return;
      }

      if (
        req.method === 'POST' &&
        (pathname.startsWith('/api/actions/') ||
          pathname.startsWith('/api/ideas') ||
          pathname.startsWith('/api/repos/') ||
          pathname.startsWith('/api/settings/'))
      ) {
        if (!isLoopbackHost(req.headers.host) || !isLoopbackOrigin(req.headers.origin)) {
          sendJson(res, 403, { error: 'Forbidden non-loopback request' });
          return;
        }
        const providedToken = String(req.headers['x-dashboard-token'] || '');
        if (!providedToken || providedToken !== csrfToken) {
          sendJson(res, 403, { error: 'Missing or invalid X-Dashboard-Token' });
          return;
        }

        if (pathname === '/api/repos/sync') {
          const data = await buildOverview(true);
          sendJson(res, 200, {
            ok: true,
            discoveryMeta: data.discoveryMeta || null,
            totalRepos: (data.repos || []).length,
          });
          return;
        }

        if (pathname === '/api/settings/models') {
          const body = await readJsonBody(req);
          const config = loadConfig();
          const check = validateModelSettingsUpdate(body, config);
          if (!check.ok) {
            sendJson(res, 400, { error: check.error });
            return;
          }

          if (check.value.activeSubscription !== undefined) {
            config.activeSubscription = check.value.activeSubscription;
          }
          if (check.value.freellmapi) {
            const norm = normalizeProvidersConfig(config);
            config.providers = config.providers && typeof config.providers === 'object' ? config.providers : {};
            const currentFl = {
              driver: 'openai-http',
              label: 'FreeLLMAPI 免费池',
              baseUrl: norm.providers.freellmapi.baseUrl,
              apiKeyEnv: norm.providers.freellmapi.apiKeyEnv || 'FREELLMAPI_KEY',
              model: norm.providers.freellmapi.model,
              enabled: norm.providers.freellmapi.enabled,
              isFreePool: true,
              ...(config.providers.freellmapi || {}),
            };
            const { clearApiKey, apiKey, ...restFl } = check.value.freellmapi;
            Object.assign(currentFl, restFl);
            if (clearApiKey) {
              delete currentFl.apiKey;
            } else if (apiKey) {
              currentFl.apiKey = apiKey;
            }
            config.providers.freellmapi = currentFl;
          }
          if (check.value.roleRouting) {
            config.roleRouting = { ...(config.roleRouting || {}), ...check.value.roleRouting };
          }

          fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
          overviewCache.ts = 0;

          const updatedNorm = normalizeProvidersConfig(config);
          const flCfg = updatedNorm.providers.freellmapi || {};
          const freeLlmApiHealth = await probeOpenAiEndpoint({
            baseUrl: flCfg.baseUrl || 'http://127.0.0.1:31415/v1',
            apiKey: resolveProviderApiKey(flCfg),
            timeoutMs: 1800,
          });
          sendJson(res, 200, {
            ok: true,
            modelRouting: sanitizeModelRoutingForUi(config),
            freeLlmApiHealth,
          });
          return;
        }

        if (pathname === '/api/settings/test-freellmapi') {
          const body = await readJsonBody(req);
          const config = loadConfig();
          const norm = normalizeProvidersConfig(config);
          const savedFl = norm.providers.freellmapi || {};
          const targetUrl = String(body?.baseUrl || savedFl.baseUrl || 'http://127.0.0.1:31415/v1').trim();
          if (!isLoopbackHttpUrl(targetUrl)) {
            sendJson(res, 400, { error: 'FreeLLMAPI 地址仅允许本机回环地址 (127.0.0.1 / localhost / ::1)' });
            return;
          }
          const effectiveKey = String(body?.apiKey || '').trim() || resolveProviderApiKey(savedFl);
          const probe = await probeOpenAiEndpoint({
            baseUrl: targetUrl,
            apiKey: effectiveKey,
            timeoutMs: 3000,
          });
          sendJson(res, 200, { ok: true, probe });
          return;
        }

        if (pathname === '/api/ideas/route-preview') {
          const body = await readJsonBody(req);
          const { config } = await loadEffectiveConfig(false);
          const check = validateIdeaSubmission(
            { ...(body && typeof body === 'object' ? body : {}), requireExplicitRepo: true, branchMode: 'auto' },
            config,
          );
          if (!check.ok) {
            sendJson(res, 400, { error: check.error, candidates: check.candidates || [] });
            return;
          }
          const ideas = loadIdeasStore(ideasPath);
          const { workstreams } = await resolveRepoOpenPrsAndWorkstreams(check.value.repoCfg, ideas);
          const decision = await decideBranchRouteFn({
            config,
            repoCfg: check.value.repoCfg,
            rawIdea: check.value.idea,
            workstreams,
            dirs: { briefs: briefsDir },
          });
          sendJson(res, 200, {
            ok: true,
            repo: check.value.repoCfg.repo,
            shortName: check.value.repoCfg.repo.split('/').pop(),
            decision,
            workstreams,
          });
          return;
        }

        if (pathname === '/api/ideas') {
          if (activeJob && activeJob.status === 'running') {
            sendJson(res, 409, { error: '已有后台任务正在执行，请等待当前任务完成后再提交新想法。', activeJob });
            return;
          }
          const body = await readJsonBody(req);
          const { config } = await loadEffectiveConfig(false);
          const check = validateIdeaSubmission(body, config);
          if (!check.ok) {
            sendJson(res, 400, { error: check.error, candidates: check.candidates || [] });
            return;
          }

          const isAuto = check.value.branchMode === 'auto';
          const ideaRecord = {
            id: crypto.randomUUID(),
            repo: check.value.repoCfg.repo,
            repoMeta: {
              defaultBranch: check.value.repoCfg.defaultBranch || 'main',
              localPath: check.value.repoCfg.localPath || '',
              stage: check.value.repoCfg.stage || 'dev',
              readOnly: Boolean(check.value.repoCfg.readOnly),
              hasIssues: check.value.repoCfg.hasIssues !== false,
              canPush: check.value.repoCfg.canPush !== false,
              useIsolatedClone: Boolean(check.value.repoCfg.useIsolatedClone),
            },
            rawIdea: check.value.idea,
            clarification: '',
            branchMode: check.value.branchMode,
            targetBranch: check.value.targetBranch,
            branchDecision: null,
            branchDecisionResolved: !isAuto,
            routeCandidates: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            stage: 'queued',
            currentStep: isAuto ? 0 : 1,
            activeRole: isAuto ? 'AI 0 · 智能判断分叉归属' : '准备进入需求细化',
            issueNumber: null,
            issueUrl: null,
            issueNodeId: null,
            prNumber: null,
            prUrl: null,
            branch: check.value.targetBranch,
            draft: false,
            spec: null,
            specReviewerNotes: null,
            codeReviewSummary: null,
            questionsForUser: [],
            blockedReason: null,
            modelTrace: {},
            timeline: [],
          };
          upsertIdeaRecord(ideasPath, ideaRecord);

          const job = launchBackgroundJob(
            'idea-pipeline',
            `4-AI 接力 · ${check.value.repoCfg.repo.split('/').pop()}`,
            ideaPipelineScriptPath,
            ['--config', configPath, '--resume-id', ideaRecord.id],
          );
          sendJson(res, 202, { ok: true, idea: ideaRecord, job });
          return;
        }

        const replyMatch = pathname.match(/^\/api\/ideas\/([^/]+)\/reply$/);
        if (replyMatch) {
          if (activeJob && activeJob.status === 'running') {
            sendJson(res, 409, { error: '已有后台任务正在执行，请稍后再试。', activeJob });
            return;
          }
          const ideaId = decodeURIComponent(replyMatch[1]);
          const existing = loadIdeasStore(ideasPath).find((x) => x.id === ideaId);
          if (!existing) {
            sendJson(res, 404, { error: `未找到想法记录: ${ideaId}` });
            return;
          }
          const { config } = await loadEffectiveConfig(false);
          const repoCfg = (config.repos || []).find((r) => r.repo === existing.repo);
          const body = await readJsonBody(req);
          const check = validateIdeaReply(body, repoCfg?.defaultBranch || 'main');
          if (!check.ok) {
            sendJson(res, 400, { error: check.error });
            return;
          }
          fs.mkdirSync(tmpDir, { recursive: true });
          const replyFile = path.join(tmpDir, `reply-${ideaId}-${Date.now()}.txt`);
          fs.writeFileSync(replyFile, check.value.reply, 'utf8');

          const cliArgs = ['--config', configPath, '--resume-id', ideaId, '--reply-file', replyFile];
          if (check.value.branchMode) {
            cliArgs.push('--branch-mode', check.value.branchMode);
            if (check.value.targetBranch) {
              cliArgs.push('--target-branch', check.value.targetBranch);
            }
          }

          const job = launchBackgroundJob(
            'idea-reply',
            `恢复接力 · ${existing.repo.split('/').pop()}`,
            ideaPipelineScriptPath,
            cliArgs,
          );
          sendJson(res, 202, { ok: true, idea: existing, job });
          return;
        }

        if (pathname === '/api/actions/sync-board') {
          const job = launchBackgroundJob(
            'sync-board',
            'project-sync --setup-board --sync-all',
            syncScriptPath,
            ['--config', configPath, '--setup-board', '--sync-all'],
          );
          if (!job) {
            sendJson(res, 409, { error: '已有后台任务正在执行，请等待完成后再触发。', activeJob });
            return;
          }
          sendJson(res, 202, { ok: true, job });
          return;
        }

        if (pathname === '/api/actions/run-worker') {
          const body = await readJsonBody(req);
          const { config } = await loadEffectiveConfig(false);
          const check = validateActionRequest(body, config);
          if (!check.ok) {
            sendJson(res, 400, { error: check.error });
            return;
          }
          const args = ['--config', configPath, '--mode', check.value.mode, '--max-issues', String(check.value.maxIssues)];
          if (check.value.repo) args.push('--repo', check.value.repo);
          if (check.value.continuous) args.push('--continuous');
          if (check.value.dryRun) args.push('--dry-run');

          const label = `worker ${check.value.dryRun ? 'dry-run' : check.value.mode}${check.value.repo ? ` (${check.value.repo})` : ''}`;
          const job = launchBackgroundJob('run-worker', label, workerScriptPath, args);
          if (!job) {
            sendJson(res, 409, { error: '已有后台任务正在执行，请等待完成后再触发。', activeJob });
            return;
          }
          sendJson(res, 202, { ok: true, job });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err?.message || 'Internal server error' });
    }
  });

  return { server, csrfToken, buildOverview };
}

function parseServerArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 4789,
    configPath: path.join(__dirname, 'repos.local.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && i + 1 < argv.length) {
      i += 1;
      opts.port = Number.parseInt(argv[i], 10);
    } else if (arg === '--config' && i + 1 < argv.length) {
      i += 1;
      opts.configPath = path.resolve(argv[i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node local-worker/dashboard-server.mjs [--port 4789] [--config path]');
      process.exit(0);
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
  const opts = parseServerArgs(process.argv.slice(2));
  const { server } = createDashboardServer({ configPath: opts.configPath });
  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    console.log(`[dashboard] Listening on http://${opts.host}:${addr.port}`);
  });
}
