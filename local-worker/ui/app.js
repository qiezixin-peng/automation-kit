import {
  fetchActionsStatus,
  fetchOverview,
  fetchRepoDetail,
  previewIdeaRoute,
  replyToIdea,
  submitIdeaRequest,
  syncGitHubRepos,
} from './api.js';
import { createDetailDrawer } from './detail-drawer.js';
import { renderInboxView } from './inbox-view.js';
import { renderRepoView } from './repo-view.js';
import { createSettingsDrawer } from './settings-drawer.js';
import { renderSidebar } from './sidebar.js';
import { canDevelopRepo, esc, shortRepoName, showToast } from './utils.js';

const state = {
  overview: null,
  selectedRepo: null,
  filterQuery: '',
  expandedSections: {},
  syncingRepos: false,
  hydratingRepos: new Set(),
  draftByRepo: {},
  modeByRepo: {},
  targetBranchByRepo: {},
  modePanelOpenByRepo: {},
  routePreviewByRepo: {},
  submitting: false,
  consoleOpen: false,
  pollTimer: null,
};

const sidebarEl = document.getElementById('sidebar');
const inboxViewEl = document.getElementById('inboxView');
const repoViewEl = document.getElementById('repoView');
const cmdBackdrop = document.getElementById('cmdPaletteModal');
const cmdInput = document.getElementById('cmdSearchInput');
const cmdList = document.getElementById('cmdRepoList');

let detailDrawer = null;
let settingsDrawer = null;

function updateUrlHash(repo) {
  if (!repo) {
    if (window.location.hash !== '#inbox') history.replaceState(null, '', '#inbox');
    return;
  }
  const sName = shortRepoName(repo);
  const repos = state.overview?.repos || [];
  const collision = repos.filter((r) => shortRepoName(r.repo).toLowerCase() === sName.toLowerCase()).length > 1;
  const targetHash = collision
    ? `#repo/${encodeURIComponent(repo.split('/')[0])}/${encodeURIComponent(sName)}`
    : `#repo/${encodeURIComponent(sName)}`;
  if (window.location.hash !== targetHash) {
    history.replaceState(null, '', targetHash);
  }
}

