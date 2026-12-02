import { probeFreeLlmApi, runWorkerNow, saveModelSettings, syncCloudBoard } from './api.js';
import { ciDotClass, esc, fmtTime, shortRepoName, showToast } from './utils.js';

/**
 * Controller and renderer for the slide-over Settings & Maintenance drawer.
 */
export function createSettingsDrawer({ onSettingsSaved, onJobStarted }) {
  const backdrop = document.getElementById('settingsDrawer');
  const closeBtn = document.getElementById('btnCloseDrawer');
  const subSel = document.getElementById('subProviderSelect');
  const flEnabled = document.getElementById('flEnabledCheckbox');
  const flUrl = document.getElementById('flBaseUrlInput');
  const flKey = document.getElementById('flApiKeyInput');
  const flModel = document.getElementById('flModelSelect');
  const probeBtn = document.getElementById('btnProbeFreeLlmApi');
  const saveBtn = document.getElementById('btnSaveModelSettings');
  const runWorkerBtn = document.getElementById('btnRunWorker');
  const syncBoardBtn = document.getElementById('btnSyncBoard');

  function switchTab(tab) {
    backdrop.querySelectorAll('.dtab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.getElementById('pane-models').classList.toggle('active', tab === 'models');
    document.getElementById('pane-ops').classList.toggle('active', tab === 'ops');
  }

  function open(tab = 'models') {
    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');
    switchTab(tab);
  }

  function close() {
    backdrop.classList.remove('open');
    backdrop.setAttribute('aria-hidden', 'true');
  }

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelectorAll('.dtab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  function updateProbeStatus(probe, enabled) {
    const el = document.getElementById('flProbeStatus');
    if (!el) return;
    if (!probe) {
      el.textContent = enabled
        ? 'FreeLLMAPI 已启用，可点探测确认模型数量。'
        : '未启用免费池（安装 FreeLLMAPI 桌面版后勾选启用）。';
      el.style.color = 'var(--text-muted)';
      return;
    }
    if (probe.reachable) {
      const samples = (probe.sampleModels || []).slice(0, 4).join(', ');
      el.textContent = `✅ FreeLLMAPI 已连通：${probe.modelCount} 个模型可用${samples ? `（${samples}）` : ''}`;
      el.style.color = 'var(--green)';
    } else if (probe.serverUp && !probe.authOk) {
      el.textContent = '⚠️ 网关已启动，但统一 Key 无效或缺失';
      el.style.color = 'var(--amber)';
    } else {
      el.textContent = `ℹ️ ${probe.error || '未检测到 FreeLLMAPI 运行'}`;
      el.style.color = 'var(--text-muted)';
    }
  }

  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true;
    try {
      const data = await probeFreeLlmApi({
        baseUrl: flUrl.value.trim(),
        apiKey: flKey.value.trim(),
      });
      updateProbeStatus(data.probe, flEnabled.checked);
      showToast(data.probe?.reachable ? `已连通 FreeLLMAPI (${data.probe.modelCount} 模型)` : data.probe?.error || '未连通');
    } catch (err) {
      showToast(`探测失败: ${err.message}`);
    } finally {
      probeBtn.disabled = false;
    }
  });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      const payload = {
        activeSubscription: subSel.value,
        freellmapi: {
          baseUrl: flUrl.value.trim(),
          model: flModel.value.trim(),
          enabled: flEnabled.checked,
        },
      };
      const apiKey = flKey.value.trim();
      if (apiKey) payload.freellmapi.apiKey = apiKey;
      const data = await saveModelSettings(payload);
      flKey.value = '';
      onSettingsSaved(data);
      showToast('已保存模型分流配置');
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    } finally {
      saveBtn.disabled = false;
    }
  });

  runWorkerBtn.addEventListener('click', async () => {
    try {
      const data = await runWorkerNow();
      close();
      onJobStarted(data.job, '已开始检查并执行待办 Issue');
    } catch (err) {
      showToast(err.message);
    }
  });

  syncBoardBtn.addEventListener('click', async () => {
    try {
      const data = await syncCloudBoard();
      close();
      onJobStarted(data.job, '正在同步云端看板');
    } catch (err) {
      showToast(err.message);
    }
  });

  function render(data) {
    if (!data) return;
    const mr = data.modelRouting;
    if (mr) {
      subSel.innerHTML = (mr.subscriptionOptions || [])
        .map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`)
        .join('');
      if ([...subSel.options].some((o) => o.value === mr.activeSubscription)) {
        subSel.value = mr.activeSubscription;
      }

      const fl = mr.providers?.freellmapi || {};
      if (document.activeElement !== flUrl) {
        flUrl.value = fl.baseUrl || 'http://127.0.0.1:31415/v1';
      }
      const flModelVal = fl.model || 'auto:smart';
      if (![...flModel.options].some((o) => o.value === flModelVal)) {
        const opt = document.createElement('option');
        opt.value = flModelVal;
        opt.textContent = flModelVal;
        flModel.appendChild(opt);
      }
      flModel.value = flModelVal;
      flEnabled.checked = Boolean(fl.enabled);

      const keyBadge = document.getElementById('flKeyStatusBadge');
      keyBadge.textContent = fl.hasApiKey ? `（已存: ${fl.apiKeyMasked}）` : '（未填 Key）';
      keyBadge.style.color = fl.hasApiKey ? 'var(--green)' : 'var(--amber)';
      updateProbeStatus(data.freeLlmApiHealth, Boolean(fl.enabled));

      document.getElementById('roleRoutingPills').innerHTML = Object.values(mr.resolvedRoles || {})
        .map((r) => {
          const isFree = r.providerId === 'freellmapi';
          const note = r.reason === 'free_pool_disabled' ? '（未启用，暂走主力）' : '';
          return `<div class="role-item ${isFree ? 'free' : 'sub'}">
            <strong>${esc(r.label)}</strong>
            <span class="muted-xs">${esc(r.providerLabel)}${r.model ? ` · ${esc(r.model)}` : ''} ${esc(note)}</span>
          </div>`;
        })
        .join('');
    }

    const sched = data.scheduler || {};
    document.getElementById('schedulerPill').textContent = sched.exists
      ? `定时巡检：${sched.state}（下次 ${fmtTime(sched.nextRunTime)}）`
      : '定时巡检：未注册';
    document.getElementById('generatedTime').textContent = `更新于 ${fmtTime(data.generatedAt)}`;

    document.getElementById('repoTableBody').innerHTML = (data.repos || [])
      .map((r) => {
        const sName = r.shortName || shortRepoName(r.repo);
        const ciText = !r.ci
          ? '未配置'
          : r.ci.status !== 'completed'
            ? '运行中'
            : r.ci.conclusion === 'success'
              ? '通过'
              : esc(r.ci.conclusion || '失败');
        const localNote = r.local?.dirtyCount > 0 ? ` (${r.local.dirtyCount} 改)` : '';
        return `<tr>
          <td><a href="https://github.com/${esc(r.repo)}" target="_blank" rel="noreferrer">${esc(sName)}</a></td>
          <td style="font-family:var(--font-mono);">${esc(r.local?.branch || '?')}${esc(localNote)}</td>
          <td><span class="${ciDotClass(r.ci)}"></span> ${ciText}</td>
        </tr>`;
      })
      .join('');

    const logs = data.recentRuns || [];
    document.getElementById('logList').innerHTML = logs.length
      ? logs.slice(0, 10).map((entry) => `<div><strong>${esc(entry.status)}</strong> · ${fmtTime(entry.timestamp)}</div>`).join('')
      : '暂无日志';
  }

  return { open, close, render, isOpen: () => backdrop.classList.contains('open') };
}
