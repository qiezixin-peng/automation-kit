import { canDevelopRepo, ciDotClass, esc, relTime, shortRepoName } from './utils.js';

function renderBlockedIdeaCard(item) {
  const sName = shortRepoName(item.repo);
  const candidates = Array.isArray(item.routeCandidates) ? item.routeCandidates : [];
  const isRouteBlock = candidates.length > 0 || String(item.activeRole || '').includes('AI 0');

  const routeButtonsHtml = isRouteBlock
    ? `<div class="row-gap">
        <button class="primary sm" data-route-reply-id="${esc(item.id)}" data-branch-mode="new">🌱 新开独立分叉</button>
        ${candidates
          .map(
            (c) => `<button class="sm" data-route-reply-id="${esc(item.id)}" data-branch-mode="stack" data-target-branch="${esc(c.branch)}">🌿 叠加到 ${esc(c.branch)}${c.prNumber ? ` (#${esc(c.prNumber)})` : ''}</button>`,
          )
          .join('')}
      </div>`
    : '';

  const qs = (item.questionsForUser || []).length
    ? `<div style="font-size:13px;"><strong>需要确认：</strong>${esc(item.questionsForUser.join('；'))}</div>`
    : '';

  return `<div class="list-card is-blocked">
    <div class="row-between">
      <div class="row-gap">
        <span class="pill info">${esc(sName)}</span>
        <strong style="color:var(--red);">⚠️ 等你拍板 · ${esc(item.spec?.title || item.rawIdea)}</strong>
      </div>
      <div class="row-gap">
        ${item.issueUrl ? `<a class="btn sm" href="${esc(item.issueUrl)}" target="_blank" rel="noreferrer">Issue #${esc(item.issueNumber)} ↗</a>` : ''}
        <button class="ghost sm" data-go-repo="${esc(item.repo)}">进入仓库</button>
      </div>
    </div>
    <div class="muted-xs" style="color:var(--text);">卡点（${esc(item.activeRole || 'AI 接力')}）：${esc(item.blockedReason || '请确认方案')}</div>
    ${qs}
    ${routeButtonsHtml}
    <div class="reply-row">
      <input type="text" id="inbox-reply-${esc(item.id)}" placeholder="${isRouteBlock ? '也可直接补充说明（如：按新分叉走，顺便加上单元测试）…' : '回复你的决定，让 AI 继续接力…'}" />
      <button class="primary sm" data-text-reply-id="${esc(item.id)}" data-input-id="inbox-reply-${esc(item.id)}">回复并继续</button>
    </div>
  </div>`;
}

/**
 * Render the Linear-inspired default Inbox landing view (`#inbox`):
 * enforces choosing a repository before writing an idea, displays top quick-pick repos cleanly,
 * and aggregates attention items & open PRs across all auto-discovered repositories.
 */
export function renderInboxView(container, { data, onSelectRepo, onInspectBranch, onReplyIdea, onOpenCmd }) {
  if (!container || !data) return;

  const repos = data.repos || [];
  const devRepos = repos.filter(canDevelopRepo);
  const ideas = data.ideas || [];

  const blockedIdeas = ideas.filter((i) => i.stage === 'blocked' || i.stage === 'failed');
  const blockedIssueKeys = new Set(blockedIdeas.map((i) => `${i.repo}#${i.issueNumber}`).filter(Boolean));
  const blockedGithubIssues = (data.kanban?.blocked || []).filter(
    (c) => !blockedIssueKeys.has(`${c.repo}#${c.number}`),
  );

  const runningIdeas = ideas.filter((i) =>
    ['queued', 'routing', 'refining', 'spec_review', 'developing', 'code_review'].includes(i.stage),
  );

  const allOpenPrs = [];
  for (const r of repos) {
    const wsMap = new Map((r.workstreams || []).map((w) => [w.branch, w]));
    for (const pr of r.openPrs || []) {
      const ws = wsMap.get(pr.headBranch) || null;
      allOpenPrs.push({
        repo: r.repo,
        shortName: r.shortName || shortRepoName(r.repo),
        canDev: canDevelopRepo(r),
        pr,
        ws,
      });
    }
  }
  allOpenPrs.sort((a, b) => (Date.parse(b.pr.updatedAt || '') || 0) - (Date.parse(a.pr.updatedAt || '') || 0));

  const topQuickRepos = devRepos.slice(0, 8);
  let quickPickHtml = topQuickRepos.length
    ? topQuickRepos
        .map((r) => {
          const sName = r.shortName || shortRepoName(r.repo);
          const wsCount = Array.isArray(r.workstreams) ? r.workstreams.length : (r.openPrs || []).length;
          const locBadge = r.hasLocalClone || r.local?.exists ? '💻 本地' : '☁️ 云端';
          return `<button class="pick-card" data-go-repo="${esc(r.repo)}">
            <div class="pick-card-title"><span class="${ciDotClass(r.ci)}"></span><span>${esc(sName)}</span></div>
            <div class="pick-card-meta">
              <span>${locBadge}</span>
              <code>${esc(r.defaultBranch || 'main')}</code>
              ${wsCount > 0 ? `<span class="pill fork">${wsCount} 分叉</span>` : ''}
            </div>
          </button>`;
        })
        .join('')
    : '<div class="empty-pane">暂无已开启自动开发的仓库，可在右上角「设置」中查看仓库配置。</div>';

  if (devRepos.length > 8) {
    quickPickHtml += `<button class="pick-card" data-open-cmd="1">
      <div class="pick-card-title"><span>🔍 查看全部 ${devRepos.length} 个可开发仓库</span></div>
      <div class="pick-card-meta"><span>按 <kbd>Ctrl K</kbd> 或点此瞬时搜索</span></div>
    </button>`;
  }

  const blockedSection =
    blockedIdeas.length > 0 || blockedGithubIssues.length > 0
      ? `<section class="card-list">
          <div class="section-header">
            <h2 class="section-title">🔴 等你拍板 (${blockedIdeas.length + blockedGithubIssues.length})</h2>
            <span class="section-sub">只有在分支归属模糊或方案需要人工决策时才会打断你</span>
          </div>
          ${blockedIdeas.map(renderBlockedIdeaCard).join('')}
          ${blockedGithubIssues
            .map(
              (c) => `<div class="list-card is-blocked">
                <div class="row-between">
                  <div class="row-gap">
                    <span class="pill info">${esc(shortRepoName(c.repo))}</span>
                    <strong style="color:var(--red);">Issue #${esc(c.number)} · ${esc(c.title)}</strong>
                  </div>
                  <a class="btn sm" href="${esc(c.url)}" target="_blank" rel="noreferrer">去 GitHub 处理 ↗</a>
                </div>
              </div>`,
            )
            .join('')}
        </section>`
      : '';

  const runningSection =
    runningIdeas.length > 0
      ? `<section class="card-list">
          <div class="section-header">
            <h2 class="section-title">🔵 AI 正在处理 (${runningIdeas.length})</h2>
          </div>
          ${runningIdeas
            .map(
              (item) => `<div class="list-card">
                <div class="row-between">
                  <div class="row-gap">
                    <span class="pill info">${esc(shortRepoName(item.repo))}</span>
                    <span class="pill">${esc(item.activeRole || '处理中')}</span>
                    ${item.branch ? `<span class="pill fork">🌿 ${esc(item.branch)}</span>` : ''}
                  </div>
                  <button class="ghost sm" data-go-repo="${esc(item.repo)}">查看仓库</button>
                </div>
                <div style="font-weight:600;">${esc(item.spec?.title || item.rawIdea)}</div>
              </div>`,
            )
            .join('')}
        </section>`
      : '';

  const prInboxSection = `<section class="card-list">
    <div class="section-header">
      <h2 class="section-title">🟢 待你审核合并的分叉 (${allOpenPrs.length})</h2>
      <span class="section-sub">全部隔离在独立分叉，未点 GitHub Merge 前绝不进入主线</span>
    </div>
    ${
      allOpenPrs.length === 0
        ? '<div class="empty-pane">当前所有分叉 PR 都已审核处理完毕。</div>'
        : allOpenPrs
            .map(({ repo, shortName, canDev, pr, ws }) => {
              const statBadge =
                ws && (ws.totalAdded > 0 || ws.totalDeleted > 0)
                  ? `<span class="stat-diff"><span class="stat-add">+${ws.totalAdded}</span><span class="stat-del">-${ws.totalDeleted}</span></span>`
                  : '';
              const summary = ws?.summary || pr.summary || pr.title;
              return `<div class="list-card">
                <div class="row-between">
                  <div class="row-gap">
                    <span class="pill info">${esc(shortName)}</span>
                    <strong>#${esc(pr.number)} ${esc(pr.title)}${pr.isDraft ? ' (Draft)' : ''}</strong>
                  </div>
                  <span class="muted-xs">${relTime(pr.updatedAt)}</span>
                </div>
                <div class="muted-xs" style="color:var(--text);">${esc(summary)}</div>
                <div class="row-between">
                  <div class="row-gap">
                    <span class="pill fork">🌿 ${esc(pr.headBranch)} → ${esc(pr.baseBranch || 'main')}</span>
                    ${statBadge}
                  </div>
                  <div class="row-gap">
                    <button class="sm" data-inspect-repo="${esc(repo)}" data-inspect-branch="${esc(pr.headBranch)}">查看改动</button>
                    ${canDev ? `<button class="sm" data-stack-repo="${esc(repo)}" data-stack-branch="${esc(pr.headBranch)}">接着此分叉提想法</button>` : ''}
                    <a class="btn primary sm" href="${esc(pr.url)}" target="_blank" rel="noreferrer">去 GitHub 审合并 ↗</a>
                  </div>
                </div>
              </div>`;
            })
            .join('')
    }
  </section>`;

  container.innerHTML = `
    <section class="card-list">
      <div class="section-header">
        <div>
          <h2 class="section-title">← 请先点击选择一个仓库，再描述你的想法</h2>
          <div class="section-sub">已自动同步账号下全部 ${repos.length} 个 GitHub 仓库（其中 ${devRepos.length} 个可直接在独立分叉开发；纯云端仓库会在你首次提交想法时自动克隆）。</div>
        </div>
      </div>
      <div class="pick-grid">${quickPickHtml}</div>
    </section>
    ${blockedSection}
    ${runningSection}
    ${prInboxSection}
  `;

  if (!container.dataset.wired) {
    container.dataset.wired = '1';
    container.addEventListener('click', (e) => {
      if (e.target.closest('[data-open-cmd]')) {
        onOpenCmd?.();
        return;
      }
      const goBtn = e.target.closest('[data-go-repo]');
      if (goBtn) {
        onSelectRepo(goBtn.dataset.goRepo);
        return;
      }
      const inspectBtn = e.target.closest('[data-inspect-repo]');
      if (inspectBtn) {
        onInspectBranch(inspectBtn.dataset.inspectRepo, inspectBtn.dataset.inspectBranch);
        return;
      }
      const stackBtn = e.target.closest('[data-stack-repo]');
      if (stackBtn) {
        onSelectRepo(stackBtn.dataset.stackRepo, stackBtn.dataset.stackBranch);
        return;
      }
      const routeBtn = e.target.closest('[data-route-reply-id]');
      if (routeBtn) {
        onReplyIdea(routeBtn.dataset.routeReplyId, {
          branchMode: routeBtn.dataset.branchMode,
          targetBranch: routeBtn.dataset.targetBranch || null,
        });
        return;
      }
      const textBtn = e.target.closest('[data-text-reply-id]');
      if (textBtn) {
        const inp = document.getElementById(textBtn.dataset.inputId);
        onReplyIdea(textBtn.dataset.textReplyId, { reply: inp?.value || '' });
      }
    });
  }
}
