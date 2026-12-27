# 交接记录 — WebKit 的 SSH 测试环境

## 已有背景

[SSH 侧栏测试](272303-gpt-restored-ssh-sidebar.md) 在 Chrome 和 WebKit 都会启动回环 SSH 服务器。[首次 CI](https://github.com/hrz6976/dsh-anywhere/actions/runs/52127256289) 的 WebKit 第 2 组两次报告 `spawn go ENOENT`，部署未执行。

## 本阶段工作

- [x] 将 `.github/workflows/ci.yml` 中的 Go 安装条件与 Playwright 分片条件统一。保留完整 SSH 用例和重试策略。

## 当前状态

工作流 YAML 解析和矩阵检查通过。4 个 Chrome 和 3 个 WebKit 分片均安装 Go。针对指定旧版 Chrome 的任务仍沿用原配置。本机重新运行出错的 WebKit 侧栏 SSH 用例，结果通过。

## 待验证项

推送后检查 GitHub 容器安装 Go、WebKit 分片和生产部署。

## 关键决策

SSH 测试按文件和用例分片，不能假设它始终在第 2 组。所有常规分片都按 `go/remote-core/go.mod` 安装工具链。

## 阻碍

无。

## 建议下一步

以修复提交的 SHA 跟踪新工作流，确认 13 个任务的状态。
