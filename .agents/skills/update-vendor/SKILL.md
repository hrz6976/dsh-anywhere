---
name: update-vendor
description: 更新本仓库 vendor 下的上游子模块和补丁，包括 DeepSeek Harness 与 unkernel。推送后持续跟踪 GitHub Actions，及时修复本次升级引起的失败。
---

# 更新 vendor

1. 用 `git status`、`git submodule status` 和 `.gitmodules` 核对范围。子模块的本地差异可能来自 `patches/`，先确认能从当前固定提交重放出相同内容。保留用户改动，必要时用独立工作区验证。
2. 只检查用户指定的上游。Harness 按已发布的 `dsh-v*` 标签定版，包含预发布版。unkernel 宿主跟随 `main`，Wasm 内核单独核对 npm 的 `unkernel` 包和对应发布记录，区分独立的 graphics 包。没有更新时保留原版本。
3. 检查上游差异，用 `npm run patch:upstream` 验证补丁能在新提交上重放。尽量减少对上游的修改，注意 `npm run patch:save` 会重写所有已初始化子模块的补丁。同步 README 中的版本和提交号。
4. 按 `.github/workflows/ci.yml` 验证待提交内容。Harness 有变化时重建上游产物。运行预构建校验、类型检查、构建、单测和受影响的浏览器用例。按 `atomic-commit` 分开提交可独立回退的升级和交接记录，仅在用户授权时推送。

## 推送后跟踪 GitHub Actions

- 记录推送的完整 SHA，用 `gh run list --commit "$sha"` 匹配对应分支、事件和工作流。等待任务出现并持续查看各任务状态，跟到所有相关工作流结束，包含触发的生产部署。可用 `gh run watch "$run_id" --exit-status` 或轮询 `gh run view "$run_id" --json headSha,status,conclusion,jobs`。
- 发现失败就查看对应任务的日志和测试产物，定位原因。对本次升级引入的问题，及时复现、修复、验证，另做原子提交，按授权推送并跟踪新 SHA。仅在有明确临时故障证据时重跑失败任务，若同因再现就排查根因。不要跳过测试来换取通过。
- 核对最终 SHA 和结论。取消或跳过的工作流不能算通过。若部署已执行，核对线上构建编号与 CI 产物。汇报运行链接、修复和验证结果。若权限、外部依赖或无关故障阻塞，说明失败任务、证据及待处理事项。
