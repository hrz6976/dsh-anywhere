# 交接记录 — 141314 · gpt · implemented-dsh-instances

## 继承的上下文

用户选择从 Anywhere 进入和管理已有的 `dsh web`，登录、配对、设备授权由上游实例处理。仓库锁定 DeepSeek Harness `bb6cdc382`（0.3.0-rc.1）。保留现有 SSH 工作区和本地 Worker 的运行方式。

## 本次完成

- [x] 在首次登录页、侧栏和设置 → 主机加入同一套实例管理界面。允许不配置本地 API Key 直接使用远端。
- [x] 支持根地址、带 token 的登录链接和一次性二维码链接。图片由本地 `qr` 解码，用户确认后才打开或复制。编辑地址清除凭据。
- [x] 支持临时访问、按规范地址去重、收藏、编辑、复制干净地址和确认移除。跨标签页同步，重置本地数据清除收藏。
- [x] 补充 README、地址解析单测和浏览器用例。复用现有 OPFS 持久化测试环境。

## 当前状态

| 文件 | 变化 |
| --- | --- |
| `plugins/browser-workspace/src/instances.tsx`、`client.tsx` | 管理窗口、二维码导入、侧栏和主机设置入口 |
| `patches/deepseek-harness.patch` | 在 SignInDialog 增加可选的浏览器组件挂载点 |
| `src/shared/dsh-instances.ts`、`src/page/bootstrap.ts` | 地址验证、持久化读取和清理 |
| `package*.json`、`tsdown.config.ts` | 打包二维码解码器及许可证 |
| `tests/instances.spec.ts`、`tests/unit/dsh-instances.test.ts`、`tests/browser-fixture.ts`、`tests/e2e.spec.ts` | 覆盖凭据分离、重开、剪贴板、管理、隔离和移动端 |

原工作区的 vendor 有其他变动。用隔离副本按 gitlink 构建，上游 9 个构建步骤、`npm run build`、`npm run typecheck`、新组件单独类型检查通过。本地包标识 `b28bf2544d21`。109 项单测、6 项 Cloudflare 用例通过。Chrome 和 WebKit 的实例用例共 7 项通过，另验证了启动、PWA 更新和 3 项 SSH 交互。

用上游真实 CLI 和隔离配置测试。HTTP 与 HTTPS 公布地址都完成登录链接、申请配对、核码批准、收藏重开、从设备管理退出另一台设备、重新要求登录以及实际二维码图片登录。HTTPS 测试以隔离剪贴板取到链接并用新页直接导航模拟地址栏。另测同主机不同端口直开成功，纯回环公布地址下上游隐藏生成二维码入口。

## 关键决策

- 上游 `@deepseek-ai/dsh-client-remote-connection` 依赖目标 WebServer 的登录路由、设备凭据和 owner 权限。浏览器 Worker 继续关闭本机服务端插件，直接在目标站点使用原生页面和 WebSocket。浏览器需能访问该地址，不经过 Anywhere 的 Wisp、SSH 或内置组网。
- 上游 `api-request-trust.ts` 拒绝明确的跨站请求。HTTPS 实测跨站直开会返回 403，刷新仍可能被拒绝。HTTP 也可能因 Strict Cookie 回到登录页。不同协议或主机时首选复制到新标签页地址栏，保留新标签页直开。只有明确选择复制登录链接才将凭据写入剪贴板。
- 收藏只保留名称和干净的根地址。移除收藏与撤销登录是两个操作。授权和设备管理均在目标实例的「设置 → 远程连接」。

## 限制与待办

未用真实手机硬件或用户的私人实例测试。发布由 main 的 CI 打包、上传和部署，结果以对应 Actions 运行记录为准。

## 建议下一步

升级上游时复查 `packages/client/connection/src/api-request-trust.ts` 和 `packages/client/remote-connection/src/login-page.ts`，确认能否简化跨站入口。
