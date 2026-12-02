import { canDevelopRepo, ciDotClass, esc, fmtTime, relTime, shortRepoName } from './utils.js';

function renderStepProgress(item) {
  const stepLabels = ['路由', '细化', '评审', '开发', '审查', 'PR'];
  const curStep = Number(item.currentStep ?? 1);
  const isBlocked = item.stage === 'blocked' || item.stage === 'failed';
  const isDone = item.stage === 'pr_ready';
  return stepLabels
    .map((lbl, idx) => {
      let cls = '';
      if (isDone || idx < curStep) cls = 'done';
      else if (idx === curStep) cls = isBlocked ? 'blocked' : 'active';
      return `<span class="step-item ${cls}">${idx}. ${esc(lbl)}</span>`;
    })
    .join('');
}

function renderRepoBlockedCards(repoObj, data) {
  const repoIdeas = (data.ideas || []).filter((i) => i.repo === repoObj.repo);
  const blockedIdeas = repoIdeas.filter((i) => i.stage === 'blocked' || i.stage === 'failed');
  const blockedIssueKeys = new Set(blockedIdeas.map((i) => i.issueNumber).filter(Boolean));
  const blockedGh = (data.kanban?.blocked || []).filter(
    (c) => c.repo === repoObj.repo && !blockedIssueKeys.has(c.number),
  );

  if (blockedIdeas.length === 0 && blockedGh.length === 0) return '';

  const cards = blockedIdeas.map((item) => {
    const candidates = Array.isArray(item.routeCandidates) ? item.routeCandidates : [];
    const isRouteBlock = candidates.length > 0 || String(item.activeRole || '').includes('AI 0');
    const routeBtns = isRouteBlock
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
        <strong style="color:var(--red);">⚠️ 等你拍板 · ${esc(item.spec?.title || item.rawIdea)}</strong>
        ${item.issueUrl ? `<a class="btn sm" href="${esc(item.issueUrl)}" target="_blank" rel="noreferrer">Issue #${esc(item.issueNumber)} ↗</a>` : ''}
      </div>
      <div style="font-size:13px;">卡点（${esc(item.activeRole || 'AI 接力')}）：${esc(item.blockedReason || '请确认方案')}</div>
      ${qs}
      ${routeBtns}
      <div class="reply-row">
        <input type="text" id="repo-reply-${esc(item.id)}" placeholder="回复你的决定，让 AI 继续…" />
        <button class="primary sm" data-text-reply-id="${esc(item.id)}" data-input-id="repo-reply-${esc(item.id)}">回复并继续</button>
      </div>
    </div>`;
  });

  for (const c of blockedGh) {
    cards.push(`<div class="list-card is-blocked">
      <div class="row-between">
        <strong style="color:var(--red);">⚠️ Issue #${esc(c.number)} · ${esc(c.title)}</strong>
        <a class="btn sm" href="${esc(c.url)}" target="_blank" rel="noreferrer">去 GitHub 处理 ↗</a>
      </div>
    </div>`);
  }

  return `<section class="card-list">${cards.join('')}</section>`;
}

function renderRoutePreviewHtml(previewState) {
  if (!previewState) return '';
  if (previewState.loading) {
    return '<div class="route-preview-card"><span>⏳ AI 0 正在结合该仓库所有未合并分叉的代码改动，分析你的想法应该叠加还是新开…</span></div>';
  }
  if (previewState.error) {
    return `<div class="route-preview-card is-warn"><span>⚠️ 分叉预分析失败：${esc(previewState.error)}</span></div>`;
  }
  const d = previewState.decision;
  if (!d) return '';

  const isWarn = d.action === 'ask' || d.confidence === 'low';
  const verdictLabel =
    d.action === 'stack'
      ? `✨ AI 建议：叠加到已有分叉 ${d.targetBranch}`
      : d.action === 'new'
        ? '✨ AI 建议：从 main 新开独立分叉'
        : '⚠️ AI 建议你人工定夺放哪条分叉';
  const confLabel = d.confidence === 'high' ? '高置信度' : d.confidence === 'medium' ? '中等置信度' : '需确认';

  const applyActionBtn =
    d.action === 'stack' && d.targetBranch
      ? `<button class="primary sm" data-apply-route-mode="stack" data-apply-route-branch="${esc(d.targetBranch)}">采纳：锁定叠加到 ${esc(d.targetBranch)}</button>
         <button class="sm" data-apply-route-mode="new">改为从 main 新开</button>`
      : d.action === 'new'
        ? `<button class="primary sm" data-apply-route-mode="new">采纳：从 main 新开分叉</button>`
        : `<button class="sm" data-apply-route-mode="new">手动定：从 main 新开</button>`;

  const altRows = (d.alternatives || []).slice(0, 3);
  const altHtml =
    altRows.length > 0
      ? `<div class="route-alt-list">
          ${altRows
            .map(
              (a) => `<div class="route-alt-row">
                <div style="min-width:0;flex:1;">
                  <code>${esc(a.branch)}</code>${a.prNumber ? ` <span class="muted-xs">#${esc(a.prNumber)}</span>` : ''}
                  <span class="muted-xs"> — ${esc(a.note)}</span>
                </div>
                <button class="sm" data-apply-route-mode="stack" data-apply-route-branch="${esc(a.branch)}">改选此分支</button>
              </div>`,
            )
            .join('')}
        </div>`
      : '';

  return `<div class="route-preview-card ${isWarn ? 'is-warn' : ''}">
    <div class="row-between">
      <strong>${esc(verdictLabel)}</strong>
      <div class="row-gap">
        <span class="pill">${esc(confLabel)}</span>
        ${d.providerLabel ? `<span class="pill">${esc(d.providerLabel)}</span>` : ''}
      </div>
    </div>
    <div>${esc(d.reason)}</div>
    ${altHtml}
    <div class="row-gap">${applyActionBtn}</div>
  </div>`;
}

function renderWorkstreamsSection(repoObj, canDev) {
  const workstreams = Array.isArray(repoObj.workstreams) ? repoObj.workstreams : [];
  const defBranch = repoObj.defaultBranch || 'main';

  const trunkBar = `<div class="trunk-card">
    <div class="row-gap">
      <strong>🔒 ${esc(defBranch)}（受保护主线）</strong>
      <span class="muted-xs">未经过你在 GitHub 手动审核合并前，任何 AI 改动都不会进入这里</span>
    </div>
    <span class="pill protected">仅人工 Merge</span>
  </div>`;

  if (workstreams.length === 0) {
    return `<section class="card-list">
      <div class="section-header">
        <h2 class="section-title">📊 分叉工作流总览 (0)</h2>
        <span class="section-sub">一眼看清各分支正在开发什么</span>
      </div>
      ${trunkBar}
      <div class="empty-pane">当前仓库主线干净、没有未合并分叉。直接写下想法交给 AI，将自动切出一条独立分叉开发。</div>
    </section>`;
  }

  const cardsHtml = workstreams
    .map((w) => {
      const prBadge = w.hasPr && w.pr
        ? `<span class="pill ${w.pr.isDraft ? 'warn' : 'protected'}">PR #${esc(w.pr.number)}${w.pr.isDraft ? ' Draft' : ' 待审'}</span>`
        : '<span class="pill">仅本地/远端分支（暂无 PR）</span>';
      const statsBadge = `<span class="stat-diff"><span class="stat-add">+${w.totalAdded || 0}</span><span class="stat-del">-${w.totalDeleted || 0}</span></span>`;
      const countsBadge = `<span class="muted-xs">${w.commits?.length || w.aheadCount || 0} 次提交 · ${w.files?.length || 0} 个文件</span>`;

      const topFiles = (w.files || []).slice(0, 6);
      const moreCount = Math.max(0, (w.files || []).length - topFiles.length);
      const fileChipsHtml =
        topFiles.length > 0
          ? `<div class="file-chips">
              ${topFiles.map((f) => `<span class="file-chip">${esc(f.path)} (+${f.added}/-${f.deleted})</span>`).join('')}
              ${moreCount > 0 ? `<span class="file-chip">+${moreCount} 个文件</span>` : ''}
            </div>`
          : '';

      const overlapHtml =
        (w.overlappingWith || []).length > 0
          ? `<div class="overlap-banner">⚠️ 文件重叠提醒：${w.overlappingWith
              .map(
                (o) =>
                  `与 <code>${esc(o.branch)}</code>${o.prNumber ? ` (#${esc(o.prNumber)})` : ''} 都改了 ${o.files
                    .slice(0, 3)
                    .map((p) => `<code>${esc(p)}</code>`)
                    .join('、')}`,
              )
              .join('；')}（相关需求建议同分叉叠加，降低合并冲突）</div>`
          : '';

      const stackedIdeasHtml =
        (w.stackedIdeas || []).length > 0
          ? `<div class="muted-xs">已关联工作台想法：${w.stackedIdeas.map((s) => `「${esc(s.title)}」`).join('、')}</div>`
          : '';

      return `<div class="fork-node">
        <div class="row-between">
          <div class="row-gap">
            <span class="pill fork">🌿 ${esc(w.branch)}</span>
            ${prBadge}
            ${statsBadge}
            ${countsBadge}
          </div>
          <span class="muted-xs">${relTime(w.updatedAt)}</span>
        </div>
        <div class="fork-summary">${esc(w.summary)}</div>
        ${fileChipsHtml}
        ${stackedIdeasHtml}
        ${overlapHtml}
        <div class="row-gap">
          <button class="sm" data-inspect-branch="${esc(w.branch)}">查看改动</button>
          ${canDev ? `<button class="sm" data-stack-branch="${esc(w.branch)}">接着这条线提想法</button>` : ''}
          ${w.pr?.url ? `<a class="btn primary sm" href="${esc(w.pr.url)}" target="_blank" rel="noreferrer">去 GitHub 审合并 ↗</a>` : ''}
        </div>
      </div>`;
    })
    .join('');

  return `<section class="card-list">
    <div class="section-header">
      <h2 class="section-title">📊 当前未合并分叉流 (${workstreams.length})</h2>
      <span class="section-sub">每个分支改了什么、涉及哪些文件、是否与姐妹分支冲突，一图看清</span>
    </div>
    ${trunkBar}
    <div class="fork-tree">${cardsHtml}</div>
  </section>`;
}

function renderIdeasHistorySection(repoObj, data, canDev) {
  const repoIdeas = (data.ideas || []).filter((i) => i.repo === repoObj.repo);
  if (repoIdeas.length === 0) {
    return canDev
      ? '<section class="card-list"><div class="section-header"><h2 class="section-title">📜 接力记录</h2></div><div class="empty-pane">本仓库还没有通过工作台发起的任务，直接在上方输入框写一句话开始。</div></section>'
      : '';
  }

  const cardsHtml = repoIdeas
    .slice(0, 8)
    .map((item) => {
      const isBlocked = item.stage === 'blocked' || item.stage === 'failed';
      const isDone = item.stage === 'pr_ready';
      const statusPill = isDone
        ? '<span class="pill protected">PR 待审</span>'
        : isBlocked
          ? '<span class="pill blocked">等你拍板</span>'
          : `<span class="pill info">${esc(item.activeRole || '处理中')}</span>`;
      const branchPill = item.branch
        ? `<span class="pill fork">🌿 ${item.branchMode === 'stack' ? '叠加 · ' : ''}${esc(item.branch)}</span>`
        : '';
      const routeNote = item.branchDecision?.reason
        ? `<div class="muted-xs">🧭 分叉归属：${esc(item.branchDecision.reason)}</div>`
        : '';
      const timelineHtml = (item.timeline || [])
        .map((t) => `<div>• <strong>${esc(t.role)}</strong> [${esc(t.status)}]: ${esc(t.summary)}</div>`)
        .join('');

      return `<div class="list-card">
        <div class="row-between">
          <div class="row-gap">${statusPill}${branchPill}</div>
          <span class="muted-xs">${fmtTime(item.updatedAt)}</span>
        </div>
        <div style="font-weight:600;font-size:14px;">${esc(item.spec?.title || item.rawIdea)}</div>
        ${routeNote}
        <div class="stepper">${renderStepProgress(item)}</div>
        <div class="row-between">
          <div>${timelineHtml ? `<details><summary>展开 AI 交接记录 (${item.timeline.length})</summary><div class="timeline-box">${timelineHtml}</div></details>` : ''}</div>
          <div class="row-gap">
            ${item.issueUrl ? `<a class="btn sm" href="${esc(item.issueUrl)}" target="_blank" rel="noreferrer">Issue #${esc(item.issueNumber)} ↗</a>` : ''}
            ${item.prUrl ? `<a class="btn primary sm" href="${esc(item.prUrl)}" target="_blank" rel="noreferrer">审合并 PR #${esc(item.prNumber || '')}${item.draft ? ' (Draft)' : ''} ↗</a>` : ''}
          </div>
        </div>
      </div>`;
    })
    .join('');

  return `<section class="card-list">
    <div class="section-header">
      <h2 class="section-title">📜 本仓库想法接力记录 (${repoIdeas.length})</h2>
    </div>
    ${cardsHtml}
  </section>`;
}

/**
 * Render the active repository workspace cleanly while preserving textarea draft & cursor focus across polls.
 */
export function renderRepoView(
  container,
  {
    data,
    repoObj,
    draftText,
    branchMode,
    targetBranch,
    modePanelOpen,
    routePreview,
    submitting,
    activeJob,
    consoleOpen,
    onDraftChange,
    onModeChange,
    onToggleModePanel,
    onPreviewRoute,
    onSubmitIdea,
    onInspectBranch,
    onReplyIdea,
    onToggleConsole,
  },
) {
  if (!container || !repoObj) return;

  const sName = repoObj.shortName || shortRepoName(repoObj.repo);
  const canDev = canDevelopRepo(repoObj);
  const workstreams = Array.isArray(repoObj.workstreams) ? repoObj.workstreams : [];
  const stackableBranches = workstreams.map((w) => ({
    branch: w.branch,
    label: w.pr ? `${w.branch} · #${w.pr.number} ${w.summary.slice(0, 26)}` : `${w.branch} · ${w.summary.slice(0, 26)}`,
  }));

  if (container.dataset.mountedRepo !== repoObj.repo) {
    container.dataset.mountedRepo = repoObj.repo;
    container.innerHTML = `
      <div class="repo-header">
        <div class="repo-title-left">
          <h1 id="rvRepoName"></h1>
          <span class="pill" id="rvModePill"></span>
          <span class="pill" id="rvOriginPill"></span>
          <span class="pill protected">🔒 未审核禁入 main</span>
          <span class="pill" id="rvCiPill"></span>
        </div>
        <a class="btn sm" id="rvGhLink" href="#" target="_blank" rel="noreferrer">GitHub ↗</a>
      </div>

      <div class="composer-card" id="rvComposerCard" style="display:none;">
        <div class="composer-head">
          <strong id="rvComposerTitle"></strong>
          <span class="pill info" id="rvStrategyBadge"></span>
        </div>
        <div class="composer-body">
          <textarea
            class="composer-textarea"
            id="ideaInput"
            placeholder="想到什么新功能、修什么问题，直接用大白话写这里（Ctrl+Enter 提交）…"
          ></textarea>
          <div id="rvRoutePreviewHost"></div>
          <div class="mode-panel" id="rvModePanel">
            <div class="radio-group">
              <label class="radio-opt">
                <input type="radio" name="rvBranchMode" value="auto" id="optModeAuto" />
                <span>✨ AI 自动判断（推荐）</span>
              </label>
              <label class="radio-opt">
                <input type="radio" name="rvBranchMode" value="new" id="optModeNew" />
                <span>🌱 强制从 main 新开分叉</span>
              </label>
              <label class="radio-opt" id="lblModeStack">
                <input type="radio" name="rvBranchMode" value="stack" id="optModeStack" />
                <span>🌿 叠加到指定分叉</span>
              </label>
              <select id="rvTargetBranchSelect" style="max-width:340px;font-family:var(--font-mono);font-size:12px;"></select>
            </div>
          </div>
          <div class="composer-bar">
            <div class="composer-left-tools">
              <button class="sm" id="btnToggleModePanel">调整分叉方式 ▾</button>
              <button class="sm" id="btnPreviewRoute" style="display:none;">🔍 先帮我分析放哪</button>
            </div>
            <button id="btnSubmitIdea" class="primary">交给 AI 开发</button>
          </div>
        </div>
      </div>

      <div class="empty-pane" id="rvReadOnlyBanner" style="display:none;text-align:left;padding:16px;">
        <strong id="rvRoName"></strong> 当前设为只读 / 协作观察仓库：仅查看分叉改动与待审核 PR，不会自动提交代码改动。
      </div>

      <div class="live-strip" id="rvLiveStrip">
        <div class="row-between">
          <div class="row-gap">
            <span class="dot run" id="rvJobDot"></span>
            <strong id="rvJobLabel"></strong>
            <span class="muted-xs" id="rvJobState"></span>
          </div>
          <button class="ghost sm" id="rvBtnToggleConsole">查看输出</button>
        </div>
        <pre class="console-box" id="rvJobConsole"></pre>
      </div>

      <div id="rvBlockedHost"></div>
      <div id="rvWorkstreamsHost"></div>
      <div id="rvIdeasHost"></div>
    `;

    const ta = container.querySelector('#ideaInput');
    ta.addEventListener('input', (e) => onDraftChange(e.target.value));
    ta.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        onSubmitIdea();
      }
    });

    container.querySelector('#btnToggleModePanel').addEventListener('click', () => onToggleModePanel());
    container.querySelector('#btnPreviewRoute').addEventListener('click', () => onPreviewRoute());
    container.querySelector('#btnSubmitIdea').addEventListener('click', () => onSubmitIdea());
    container.querySelector('#rvBtnToggleConsole').addEventListener('click', () => onToggleConsole());

    container.querySelectorAll('input[name="rvBranchMode"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        const mode = e.target.value;
        const sel = container.querySelector('#rvTargetBranchSelect');
        onModeChange(mode, mode === 'stack' ? sel.value || null : null);
      });
    });
    container.querySelector('#rvTargetBranchSelect').addEventListener('change', (e) => {
      onModeChange('stack', e.target.value || null);
    });

    if (!container.dataset.delegated) {
      container.dataset.delegated = '1';
      container.addEventListener('click', (e) => {
        const inspectBtn = e.target.closest('[data-inspect-branch]');
        if (inspectBtn) {
          onInspectBranch(container.dataset.mountedRepo, inspectBtn.dataset.inspectBranch);
          return;
        }
        const stackBtn = e.target.closest('[data-stack-branch]');
        if (stackBtn) {
          onModeChange('stack', stackBtn.dataset.stackBranch);
          const input = container.querySelector('#ideaInput');
          if (input) {
            input.scrollIntoView({ behavior: 'smooth', block: 'center' });
            input.focus();
          }
          return;
        }
        const applyBtn = e.target.closest('[data-apply-route-mode]');
        if (applyBtn) {
          onModeChange(applyBtn.dataset.applyRouteMode, applyBtn.dataset.applyRouteBranch || null);
          return;
        }
        const routeReplyBtn = e.target.closest('[data-route-reply-id]');
        if (routeReplyBtn) {
          onReplyIdea(routeReplyBtn.dataset.routeReplyId, {
            branchMode: routeReplyBtn.dataset.branchMode,
            targetBranch: routeReplyBtn.dataset.targetBranch || null,
          });
          return;
        }
        const textReplyBtn = e.target.closest('[data-text-reply-id]');
        if (textReplyBtn) {
          const inp = document.getElementById(textReplyBtn.dataset.inputId);
          onReplyIdea(textReplyBtn.dataset.textReplyId, { reply: inp?.value || '' });
        }
      });
    }
  }

  // Update header
  container.querySelector('#rvRepoName').textContent = sName;
  container.querySelector('#rvModePill').textContent = canDev ? '可独立分叉开发' : '只读 / 协作';
  const originPill = container.querySelector('#rvOriginPill');
  originPill.textContent =
    repoObj.local?.exists || repoObj.hasLocalClone
      ? '💻 本地已关联'
      : '☁️ 云端接入（提想法时自动克隆）';
  container.querySelector('#rvGhLink').href = `https://github.com/${repoObj.repo}`;
  const ciPill = container.querySelector('#rvCiPill');
  const ciText =
    repoObj.detailLoaded === false
      ? '正在同步最新 CI…'
      : !repoObj.ci
        ? '未配置 CI'
        : repoObj.ci.status !== 'completed'
          ? 'CI 运行中'
          : repoObj.ci.conclusion === 'success'
            ? `${repoObj.defaultBranch || 'main'} CI 通过`
            : `CI ${repoObj.ci.conclusion || '失败'}`;
  ciPill.innerHTML = `<span class="${ciDotClass(repoObj.ci)}"></span> ${esc(ciText)}`;

  // Composer vs Read-Only banner
  const composerCard = container.querySelector('#rvComposerCard');
  const roBanner = container.querySelector('#rvReadOnlyBanner');
  if (canDev) {
    composerCard.style.display = 'block';
    roBanner.style.display = 'none';
    container.querySelector('#rvComposerTitle').textContent = `向 ${sName} 提一个新想法`;

    const effectiveMode =
      branchMode === 'stack' && stackableBranches.some((b) => b.branch === targetBranch)
        ? 'stack'
        : branchMode === 'new'
          ? 'new'
          : 'auto';

    const stratBadge = container.querySelector('#rvStrategyBadge');
    stratBadge.textContent =
      effectiveMode === 'auto'
        ? '✨ AI 自动判断叠加或新开'
        : effectiveMode === 'new'
          ? '🌱 从 main 新开独立分叉'
          : `🌿 叠加到 ${targetBranch}`;

    const ta = container.querySelector('#ideaInput');
    if (document.activeElement !== ta && ta.value !== draftText) {
      ta.value = draftText;
    }

    container.querySelector('#rvModePanel').classList.toggle('open', Boolean(modePanelOpen));
    container.querySelector('#optModeAuto').checked = effectiveMode === 'auto';
    container.querySelector('#optModeNew').checked = effectiveMode === 'new';
    const optStack = container.querySelector('#optModeStack');
    const lblStack = container.querySelector('#lblModeStack');
    const sel = container.querySelector('#rvTargetBranchSelect');

    if (stackableBranches.length > 0) {
      optStack.disabled = false;
      lblStack.style.opacity = '1';
      sel.innerHTML = stackableBranches
        .map((b) => `<option value="${esc(b.branch)}">${esc(b.label)}</option>`)
        .join('');
      const chosen =
        targetBranch && stackableBranches.some((b) => b.branch === targetBranch)
          ? targetBranch
          : stackableBranches[0].branch;
      sel.value = chosen;
      sel.disabled = effectiveMode !== 'stack';
      optStack.checked = effectiveMode === 'stack';
    } else {
      optStack.disabled = true;
      optStack.checked = false;
      lblStack.style.opacity = '0.5';
      sel.innerHTML = '<option value="">暂无可叠加的未合并分叉</option>';
      sel.disabled = true;
    }

    const previewBtn = container.querySelector('#btnPreviewRoute');
    previewBtn.style.display = stackableBranches.length > 0 ? 'inline-flex' : 'none';
    previewBtn.disabled = Boolean(routePreview?.loading || submitting);
    container.querySelector('#btnSubmitIdea').disabled = Boolean(submitting);
    container.querySelector('#rvRoutePreviewHost').innerHTML = renderRoutePreviewHtml(routePreview);
  } else {
    composerCard.style.display = 'none';
    roBanner.style.display = 'block';
    container.querySelector('#rvRoName').textContent = sName;
  }

  // Live background job strip
  const strip = container.querySelector('#rvLiveStrip');
  if (!activeJob) {
    strip.classList.remove('visible');
  } else {
    strip.classList.add('visible');
    container.querySelector('#rvJobDot').className =
      'dot ' + (activeJob.status === 'success' ? 'ok' : activeJob.status === 'failed' ? 'fail' : 'run');
    container.querySelector('#rvJobLabel').textContent = activeJob.commandLabel || '后台任务';
    container.querySelector('#rvJobState').textContent =
      activeJob.status === 'running' ? '正在执行…' : activeJob.status === 'success' ? '已完成' : '结束';
    const con = container.querySelector('#rvJobConsole');
    con.classList.toggle('open', Boolean(consoleOpen));
    con.textContent = activeJob.output || '任务启动中…';
    con.scrollTop = con.scrollHeight;
  }

  container.querySelector('#rvBlockedHost').innerHTML = renderRepoBlockedCards(repoObj, data);
  container.querySelector('#rvWorkstreamsHost').innerHTML = renderWorkstreamsSection(repoObj, canDev);
  container.querySelector('#rvIdeasHost').innerHTML = renderIdeasHistorySection(repoObj, data, canDev);
}
