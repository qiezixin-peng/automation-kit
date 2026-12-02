import { canDevelopRepo, ciDotClass, esc, shortRepoName } from './utils.js';

const DEFAULT_COLLAPSE_LIMIT = 6;

/**
 * Render the calm Linear-inspired left rail with Inbox nav, auto-sync status,
 * search filter, and 3 collapsed-friendly repository groups showing short names only.
 */
export function renderSidebar(
  container,
  {
    data,
    selectedRepo,
    filterQuery,
    expandedSections = {},
    syncing = false,
    onSelectInbox,
    onSelectRepo,
    onFilterChange,
    onToggleSection,
    onSyncRepos,
  },
) {
  if (!container || !data) return;

  const repos = data.repos || [];
  const meta = data.discoveryMeta || {};
  const blockedIdeas = (data.ideas || []).filter((i) => i.stage === 'blocked' || i.stage === 'failed');
  const blockedCards = data.kanban?.blocked || [];
  const blockedReposSet = new Set([...blockedIdeas.map((i) => i.repo), ...blockedCards.map((c) => c.repo)]);
  const totalAttention =
    blockedIdeas.length +
    blockedCards.length +
    repos.reduce((acc, r) => acc + (r.reviewPrsCount ?? (r.openPrs || []).length), 0);

  if (!container.dataset.mounted) {
    container.dataset.mounted = '1';
    container.innerHTML = `
      <button class="nav-inbox-btn" id="navInboxBtn">
        <span>📬 总览 / 待办</span>
        <span class="mini-count" id="navAttentionBadge">0</span>
      </button>
      <div class="side-sync-row">
        <span class="muted-xs" id="sideSyncSummary">已接入仓库</span>
        <button class="ghost sm" id="btnSyncRepos" title="从 GitHub 重新同步全部仓库">同步</button>
      </div>
      <input type="text" id="repoSearchInput" placeholder="过滤短仓库名… (Ctrl+K)" autocomplete="off" />
      <div class="side-section">
        <div class="side-title"><span>活跃 / 本地开发</span><span id="activeRepoCount">0</span></div>
        <div class="repo-list" id="activeRepoList"></div>
      </div>
      <div class="side-section bordered" id="cloudRepoSection">
        <div class="side-title"><span>云端仓库（自动接入）</span><span id="cloudRepoCount">0</span></div>
        <div class="repo-list" id="cloudRepoList"></div>
      </div>
      <div class="side-section bordered" id="roRepoSection">
        <div class="side-title"><span>只读 / 协作仓库</span><span id="roRepoCount">0</span></div>
        <div class="repo-list" id="roRepoList"></div>
      </div>
    `;

    container.querySelector('#navInboxBtn').addEventListener('click', () => onSelectInbox());
    container.querySelector('#btnSyncRepos').addEventListener('click', () => onSyncRepos?.());
    container.querySelector('#repoSearchInput').addEventListener('input', (e) => {
      onFilterChange(e.target.value || '');
    });
    container.addEventListener('click', (e) => {
      const repoBtn = e.target.closest('button[data-repo]');
      if (repoBtn) {
        onSelectRepo(repoBtn.dataset.repo);
        return;
      }
      const toggleBtn = e.target.closest('button[data-toggle-section]');
      if (toggleBtn) {
        onToggleSection?.(toggleBtn.dataset.toggleSection);
      }
    });
  }

  const inboxBtn = container.querySelector('#navInboxBtn');
  inboxBtn.classList.toggle('active', !selectedRepo);
  const badge = container.querySelector('#navAttentionBadge');
  badge.textContent = String(totalAttention);
  badge.classList.toggle('alert', blockedReposSet.size > 0);

  const syncSummary = container.querySelector('#sideSyncSummary');
  syncSummary.textContent = meta.githubSynced
    ? `GitHub 自动接入 · ${repos.length} 仓`
    : `已加载 ${repos.length} 仓`;
  const syncBtn = container.querySelector('#btnSyncRepos');
  syncBtn.disabled = Boolean(syncing);
  syncBtn.textContent = syncing ? '同步中…' : '同步';

  const searchInput = container.querySelector('#repoSearchInput');
  if (document.activeElement !== searchInput && searchInput.value !== filterQuery) {
    searchInput.value = filterQuery;
  }

  const q = String(filterQuery || '').trim().toLowerCase();
  const activeRepos = [];
  const cloudRepos = [];
  const roRepos = [];

  for (const r of repos) {
    const sName = r.shortName || shortRepoName(r.repo);
    if (q && !sName.toLowerCase().includes(q)) continue;
    if (canDevelopRepo(r)) {
      const hasActivity =
        r.hasLocalClone ||
        r.local?.exists ||
        (Array.isArray(r.workstreams) && r.workstreams.length > 0) ||
        (r.reviewPrsCount || 0) > 0 ||
        (r.openIssuesHint || 0) > 0;
      if (hasActivity) activeRepos.push(r);
      else cloudRepos.push(r);
    } else {
      roRepos.push(r);
    }
  }

  container.querySelector('#activeRepoCount').textContent = String(activeRepos.length);
  container.querySelector('#cloudRepoCount').textContent = String(cloudRepos.length);
  container.querySelector('#roRepoCount').textContent = String(roRepos.length);

  const renderRepoRow = (r, showCloudHint = false) => {
    const sName = r.shortName || shortRepoName(r.repo);
    const isActive = selectedRepo === r.repo;
    const isBlocked = blockedReposSet.has(r.repo);
    const dotCls = isBlocked ? 'dot fail' : ciDotClass(r.ci);
    const wsCount = Array.isArray(r.workstreams) ? r.workstreams.length : (r.openPrs || []).length;
    const countOrTag =
      wsCount > 0
        ? `<span class="mini-count ${isBlocked ? 'alert' : ''}" title="${wsCount} 个未合并分叉/PR">${wsCount}</span>`
        : showCloudHint
          ? '<span class="muted-xs" title="提交想法时自动克隆">☁</span>'
          : '';
    return `<button class="repo-item ${isActive ? 'active' : ''}" data-repo="${esc(r.repo)}">
      <span class="repo-item-left"><span class="${dotCls}"></span><span>${esc(sName)}</span></span>
      <span class="repo-item-badges">${countOrTag}</span>
    </button>`;
  };

  container.querySelector('#activeRepoList').innerHTML = activeRepos.length
    ? activeRepos.map((r) => renderRepoRow(r, false)).join('')
    : '<div class="muted-xs" style="padding:4px 8px;">无匹配仓库</div>';

  const renderCollapsibleList = (listEl, items, sectionKey, showCloudHint) => {
    if (items.length === 0) {
      listEl.innerHTML = '<div class="muted-xs" style="padding:4px 8px;">无匹配仓库</div>';
      return;
    }
    const isExpanded = Boolean(q || expandedSections[sectionKey] || items.some((r) => r.repo === selectedRepo));
    const visible = isExpanded ? items : items.slice(0, DEFAULT_COLLAPSE_LIMIT);
    let html = visible.map((r) => renderRepoRow(r, showCloudHint)).join('');
    if (!q && items.length > DEFAULT_COLLAPSE_LIMIT) {
      html += `<button class="side-more-btn" data-toggle-section="${sectionKey}">${isExpanded ? '收起' : `展开全部 (${items.length})`}</button>`;
    }
    listEl.innerHTML = html;
  };

  const cloudSec = container.querySelector('#cloudRepoSection');
  cloudSec.style.display = cloudRepos.length === 0 && !q ? 'none' : 'flex';
  renderCollapsibleList(container.querySelector('#cloudRepoList'), cloudRepos, 'cloud', true);

  const roSec = container.querySelector('#roRepoSection');
  roSec.style.display = roRepos.length === 0 && !q ? 'none' : 'flex';
  renderCollapsibleList(container.querySelector('#roRepoList'), roRepos, 'ro', false);
}