function resolveRepoFromHash(repos = []) {
  const h = String(window.location.hash || '').trim();
  if (!h || h === '#inbox') return null;
  const m = h.match(/^#repo\/(.+)$/);
  if (!m) return null;
  let target = '';
  try {
    target = decodeURIComponent(m[1]).toLowerCase();
  } catch {
    return null;
  }
  const found = repos.find(
    (r) => r.repo.toLowerCase() === target || shortRepoName(r.repo).toLowerCase() === target,
  );
  return found ? found.repo : null;
}

function renderTopHeader(data) {
  const mr = data.modelRouting || {};
  const fl = mr.providers?.freellmapi || {};
  const flH = data.freeLlmApiHealth || {};
  const subLabel = mr.providers?.[mr.activeSubscription]?.label || mr.activeSubscription || 'Antigravity';

  document.getElementById('chipSub').textContent = `主力 · ${subLabel}`;
  const chipFree = document.getElementById('chipFree');
  chipFree.className = 'status-chip';
  if (flH.reachable && fl.enabled) {
    chipFree.classList.add('ok');
    chipFree.textContent = `免费池 · 在线 (${flH.modelCount || 0})`;
  } else if (flH.reachable) {
    chipFree.classList.add('warn');
    chipFree.textContent = '免费池 · 未启用';
  } else if (fl.enabled && flH.serverUp && !flH.authOk) {
    chipFree.classList.add('err');
    chipFree.textContent = '免费池 · 密钥待检';
  } else if (fl.enabled) {
    chipFree.classList.add('err');
    chipFree.textContent = '免费池 · 未启动';
  } else {
    chipFree.textContent = '免费池 · 未开启';
  }

  const bc = document.getElementById('breadcrumbRepo');
  if (state.selectedRepo) {
    bc.textContent = shortRepoName(state.selectedRepo);
    bc.style.color = 'var(--text)';
  } else {
    bc.textContent = '待办收件箱';
    bc.style.color = 'var(--text-muted)';
  }
}

function renderGlobalBlocked(data) {
  const ideas = (data.ideas || []).filter((i) => i.stage === 'blocked' || i.stage === 'failed');
  const blockedCards = data.kanban?.blocked || [];
  const blockedRepos = [...new Set([...ideas.map((i) => i.repo), ...blockedCards.map((c) => c.repo)])];

  const bar = document.getElementById('globalBlockedBar');
  if (blockedRepos.length === 0) {
    bar.classList.remove('visible');
    document.title = state.selectedRepo ? `${shortRepoName(state.selectedRepo)} · 个人研发总控台` : '个人研发与运维总控台';
    return;
  }
  bar.classList.add('visible');
  document.title = `(${blockedRepos.length} 仓库受阻) 个人研发与运维总控台`;
  document.getElementById('globalBlockedText').textContent = `⚠️ 有任务在等待你拍板（${blockedRepos.map(shortRepoName).join('、')}）`;
  document.getElementById('globalBlockedActions').innerHTML = blockedRepos
    .map((r) => `<button class="sm" data-jump-blocked="${esc(r)}">处理 ${esc(shortRepoName(r))}</button>`)
    .join('');
}

function syncJobPolling(job) {
  if (job && job.status === 'running' && !state.pollTimer) {
    state.pollTimer = setInterval(pollJobStatus, 1500);
  } else if ((!job || job.status !== 'running') && state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
    refreshOverview(true);
  }
}

async function pollJobStatus() {
  try {
    const res = await fetchActionsStatus();
    if (!state.overview) return;
    if (Array.isArray(res.ideas)) state.overview.ideas = res.ideas;
    state.overview.activeJob = res.activeJob;
    renderAll();
    syncJobPolling(res.activeJob);
  } catch {
    // Ignore transient poll errors.
  }
}

async function hydrateRepoIfNeeded(repoObj) {
  if (!repoObj || repoObj.detailLoaded !== false || state.hydratingRepos.has(repoObj.repo)) return;
  state.hydratingRepos.add(repoObj.repo);
  try {
    const res = await fetchRepoDetail(repoObj.repo);
    if (res?.repo && state.overview?.repos) {
      const idx = state.overview.repos.findIndex((r) => r.repo === res.repo.repo);
      if (idx >= 0) state.overview.repos[idx] = res.repo;
      renderAll();
    }
  } catch {
    // Non-fatal fallback; keep existing card visible.
  } finally {
    state.hydratingRepos.delete(repoObj.repo);
  }
}

async function handleSyncRepos() {
  if (state.syncingRepos) return;
  state.syncingRepos = true;
  renderSidebarPane();
  try {
    const res = await syncGitHubRepos();
    await refreshOverview(true);
    showToast(`已从 GitHub 自动同步 ${res.totalRepos ?? state.overview?.repos?.length ?? 0} 个仓库`);
  } catch (err) {
    showToast(`同步失败: ${err.message}`);
  } finally {
    state.syncingRepos = false;
    renderSidebarPane();
  }
}

function selectRepo(fullRepo, stackBranch = null) {
  state.selectedRepo = fullRepo || null;
  if (fullRepo && stackBranch) {
    state.modeByRepo[fullRepo] = 'stack';
    state.targetBranchByRepo[fullRepo] = stackBranch;
    state.modePanelOpenByRepo[fullRepo] = true;
  }
  updateUrlHash(state.selectedRepo);
  renderAll();
  if (fullRepo) {
    const obj = (state.overview?.repos || []).find((r) => r.repo === fullRepo);
    if (obj && obj.detailLoaded === false) hydrateRepoIfNeeded(obj);
    if (stackBranch) document.getElementById('ideaInput')?.focus();
  }
}

async function handleReplyIdea(ideaId, opts) {
  try {
    if (!opts.branchMode && !String(opts.reply || '').trim()) {
      showToast('请输入回复内容或点击分叉决策按钮');
      return;
    }
    const data = await replyToIdea(ideaId, opts);
    showToast('已恢复 AI 接力执行');
    if (data.job && state.overview) {
      state.overview.activeJob = data.job;
      syncJobPolling(data.job);
    }
    refreshOverview(false);
  } catch (err) {
    showToast(err.message);
  }
}

async function handlePreviewRoute() {
  const repo = state.selectedRepo;
  if (!repo) return;
  const idea = (state.draftByRepo[repo] || '').trim();
  if (!idea) {
    showToast('先写一句话描述你想做什么，AI 才能帮你分析该放哪个分支');
    document.getElementById('ideaInput')?.focus();
    return;
  }
  state.routePreviewByRepo[repo] = { loading: true };
  renderAll();
  try {
    const res = await previewIdeaRoute({ repo, idea });
    state.routePreviewByRepo[repo] = { loading: false, decision: res.decision };
  } catch (err) {
    state.routePreviewByRepo[repo] = { loading: false, error: err.message };
  }
  renderAll();
}

async function handleSubmitIdea() {
  const repo = state.selectedRepo;
  if (!repo) {
    showToast('请先在左侧选择一个仓库');
    return;
  }
  const ta = document.getElementById('ideaInput');
  const idea = (ta ? ta.value : state.draftByRepo[repo] || '').trim();
  if (!idea) {
    showToast('请先写一句话描述你的想法');
    ta?.focus();
    return;
  }
  const branchMode = state.modeByRepo[repo] || 'auto';
  const targetBranch = branchMode === 'stack' ? state.targetBranchByRepo[repo] || null : null;
  if (branchMode === 'stack' && !targetBranch) {
    showToast('请选择要叠加的已有分叉');
    return;
  }

  state.submitting = true;
  renderAll();
  try {
    const data = await submitIdeaRequest({ repo, idea, branchMode, targetBranch });
    state.draftByRepo[repo] = '';
    delete state.routePreviewByRepo[repo];
    if (ta) ta.value = '';
    showToast(`已派发给 AI 团队在 ${shortRepoName(repo)} 执行`);
    if (data.job && state.overview) {
      state.overview.activeJob = data.job;
      syncJobPolling(data.job);
    }
    refreshOverview(false);
  } catch (err) {
    showToast(err.message);
  } finally {
    state.submitting = false;
    renderAll();
  }
}

function renderSidebarPane() {
  if (!state.overview) return;
  renderSidebar(sidebarEl, {
    data: state.overview,
    selectedRepo: state.selectedRepo,
    filterQuery: state.filterQuery,
    expandedSections: state.expandedSections,
    syncing: state.syncingRepos,
    onSelectInbox: () => selectRepo(null),
    onSelectRepo: (r) => selectRepo(r),
    onFilterChange: (q) => {
      state.filterQuery = q;
      renderSidebarPane();
    },
    onToggleSection: (sec) => {
      state.expandedSections[sec] = !state.expandedSections[sec];
      renderSidebarPane();
    },
    onSyncRepos: handleSyncRepos,
  });
}

function renderAll() {
  const data = state.overview;
  if (!data) return;

  renderTopHeader(data);
  renderGlobalBlocked(data);
  renderSidebarPane();

  const repoObj = state.selectedRepo ? (data.repos || []).find((r) => r.repo === state.selectedRepo) : null;
  if (!repoObj) {
    inboxViewEl.style.display = 'flex';
    repoViewEl.style.display = 'none';
    delete repoViewEl.dataset.mountedRepo;
    renderInboxView(inboxViewEl, {
      data,
      onSelectRepo: selectRepo,
      onInspectBranch: (repo, branch) => detailDrawer.open(repo, branch),
      onReplyIdea: handleReplyIdea,
      onOpenCmd: openCmdPalette,
    });
  } else {
    inboxViewEl.style.display = 'none';
    repoViewEl.style.display = 'flex';
    renderRepoView(repoViewEl, {
      data,
      repoObj,
      draftText: state.draftByRepo[repoObj.repo] || '',
      branchMode: state.modeByRepo[repoObj.repo] || 'auto',
      targetBranch: state.targetBranchByRepo[repoObj.repo] || null,
      modePanelOpen: Boolean(state.modePanelOpenByRepo[repoObj.repo]),
      routePreview: state.routePreviewByRepo[repoObj.repo] || null,
      submitting: state.submitting,
      activeJob: data.activeJob,
      consoleOpen: state.consoleOpen,
      onDraftChange: (text) => {
        state.draftByRepo[repoObj.repo] = text;
      },
      onModeChange: (mode, branch) => {
        state.modeByRepo[repoObj.repo] = mode;
        state.targetBranchByRepo[repoObj.repo] = branch || null;
        if (mode === 'stack' || mode === 'new') {
          state.modePanelOpenByRepo[repoObj.repo] = true;
        }
        renderAll();
      },
      onToggleModePanel: () => {
        state.modePanelOpenByRepo[repoObj.repo] = !state.modePanelOpenByRepo[repoObj.repo];
        renderAll();
      },
      onPreviewRoute: handlePreviewRoute,
      onSubmitIdea: handleSubmitIdea,
      onInspectBranch: (repo, branch) => detailDrawer.open(repo, branch),
      onReplyIdea: handleReplyIdea,
      onToggleConsole: () => {
        state.consoleOpen = !state.consoleOpen;
        renderAll();
      },
    });
  }

  settingsDrawer.render(data);
}

async function refreshOverview(forceRefresh = false) {
  try {
    const data = await fetchOverview(forceRefresh);
    if (!state.selectedRepo && window.location.hash) {
      state.selectedRepo = resolveRepoFromHash(data.repos || []);
    }
    state.overview = data;
    renderAll();
    syncJobPolling(data.activeJob);
  } catch (err) {
    showToast(`加载失败: ${err.message}`);
  }
}

/* Ctrl+K Command Palette */
function renderCmdList() {
  const q = cmdInput.value.trim().toLowerCase();
  const repos = state.overview?.repos || [];
  const items = [];
  if (!q || 'inbox 总览 待办 收件箱'.includes(q)) {
    items.push({ kind: 'inbox', label: '📬 总览 / 待办收件箱', hint: '回到首页' });
  }
  for (const r of repos) {
    const sName = r.shortName || shortRepoName(r.repo);
    if (q && !sName.toLowerCase().includes(q)) continue;
    const tag = canDevelopRepo(r)
      ? r.hasLocalClone || r.local?.exists
        ? '可开发 · 💻 本地'
        : '可开发 · ☁️ 云端'
      : '只读 / 协作';
    items.push({
      kind: 'repo',
      repo: r.repo,
      label: sName,
      hint: tag,
    });
  }
  cmdList.innerHTML = items.length
    ? items
        .map(
          (it) => `<button class="cmd-item" data-cmd-kind="${it.kind}" ${it.repo ? `data-cmd-repo="${esc(it.repo)}"` : ''}>
            <span>${esc(it.label)}</span>
            <span class="muted-xs">${esc(it.hint)}</span>
          </button>`,
        )
        .join('')
    : '<div class="empty-pane">没有匹配的仓库</div>';
}

function openCmdPalette() {
  cmdInput.value = '';
  renderCmdList();
  cmdBackdrop.classList.add('open');
  cmdBackdrop.setAttribute('aria-hidden', 'false');
  cmdInput.focus();
}

function closeCmdPalette() {
  cmdBackdrop.classList.remove('open');
  cmdBackdrop.setAttribute('aria-hidden', 'true');
}

function bootstrapApp() {
  detailDrawer = createDetailDrawer({
    onStackOnBranch: (repo, branch) => selectRepo(repo, branch),
  });
  settingsDrawer = createSettingsDrawer({
    onSettingsSaved: (res) => {
      if (state.overview) {
        state.overview.modelRouting = res.modelRouting;
        state.overview.freeLlmApiHealth = res.freeLlmApiHealth;
        renderAll();
      }
      refreshOverview(true);
    },
    onJobStarted: (job, msg) => {
      showToast(msg);
      if (state.overview && job) {
        state.overview.activeJob = job;
        renderAll();
        syncJobPolling(job);
      }
    },
  });

  document.getElementById('brandReset').addEventListener('click', (e) => {
    e.preventDefault();
    selectRepo(null);
  });
  document.getElementById('globalBlockedActions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump-blocked]');
    if (btn) selectRepo(btn.dataset.jumpBlocked);
  });

  document.getElementById('btnRefresh').addEventListener('click', () => {
    showToast('正在刷新各仓库最新分叉与 PR 状态…');
    refreshOverview(true);
  });
  document.getElementById('chipSub').addEventListener('click', () => settingsDrawer.open('models'));
  document.getElementById('chipFree').addEventListener('click', () => settingsDrawer.open('models'));
  document.getElementById('btnOpenSettings').addEventListener('click', () => settingsDrawer.open('models'));
  document.getElementById('btnOpenCmd').addEventListener('click', openCmdPalette);

  const savedTheme = localStorage.getItem('dashboard_theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
  document.getElementById('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    const isLight = cur ? cur === 'light' : prefersLight;
    const next = isLight ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('dashboard_theme', next);
  });

  cmdInput.addEventListener('input', renderCmdList);
  cmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = cmdList.querySelector('.cmd-item');
      if (first) first.click();
    }
  });
  cmdBackdrop.addEventListener('click', (e) => {
    if (e.target === cmdBackdrop) closeCmdPalette();
  });
  cmdList.addEventListener('click', (e) => {
    const btn = e.target.closest('.cmd-item');
    if (!btn) return;
    closeCmdPalette();
    if (btn.dataset.cmdKind === 'inbox') selectRepo(null);
    else if (btn.dataset.cmdRepo) selectRepo(btn.dataset.cmdRepo);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdBackdrop.classList.contains('open')) closeCmdPalette();
      else openCmdPalette();
    } else if (e.key === 'Escape') {
      if (cmdBackdrop.classList.contains('open')) closeCmdPalette();
      else if (detailDrawer.isOpen()) detailDrawer.close();
      else if (settingsDrawer.isOpen()) settingsDrawer.close();
    }
  });

  window.addEventListener('hashchange', () => {
    if (!state.overview) return;
    state.selectedRepo = resolveRepoFromHash(state.overview.repos || []);
    renderAll();
  });

  refreshOverview(false);
}

bootstrapApp();
