# 交接记录 — 011604 · gemini · refactored-vendor-patches

## 继承上下文

- 线程目录：`conversations/261130-linux-vm-unkernel/`
- 前序记录：
  - 见 `conversations/261130-linux-vm-unkernel/011551-gemini-refactored-libreoffice-submodule.md`

## 本次完成的工作

- [x] **将 `scripts/apply-upstream-patch.sh` 重构为零硬编码的约定驱动脚本**：
  - 应用模式（`npm run patch:upstream`）：自动遍历 `patches/*.patch`，按 `patches/<name>.patch` ↔ `vendor/<name>` 约定幂等应用补丁，并通过 `git rev-parse --short HEAD:vendor/<name>` 直接从主仓库 gitlink 读取锁定 commit（无需任何硬编码模块名或版本号）。
  - 导出模式（`npm run patch:save` / `bash scripts/apply-upstream-patch.sh --save`）：自动遍历 `.gitmodules` 中所有 `vendor/*` 子模块，包含新增未跟踪非忽略文件（`git add -N .` + `git diff HEAD` + `git reset`）导出至 `patches/<name>.patch`，若子模块干净则不生成（或移除空的旧补丁）。
- [x] **清理 `package.json` 中的版本硬编码**：
  - 删除冗余的 `config.upstreamRef`，新增 `"patch:save": "bash scripts/apply-upstream-patch.sh --save"`。

## 当前状态

| 文件 | 变更说明 |
| --- | --- |
| `scripts/apply-upstream-patch.sh` | 遍历 `patches/*.patch` 应用补丁、遍历 `.gitmodules` 导出补丁，版本号统一读取 Git gitlink |
| `package.json` | 移除 `config.upstreamRef`，新增 `scripts["patch:save"]` |
| `patches/deepseek-harness.patch` | 由 `npm run patch:save` 统一刷新标准 `git diff HEAD` 索引头 |

## 留给下一个 Agent 的待办任务

1. 后续新增任何 `vendor/<mod>` 子模块时，只需 `git submodule add <url> vendor/<mod>`；若需维护上游补丁，直接在 `vendor/<mod>` 内修改后运行 `npm run patch:save` 即可自动生成 `patches/<mod>.patch`，无需改动任何脚本。

## 关键决策

| 决策 | 原因 |
| --- | --- |
| 以 Git submodule gitlink + `patches/<name>.patch` 文件名约定替代配置表 | 遵循 `AGENTS.md` 极简原则，Git 本身已是子模块路径与锁定 commit 的唯一权威数据源，消除双份配置与版本漂移。 |

## 阻塞项

- （无）

## 建议下一步

在任何新克隆环境中执行 `git submodule update --init && npm run patch:upstream` 即可自动完成全部 `vendor/*` 补丁初始化。
