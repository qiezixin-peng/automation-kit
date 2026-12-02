# Local Zero-Idle Antigravity Worker (`local-worker`)

在本机使用官方 **`agy` CLI** + **`gh` CLI** + **独立 `git worktree`** + **`aeg` 质量门禁**，实现 **零空转消耗（无任务时 0 模型调用）** 的 GitHub Issue 自动方案分析与连续开发闭环。

## 为什么安全且不是反代？

1. **官方合规通道**：全流程运行在你自己已登录的本机上，直接调用官方 `agy.exe` 与本机已授权的 `gh` CLI，不提取 OAuth/Token、不架设中转代理、不把本地凭据上传到云端 Actions。
2. **零空转消耗**：轮询只跑本地 Node.js 脚本 + `gh api` 查询标签，**没有任何待办 Issue 时退出码 0，模型调用数为 0**。
3. **只认授权操作者**：针对每个候选 Issue 拉取 GitHub `labeled` 事件审计，必须确认最后贴上 `ai:plan` / `ai:implement` 的操作者是 `allowedActor`（如 `qiezixin-peng`），防止公开仓库陌生人提 Issue 注入恶意指令。
4. **独立 Worktree + 质量门禁**：不碰你本地正在开发的目录；每次新建 `ai/issue-<N>` 分支 worktree；代码需通过 `aeg check --format agent-summary`（或仓库自定义 `verifyCommands`），失败最多自动 resume 修复 2 轮，仍失败或命中敏感文件时标记 `status:blocked` 并中止提交。
5. **保留人工合并阀**：永远只推送分支并开 PR（AEG 判定 `require_approval` 时自动创建 Draft PR），绝不自动 merge `main`。

6. **静默通知策略（`blocked-only`）**：日常新建 Issue（默认不再发欢迎刷屏评论）、正常出方案、正常开 PR 与零空转扫单均静默推进；**仅当发生 `status:blocked` 或 AEG 判定 `require_approval` 需要人工决策/输入时**，才在 GitHub `@qiezixin-peng` 并弹出本机 Windows 桌面通知（同一原因 24 小时去重不重复打扰）。
   * 若希望 GitHub App / 邮件同样完全静音、只在被 `@` 时通知，可在各仓库右上角 **Watch -> Participating and @mentions**。

## 一句话丢想法 → 4-AI 自动接力开发（推荐入口）

不用去 GitHub 填表或切换标签：打开本机总控台（`http://127.0.0.1:4789`）顶部的 **「💬 丢一个想法」** 输入框，直接说一句大白话，后台会自动依次串联 4 个独立 Antigravity 会话完成交付：

1. **AI 1（需求细化师）**：读目标仓库代码，把模糊想法转成可执行规格并自动识别歧义；
2. **AI 2（方案评审官）**：独立会话审核方案风险与架构边界，不通过打回 AI 1，通过则自动创建 GitHub Issue 并推入看板；
3. **AI 3（研发工程师）**：在独立 `git worktree` 编写代码、补单测、自愈运行本地单测与 `aeg check`；
4. **AI 4（独立审查官）**：换独立会话审查真实 `git diff` 与验收标准，发现问题打回 AI 3 返工；确认通过后推送分支并创建 PR（不自动合入 `main`，留给你最终审批合并）。

命令行也可直接投递模糊想法：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\local-worker\submit-idea.ps1 -Idea "给 fanqie-collector 的 doctor --json 增加当前版本号字段"
```

## 本机 Web 总控台 + 云端 GitHub 总看板

1. **云端总看板（手机/电脑随时看）**：[个人研发与运维总控台](https://github.com/users/qiezixin-peng/projects/1)
   - 本机 Worker 在认领、提 PR、受阻或恢复待审时会自动同步卡片列（`Todo` / `In Progress` / `Waiting Review` / `Blocked` / `Done`）及 `阶段`、`优先级`。
   - 也可随时手动全量同步并校准看板列与视图：
     ```powershell
     node .\local-worker\project-sync.mjs --setup-board --sync-all
     ```
2. **本机 Web 总控台（电脑端实时监控与一键派单）**：
   - 双击根目录 [打开研发运维总控看板.cmd](../打开研发运维总控看板.cmd)（默认监听 `http://127.0.0.1:4789`），或执行：
     ```powershell
     powershell -NoProfile -ExecutionPolicy Bypass -File .\local-worker\start-dashboard.ps1 -Background -OpenBrowser
     ```
   - 常用管理：`start-dashboard.ps1 -Status` 查看运行态，`start-dashboard.ps1 -Stop` 停止后台进程。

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

## 配置文件与多模型分层路由说明

- `local-worker/repos.example.json`：示例模板（已入库）。
- `local-worker/repos.local.json`：本机私有配置（已加入 `.gitignore`，包含本机真实路径、工具位置与密钥，**不会提交到公开仓库**）。
- 运行日志与防重入锁位于 `local-worker/.state/`（保留 14 天 JSONL 日志），临时 worktree 位于 `local-worker/.worktrees/`（均已 `.gitignore`）。

### 当月主力订阅热切换 + FreeLLMAPI 免费池分流

系统通过 `agent-runner.mjs` 将不同任务智能分流给两个逻辑槽位（可在总控台「🧠 模型分层路由与主力订阅切换」面板直接调整，或编辑 `repos.local.json`）：

1. **`subscription`（当月主力订阅，负责关键环节）**：
   - `activeSubscription` 支持在 `antigravity`（`agy`）、`codex`（`codex exec`）、`grok`（`opencode run`）、`claude`（Claude Code CLI）之间按月一行切换。
   - **默认绑定关键角色**：`spec_reviewer`（AI 2 架构方案拍板）、`developer`（AI 3 核心实现与 AEG 自愈）、`code_review_high`（AI 4 高危 L3–L4 / 非 AEG 终审）、`issue_plan_critical`（P0/P1 核心设计）。
2. **`freellmapi`（本机 FreeLLMAPI Windows 桌面版免费池，负责外围环节）**：
   - 支持安装 [FreeLLMAPI Windows 桌面版](https://github.com/tashfeenahmed/freellmapi/releases/latest)（默认监听 `http://127.0.0.1:31415/v1`，限本机回环地址）。
   - **默认分流非关键角色**：`idea_refiner`（AI 1 模糊想法初稿）、`code_review_low`（AI 4 常规 L0–L2 异构交叉审查）、`issue_plan_p2`（P2 普通调研）、`ops_triage`（巡检告警初诊）。
   - 若某仓库涉密不希望送往免费池，可为该仓库单独设置 `"allowFreePool": false`；同时当 `freellmapi` 已启用但网络/额度出错时，系统只会在对应任务报受阻，绝不跨订阅静默偷跑额度。
