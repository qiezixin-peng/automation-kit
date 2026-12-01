# Local Zero-Idle Antigravity Worker (`local-worker`)

在本机使用官方 **`agy` CLI** + **`gh` CLI** + **独立 `git worktree`** + **`aeg` 质量门禁**，实现 **零空转消耗（无任务时 0 模型调用）** 的 GitHub Issue 自动方案分析与连续开发闭环。

## 为什么安全且不是反代？

1. **官方合规通道**：全流程运行在你自己已登录的本机上，直接调用官方 `agy.exe` 与本机已授权的 `gh` CLI，不提取 OAuth/Token、不架设中转代理、不把本地凭据上传到云端 Actions。
2. **零空转消耗**：轮询只跑本地 Node.js 脚本 + `gh api` 查询标签，**没有任何待办 Issue 时退出码 0，模型调用数为 0**。
3. **只认授权操作者**：针对每个候选 Issue 拉取 GitHub `labeled` 事件审计，必须确认最后贴上 `ai:plan` / `ai:implement` 的操作者是 `allowedActor`（如 `qiezixin-peng`），防止公开仓库陌生人提 Issue 注入恶意指令。
4. **独立 Worktree + 质量门禁**：不碰你本地正在开发的目录；每次新建 `ai/issue-<N>` 分支 worktree；代码需通过 `aeg check --format agent-summary`（或仓库自定义 `verifyCommands`），失败最多自动 resume 修复 2 轮，仍失败或命中敏感文件时标记 `status:blocked` 并中止提交。
5. **保留人工合并阀**：永远只推送分支并开 PR（AEG 判定 `require_approval` 时自动创建 Draft PR），绝不自动 merge `main`。

## 快速使用

### 1. 检查队列但不触发模型（Dry Run）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\local-worker\run-worker.ps1 -DryRun
```

### 2. 手动批量连续开发（处理最多 5 个已贴 `ai:implement` / `ai:plan` 的 Issue）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\local-worker\run-worker.ps1 -Repo qiezixin-peng/fanqie-collector -Continuous -MaxIssues 5
```

若某个大需求已经拆分成多个小 Issue 队列，也可以直接在 **T3 Code** 对话中发送 `/goal` 让长程编排监督整批任务依次收口。

### 3. 注册 Windows 定时任务（后台每 10 分钟零空转巡检）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\local-worker\register-scheduled-task.ps1 -IntervalMinutes 10 -MaxIssues 2
```

暂停或卸载定时任务：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\local-worker\register-scheduled-task.ps1 -Unregister
```

## 进阶：升级为 T3 Connect Webhook 秒级触发

如果你后续在 T3 Code 开启了 **T3 Connect**（外网回调），可在仓库 **Settings -> Webhooks** 配置事件 `Issues` (`labeled`) 指向 T3 Webhook，过滤条件为 `body.action == "labeled"` 与 `body.sender.login == "<你的账号>"`，即可把 10 分钟巡检升级为几秒内唤醒。

## 配置文件说明

- `local-worker/repos.example.json`：示例模板（已入库）。
- `local-worker/repos.local.json`：本机私有配置（已加入 `.gitignore`，包含本机真实路径与工具位置，**不会提交到公开仓库**）。
- 运行日志与防重入锁位于 `local-worker/.state/`（保留 14 天 JSONL 日志），临时 worktree 位于 `local-worker/.worktrees/`（均已 `.gitignore`）。
