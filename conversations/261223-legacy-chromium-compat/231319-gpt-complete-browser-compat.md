# 交接记录 — 231319 · gpt · complete-browser-compat

## 继承的上下文

见 `conversations/261223-legacy-chromium-compat/231318-gpt-refactored-jspi-check.md`。用户要求优先自动兼容，确需开关时展示图形界面指引，允许用户选择「仅聊天」。已保存的模式偏好保持原样。

## 本次完成的工作

- [x] 分离浏览器能力检测、启动决策和中英文弹窗。通过检测后直接启动。
- [x] Chromium 126–136 缺少 JSPI 时，用「浏览器过旧」提示并提供 Chrome 或 Edge 实验选项地址。更早的内核给出升级建议。
- [x] 在「重新检测」旁提供「仅聊天」。保留选择，每次启动静默探测。缺少存储等基本能力时继续拦截。
- [x] 在页面和宿主 Worker 中按需补齐 URL 解析和流式响应迭代能力。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `src/page/browser-compatibility.ts`、`src/page/bootstrap.ts`、`src/page/boot-screen.html` | 复用启动弹窗，等待用户选择后再初始化宿主。 |
| `src/shared/ambient.d.ts`、`src/shared/polyfills.ts`、`package*.json` | 使用 unkernel 探测、core-js 和 @sec-ant/readable-stream。 |
| `tests/browser-compatibility.spec.ts`、`tests/e2e.spec.ts`、`README.md` | 覆盖兼容性引导、聊天和刷新恢复，记录操作方法。 |

- 使用模拟模型响应，Chrome 116、125、126、132 均在未开实验选项时完成两轮聊天及历史恢复。Chrome 116 和 126 另用本地 HTTP 接口复测。Chrome 和 WebKit 回归共 17 项通过。
- 在仅包含本任务改动的隔离副本中，`npm ci`、`npm run typecheck`、`npm run prebuilds:check`、`npm run build` 及 21 项相关单测通过。共享上游构建时将 `DSH_REPO_ROOT` 设为真实路径，避免仅用软链接构建时插件启动超时。
- 该副本通过 Chrome 126 无开关聊天及开启 JSPI 后的 10 项测试。同一临时配置中选择「仅聊天」后重启、在图形界面开启 JSPI 后再重启并刷新，均未再显示弹窗。Linux 执行 `uname -sm` 返回 `Linux aarch64`。

## 待办

本次功能已验证。未使用真实模型密钥，未实测具体企业浏览器发行版。

## 关键决策

只保存用户接受聊天降级的选择。每次加载都重新探测真实能力，避免升级后仍困在降级路径。浏览器版本只决定提示内容。

## 阻塞项

本次提交无阻塞。工作区原有的未跟踪文件 `tests/unit/remote-transport.test.ts` 引用缺失模块，未纳入提交。

## 建议下一步

更新内核或上游依赖时，复跑 Chrome 126 默认配置聊天及单独开启 JSPI 的沙箱用例。
