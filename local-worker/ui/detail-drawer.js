import { fetchBranchDetail } from './api.js';
import { esc, relTime, renderDiffHtml } from './utils.js';

/**
 * Controller for the slide-over Branch Detail & Unified Diff Drawer.
 */
export function createDetailDrawer({ onStackOnBranch }) {
  const backdrop = document.getElementById('branchDetailDrawer');
  const titleEl = document.getElementById('detailBranchTitle');
  const metaEl = document.getElementById('detailRepoMeta');
  const bodyEl = document.getElementById('detailDrawerBody');
  const footEl = document.getElementById('detailDrawerFoot');
  const closeBtn = document.getElementById('btnCloseDetailDrawer');

  function close() {
    backdrop.classList.remove('open');
    backdrop.setAttribute('aria-hidden', 'true');
  }

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  async function open(repo, branch) {
    titleEl.textContent = `🌿 ${branch}`;
    metaEl.textContent = `${repo.split('/').pop()} · 正在读取改动详情…`;
    bodyEl.innerHTML = '<div class="empty-pane">正在读取该分叉的提交记录、改动文件与代码 diff…</div>';
    footEl.innerHTML = '';
    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');

    try {
      const { detail } = await fetchBranchDetail(repo, branch);
      metaEl.textContent = `${detail.shortName} · 基线 ${detail.baseBranch}（领先 ${detail.aheadCount} 次提交）`;

      const overlapHtml =
        (detail.overlappingWith || []).length > 0
          ? `<div class="overlap-banner">⚠️ ${detail.overlappingWith
              .map(
                (o) =>
                  `与 <code>${esc(o.branch)}</code>${o.prNumber ? ` (#${esc(o.prNumber)})` : ''} 都改了 ${o.files
                    .slice(0, 3)
                    .map((f) => `<code>${esc(f)}</code>`)
                    .join('、')}`,
              )
              .join('；')}</div>`
          : '';

      const commitsHtml =
        (detail.commits || []).length > 0
          ? `<div class="timeline-box">
              ${detail.commits
                .map(
                  (c) =>
                    `<div><code>${esc(c.sha)}</code> ${esc(c.subject)} <span class="muted-xs">· ${relTime(c.date)}</span></div>`,
                )
                .join('')}
            </div>`
          : '<div class="muted-xs">暂无本地提交记录</div>';

      const filesHtml =
        (detail.files || []).length > 0
          ? `<div class="timeline-box">
              ${detail.files
                .map(
                  (f) =>
                    `<div class="row-between"><code>${esc(f.path)}</code><span class="stat-diff"><span class="stat-add">+${f.added}</span><span class="stat-del">-${f.deleted}</span></span></div>`,
                )
                .join('')}
            </div>`
          : '<div class="muted-xs">未检测到文件级统计</div>';

      const stackedHtml =
        (detail.stackedIdeas || []).length > 0
          ? `<div>
              <div class="field-caption">在这条分叉上记录的想法 (${detail.stackedIdeas.length})</div>
              <div class="timeline-box">
                ${detail.stackedIdeas.map((s) => `<div>• <strong>${esc(s.title)}</strong> <span class="pill">${esc(s.stage)}</span></div>`).join('')}
              </div>
            </div>`
          : '';

      bodyEl.innerHTML = `
        <div class="list-card">
          <div class="row-between">
            <strong>这个分叉在做什么</strong>
            <span class="stat-diff"><span class="stat-add">+${detail.totalAdded}</span><span class="stat-del">-${detail.totalDeleted}</span></span>
          </div>
          <div>${esc(detail.summary)}</div>
          ${detail.pr ? `<div class="muted-xs">关联 PR #${esc(detail.pr.number)}：${esc(detail.pr.title)}${detail.pr.isDraft ? ' (Draft)' : ''}</div>` : '<div class="muted-xs">该分叉尚未开 PR（仅分支提交）</div>'}
        </div>
        ${overlapHtml}
        ${stackedHtml}
        <div>
          <div class="field-caption">最近提交 (${detail.commits?.length || 0})</div>
          ${commitsHtml}
        </div>
        <div>
          <div class="field-caption">改动文件 (${detail.files?.length || 0})</div>
          ${filesHtml}
        </div>
        <div>
          <div class="field-caption">代码变更 Diff 预览${detail.diffTruncated ? '（已截断前 28KB）' : ''}</div>
          ${renderDiffHtml(detail.diffText)}
        </div>
      `;

      const footButtons = [];
      if (detail.canStack) {
        footButtons.push(`<button id="detailStackBtn" class="sm">🌿 接着此分叉提想法</button>`);
      }
      if (detail.pr?.url) {
        footButtons.push(
          `<a class="btn primary sm" href="${esc(detail.pr.url)}" target="_blank" rel="noreferrer">去 GitHub 审核合并 ↗</a>`,
        );
      }
      footEl.innerHTML = footButtons.join('');

      const stackBtn = footEl.querySelector('#detailStackBtn');
      if (stackBtn) {
        stackBtn.addEventListener('click', () => {
          close();
          onStackOnBranch(detail.repo, detail.branch);
        });
      }
    } catch (err) {
      bodyEl.innerHTML = `<div class="empty-pane" style="color:var(--red);">读取分支详情失败：${esc(err.message)}</div>`;
    }
  }

  return { open, close, isOpen: () => backdrop.classList.contains('open') };
}
