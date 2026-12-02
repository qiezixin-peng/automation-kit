import { canDevelopRepo, ciDotClass, esc, shortRepoName } from './utils.js';

/**
 * Render the calm Linear-inspired left rail with Inbox nav, search input, and short-name repo lists.
 */
export function renderSidebar(container, { data, selectedRepo, filterQuery, onSelectInbox, onSelectRepo, onFilterChange }) {
  if (!container || !data) return;

  const repos = data.repos || [];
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
      <input type="text" id="repoSearchInput" placeholder="过滤短仓库名… (Ctrl+K)" autocomplete="off" />
      <div class="side-section">
        <div class="side-title"><span>可开发仓库</span><span id="devRepoCount">0</span></div>
        <div class="repo-list" id="devRepoList"></div>
      </div>
      <div class="side-section bordered">
        <div class="side-title"><span>只读 / 协作</span><span id="roRepoCount">0</span></div>
        <div class="repo-list" id="roRepoList"></div>
      </div>
    `;

    container.querySelector('#navInboxBtn').addEventListener('click', () => onSelectInbox());
    container.querySelector('#repoSearchInput').addEventListener('input', (e) => {
      onFilterChange(e.target.value || '');
    });
    container.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-repo]');
      if (btn) {
        onSelectRepo(btn.dataset.repo);
      }
    });
  }

  const inboxBtn = container.querySelector('#navInboxBtn');
  inboxBtn.classList.toggle('active', !selectedRepo);
  const badge = container.querySelector('#navAttentionBadge');
  badge.textContent = String(totalAttention);
  badge.classList.toggle('alert', blockedReposSet.size > 0);

  const searchInput = container.querySelector('#repoSearchInput');
  if (document.activeElement !== searchInput && searchInput.value !== filterQuery) {
    searchInput.value = filterQuery;
  }

  const q = String(filterQuery || '').trim().toLowerCase();
  const devRepos = [];
  const roRepos = [];
  for (const r of repos) {
    const sName = r.shortName || shortRepoName(r.repo);
    if (q && !sName.toLowerCase().includes(q)) continue;
    if (canDevelopRepo(r)) devRepos.push(r);
    else roRepos.push(r);
  }

  container.querySelector('#devRepoCount').textContent = String(devRepos.length);
  container.querySelector('#roRepoCount').textContent = String(roRepos.length);

  const renderRepoRow = (r) => {
    const sName = r.shortName || shortRepoName(r.repo);
    const isActive = selectedRepo === r.repo;
    const isBlocked = blockedReposSet.has(r.repo);
    const dotCls = isBlocked ? 'dot fail' : ciDotClass(r.ci);
    const wsCount = Array.isArray(r.workstreams) ? r.workstreams.length : (r.openPrs || []).length;
    return `<button class="repo-item ${isActive ? 'active' : ''}" data-repo="${esc(r.repo)}">
      <span class="repo-item-left"><span class="${dotCls}"></span><span>${esc(sName)}</span></span>
      <span class="repo-item-badges">
        ${wsCount > 0 ? `<span class="mini-count ${isBlocked ? 'alert' : ''}" title="${wsCount} 个未合并分叉/PR">${wsCount}</span>` : ''}
      </span>
    </button>`;
  };

  container.querySelector('#devRepoList').innerHTML = devRepos.length
    ? devRepos.map(renderRepoRow).join('')
    : '<div class="muted-xs" style="padding:4px 8px;">无匹配仓库</div>';

  container.querySelector('#roRepoList').innerHTML = roRepos.length
    ? roRepos.map(renderRepoRow).join('')
    : '<div class="muted-xs" style="padding:4px 8px;">无匹配仓库</div>';
}
