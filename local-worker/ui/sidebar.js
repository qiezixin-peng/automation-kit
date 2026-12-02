import { ciDotClass, esc, shortRepoName } from './utils.js';

/**
 * Render one unified, scrollable sidebar containing Inbox navigation, compact sync header,
 * search box, quick filter pills (`全部` / `有分叉` / `协作`), and short-name repo rows.
 */
export function renderSidebar(
  container,
  {
    data,
    selectedRepo,
    filterQuery,
    repoFilterTab = 'all',
    syncing = false,
    onSelectInbox,
    onSelectRepo,
    onFilterChange,
    onFilterTabChange,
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
        <span class="muted-xs" id="sideSyncSummary">已自动接入全部仓库</span>
        <button class="ghost sm" id="btnSyncRepos" title="从 GitHub 重新同步全部仓库">同步</button>
      </div>
      <input type="text" id="repoSearchInput" placeholder="搜索短仓库名… (Ctrl+K)" autocomplete="off" />
      <div class="filter-chips" id="sideFilterChips">
        <button class="filter-chip active" data-filter-tab="all" id="tabFilterAll">全部 (0)</button>
        <button class="filter-chip" data-filter-tab="active" id="tabFilterActive">有分叉 (0)</button>
        <button class="filter-chip" data-filter-tab="collab" id="tabFilterCollab">协作 (0)</button>
      </div>
      <div class="side-section">
        <div class="side-title"><span>全部仓库</span><span id="visibleRepoCount">0</span></div>
        <div class="repo-list" id="unifiedRepoList"></div>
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
      const chipBtn = e.target.closest('button[data-filter-tab]');
      if (chipBtn) {
        onFilterTabChange?.(chipBtn.dataset.filterTab);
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
    ? `已自动接入 · ${repos.length} 仓`
    : `已加载 ${repos.length} 仓`;
  const syncBtn = container.querySelector('#btnSyncRepos');
  syncBtn.disabled = Boolean(syncing);
  syncBtn.textContent = syncing ? '同步中…' : '同步';

  const searchInput = container.querySelector('#repoSearchInput');
  if (document.activeElement !== searchInput && searchInput.value !== filterQuery) {
    searchInput.value = filterQuery;
  }

  // Count duplicate short names so a subtle `协` tag differentiates collaborator forks without owner prefixes
  const shortCounts = new Map();
  let activeCount = 0;
  let collabCount = 0;
  for (const r of repos) {
    const sKey = (r.shortName || shortRepoName(r.repo)).toLowerCase();
    shortCounts.set(sKey, (shortCounts.get(sKey) || 0) + 1);
    const hasForks =
      (Array.isArray(r.workstreams) && r.workstreams.length > 0) ||
      (r.reviewPrsCount || 0) > 0 ||
      blockedReposSet.has(r.repo);
    if (hasForks) activeCount += 1;
    if (r.isCollaborator) collabCount += 1;
  }

  const tabAll = container.querySelector('#tabFilterAll');
  const tabAct = container.querySelector('#tabFilterActive');
  const tabCol = container.querySelector('#tabFilterCollab');
  tabAll.textContent = `全部 (${repos.length})`;
  tabAct.textContent = `有分叉 (${activeCount})`;
  tabCol.textContent = `协作 (${collabCount})`;
  tabAll.classList.toggle('active', repoFilterTab === 'all');
  tabAct.classList.toggle('active', repoFilterTab === 'active');
  tabCol.classList.toggle('active', repoFilterTab === 'collab');

  const q = String(filterQuery || '').trim().toLowerCase();
  const filtered = [];
  for (const r of repos) {
    const sName = r.shortName || shortRepoName(r.repo);
    if (q && !sName.toLowerCase().includes(q)) continue;
    const hasForks =
      (Array.isArray(r.workstreams) && r.workstreams.length > 0) ||
      (r.reviewPrsCount || 0) > 0 ||
      blockedReposSet.has(r.repo);
    if (repoFilterTab === 'active' && !hasForks) continue;
    if (repoFilterTab === 'collab' && !r.isCollaborator) continue;
    filtered.push(r);
  }

  container.querySelector('#visibleRepoCount').textContent = String(filtered.length);

  container.querySelector('#unifiedRepoList').innerHTML = filtered.length
    ? filtered
        .map((r) => {
          const sName = r.shortName || shortRepoName(r.repo);
          const isActive = selectedRepo === r.repo;
          const isBlocked = blockedReposSet.has(r.repo);
          const dotCls = isBlocked ? 'dot fail' : ciDotClass(r.ci);
          const wsCount = Array.isArray(r.workstreams) ? r.workstreams.length : (r.openPrs || []).length;
          const dupCollabBadge =
            r.isCollaborator && (shortCounts.get(sName.toLowerCase()) || 0) > 1
              ? '<span class="mini-count" title="协作仓库">协</span>'
              : '';
          const prBadge =
            wsCount > 0
              ? `<span class="mini-count ${isBlocked ? 'alert' : ''}" title="${wsCount} 个未合并分叉/PR">${wsCount}</span>`
              : '';
          return `<button class="repo-item ${isActive ? 'active' : ''}" data-repo="${esc(r.repo)}">
            <span class="repo-item-left"><span class="${dotCls}"></span><span>${esc(sName)}</span></span>
            <span class="repo-item-badges">${dupCollabBadge}${prBadge}</span>
          </button>`;
        })
        .join('')
    : '<div class="muted-xs" style="padding:4px 8px;">无匹配仓库</div>';
}
