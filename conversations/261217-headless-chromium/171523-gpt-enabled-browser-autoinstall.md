# 交接记录 — 171523 · gpt · enabled-browser-autoinstall

## 已有背景

`fe12134` 已将两种 JavaScript 驱动、Playwright Python 绑定和 CLI 纳入同一个 Chromium 组件。用户要求保留 Puppeteer，并让常规导入和命令自动安装。

## 本次完成

- [x] 复现 Python、ESM、CommonJS 未触发下载以及 `chromium` 命令缺失。
- [x] 在 Python 首次导入和 Node 入口脚本启动时调用现有组件安装流程。为 `chromium` 提供与 `chromium-headless-shell` 共用的命令入口。
- [x] 在独立的 Chrome 临时配置中逐项验证冷启动。Python Playwright、JS Playwright、JS Puppeteer、`chromium`、`chromium-headless-shell`、`puppeteer`、`playwright`、`playwright-cli` 均只请求一次 Chromium 归档并成功退出。重复调用不再下载。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `src/worker/modules/chromium/index.ts` | 安装 Python 导入入口、Node 脚本检测和命令入口 |
| `src/worker/vm/package-install.ts` | 调用 TypeScript 扫描字面量导入，复用组件校验、安装和进度通知 |
| `tests/unit/chromium.test.ts`、`tests/vm-wasm-bridges.spec.ts` | 覆盖注释、字符串、模块导入、标准输入、安装去重和页面操作 |
| `README.md` | 记录自动安装和显式预加载的适用范围 |

应用构建、预构建校验、15 项相关单元测试及 3 项 Chrome 端到端测试均通过。沙箱内三种入口操作同一台本地 HTTP 服务器，返回 42 且截图字节相同。

## 关键决策

在运行脚本前扫描入口文件，避免在脚本执行一半时重跑并重复写入。间接依赖和计算出的模块名仍可用 `node --import playwright` 或 `node --import puppeteer`。CLI 每次使用独立会话。

## 阻碍及待核实

本地原有未跟踪的 `tests/unit/remote-transport.test.ts` 依赖缺失，排除它后 186 个文件通过类型检查。未在 iOS 真机运行本次测试。

## 建议下一步

推送后按提交 SHA 跟踪 GitHub Actions，确认 CI 和部署结果。
