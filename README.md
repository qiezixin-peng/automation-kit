# automation-kit

`qiezixin-peng` 个人 GitHub Issue、CI 与运维巡检自动化中心复用仓库（Public 仓库可同时被所有公开与私有仓库复用）。

## 仓库结构

- [labels.json](labels.json)：14 个跨仓库统一标签定义（类型、优先级、状态、预留 AI / Ops 开关）
- [scripts/sync-labels.ps1](scripts/sync-labels.ps1)：幂等同步标准标签到任意目标仓库
- [.github/workflows/issue-triage.yml](.github/workflows/issue-triage.yml)：Reusable Workflow — 新建 Issue 自动补齐 `status:triage`、发表中文引导评论、可选同步总看板
- [.github/workflows/ops-alert-upsert.yml](.github/workflows/ops-alert-upsert.yml)：Reusable Workflow — 定时巡检失败自动去重开告警单、恢复正常自动回评关单
- [.github/workflows/stale-maintenance.yml](.github/workflows/stale-maintenance.yml)：Reusable Workflow — 长期未活跃 Issue/PR 自动提醒与清理（高优先级与运维单豁免）
- [templates/](templates/)：标准 Issue 表单、PR 模板与薄调用 workflow 示例
- [local-worker/](local-worker/)：本机零空转 Antigravity Issue 调度器（基于官方 `agy` + `gh` CLI + 独立 worktree + `aeg` 质量门禁，支持连续队列开发与 Windows 定时任务）

## 标签契约

| 分类 | 标签 | 用途 |
| :--- | :--- | :--- |
| 类型 | `type:feature` / `type:bug` / `type:ops` / `type:chore` | 区分需求、缺陷、巡检告警、日常杂项 |
| 优先级 | `priority:p0` / `priority:p1` / `priority:p2` | 紧急阻断 / 高优 / 常规 |
| 状态 | `status:triage` / `status:in-progress` / `status:waiting-review` / `status:blocked` | 配合总看板跟踪进度 |
| 自动化（预留） | `ai:plan` / `ai:implement` / `ops:doctor` | 第 2 阶段接 AI 自动分析、改代码提 PR 与手动诊断 |

## 总看板 10 秒开启自动收录（推荐，无需 PAT）

总看板地址：[个人研发与运维总控台](https://github.com/users/qiezixin-peng/projects/1)

1. 打开总看板右上角菜单 `...` -> **Workflows** -> **Auto-add to project**。
2. 点击 **Edit**，依次添加要自动收录的仓库（如 `fanqie-collector`、`music-material-agent`、`ops-hub`），过滤条件设为 `is:issue`。
3. 点击 **Save and turn on workflow**。此后新建任意 Issue 无需配置 `PROJECT_TOKEN` Secret 即可自动入表。

> 如果需要连带跨仓库由 Actions 主动写入，也可在仓库或账号 Secrets 中新增最小权限 Fine-grained PAT（命名为 `PROJECT_TOKEN`，仅需目标仓库 Read + 用户 Projects Read & Write）。

## 如何一键扩仓到其余自有维护仓库

以 `OmniSearch`、`durable-pi`、`ai-engineering-guard`、`baidu-netdisk-agent-library` 为例：

1. **同步标准标签**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\sync-labels.ps1 -Repo qiezixin-peng/OmniSearch
   powershell -ExecutionPolicy Bypass -File .\scripts\sync-labels.ps1 -Repo qiezixin-peng/durable-pi
   powershell -ExecutionPolicy Bypass -File .\scripts\sync-labels.ps1 -Repo qiezixin-peng/ai-engineering-guard
   powershell -ExecutionPolicy Bypass -File .\scripts\sync-labels.ps1 -Repo qiezixin-peng/baidu-netdisk-agent-library
   ```
2. **关联总看板**：
   ```powershell
   gh project link 1 --owner qiezixin-peng --repo qiezixin-peng/OmniSearch
   ```
3. **拷贝模板文件**：将 [templates/ISSUE_TEMPLATE/](templates/ISSUE_TEMPLATE/)（`config.yml`、`bug.yml`、`maintenance.yml`）和 [templates/pull_request_template.md](templates/pull_request_template.md) 复制到目标仓 `.github/`。
4. **接入工作流**：将 [templates/workflows/issue-triage-caller.yml](templates/workflows/issue-triage-caller.yml) 与 [templates/workflows/stale-caller.yml](templates/workflows/stale-caller.yml) 放入目标仓 `.github/workflows/`，并按各自测试命令（如 `pytest` / `vitest run` / `node --test` / `just check`）补充 `ci.yml` 与 `scheduled-health.yml`。
