# 交接记录 — 011742 · gemini · unified-wisp-fetch

## 继承上下文

- 线程目录：`conversations/261130-linux-vm-unkernel/`
- 前序记录：
  - 见 `conversations/261130-linux-vm-unkernel/011135-gemini-completed-layer2-cloudflare-stack.md`
  - 见 `conversations/261130-linux-vm-unkernel/011653-gemini-deployed-wisp-and-r2-cdn.md`
  - 基线提交：`2470152`（`feat(office): bundle metric-compatible Office and CJK fonts with VCL/Fontconfig aliases`）

## 本次完成的工作

- [x] **实现宿主机 Worker 直连优先 + Wisp (`epoxy-tls`) 自动兜底网络栈（`src/worker/wisp-fetch.ts`）**：
  - 引入单线程（零 `SharedArrayBuffer` 依赖，兼容 `crossOriginIsolated === false` 与 iOS WebKit）的 `@mercuryworkshop/epoxy-tls/minimal-epoxy`（`dist/vm/epoxy.wasm`，原始大小 ~804 KB、Brotli ~310 KB，按需懒加载）。
  - 同源请求、非 `http(s):` 请求、以及本机/RFC1918/链路本地私网地址（如本机开启 CORS 的 Ollama）严格保持原生 `nativeFetch` 直连，绝不转发至远端 Wisp。
  - 跨源请求默认先尝试 `nativeFetch` 直连并缓存可达的 `'direct'` Origin；遇到 CORS 拦截或客户端直连失败抛出 `TypeError`（以及 `redirect: 'manual'` 返回 `opaqueredirect`）时，自动懒加载 `epoxy.wasm` 通过 Wisp v1 WebSocket 发起端到端 TLS 请求，并将可达 Origin 缓存为 `'wisp'`（后续请求零二次试错）；`https://platform.deepseek.com` 与 `https://harness.deepseek.com` 预置为 `'wisp'`。
  - 完整对齐 Fetch 规范细节：支持 POST 请求体克隆重放、SSE 流式读取与中途 `AbortSignal` 立即取消、`redirect: 'follow' | 'manual' | 'error'` 语义，以及 WebSocket 空闲断连自动重连。
- [x] **移除旧版手动 CORS 代理体系并自动解锁 `web-fetch-http` 与远程 MCP**：
  - 删除 `src/worker/cors-proxy.ts` 及控制通道上的 `getCorsProxy` / `setCorsProxy`。
  - 回退 `vendor/deepseek-harness/packages/client/ui-settings-models` 中的手动复选框补丁并重生成 `patches/deepseek-harness.patch`（上游补丁从 413 行缩减至 221 行）。
  - 在 `src/worker/node-patches.ts` 将 `undici` 桥接至宿主机自适应 `globalThis.fetch`，并移除 `scripts/pack-dist.ts` 对 `web.fetchProvider` 的强制覆盖，使内置免费的本地网页抓取提供方 `@deepseek-ai/dsh-web-fetch-http`（`http`）及任意远程 HTTP/SSE MCP Server 开箱即用。
- [x] **在「设置 → 常规 → 网络」中新增自定义 Wisp 代理地址设置（`plugins/browser-workspace/src/client.tsx`）**：
  - 通过上游原生 `settings.general.group` 插槽注册「网络 / Network」分组（零上游代码侵入），允许用户配置自定义 Wisp v1 服务器地址（自动将 `http(s)://` 规整为 `ws(s)://` 并补齐末尾 `/`），持久化于 `/dsh/home/network.json`（自动镜像至 OPFS），保存或恢复默认后对宿主机 `fetch` 与 Linux VM 立即热生效。
- [x] **彻底收敛边缘侧 Worker 与 Linux VM 路由（`src/edge/worker.js`、`src/worker/vm/boot.ts`）**：
  - 删除 `src/edge/worker.js` 中遗留的 `/_relay/fetch`、`/_relay/platform/*`、`/_relay/harness/*`、`/_relay/pkg/*` 全部明文 HTTP 代理与请求头清洗代码；边缘侧仅保留唯一 `/_relay/wisp/` WebSocket 隧道入口，不再接触任何明文凭证。
  - `src/worker/vm/boot.ts` 中 `fetchRoutes` 仅保留原生带 `Access-Control-Allow-Origin: *` 的直连源（`registry.npmjs.org`、`pypi.org`），其余流量走当前生效的 Wisp 代理地址。
- [x] **全量验证与原子提交 + 生产部署**：
  - `npm run typecheck`：通过
  - `npm run test:unit`：4 个测试文件共 11 项测试全部通过（含新增 `tests/unit/wisp-fetch.test.ts`）
  - `npm run test:cloudflare`：2 个测试文件共 7 项测试全部通过（验证移除的旧 HTTP relay 路由均返回 `404`）
  - `npx playwright test tests/e2e.spec.ts --project chrome --grep "wispAutoFallback|settings|turn"`：全部通过（验证自定义 Wisp 设置保存/恢复、模型推理与 `web_fetch` 自动回退、以及 Origin 缓存命中）
  - 创建原子提交 `39f102c` 与 `780ab3d`，并执行生产环境打包与 `wrangler deploy` 部署。

## 当前状态

| 文件 | 变更说明 |
| --- | --- |
| `src/worker/wisp-fetch.ts`、`src/shared/protocol.ts` | 直连优先 + `epoxy-tls` (Wisp) 自适应 `fetch`、自定义 Wisp URL 校验与 `/dsh/home/network.json` 持久化 |
| `plugins/browser-workspace/src/client.tsx`、`src/page/control.ts`、`src/worker/main.ts` | 「设置 → 常规 → 网络」自定义 Wisp 代理服务器 UI 及热切换控制通道接口 |
| `src/worker/account-bridge.ts`、`src/worker/node-patches.ts`、`scripts/pack-dist.ts`、`tsdown.config.ts` | 移除 HTTP relay 重写、接入 `undici` → 自适应 `fetch`、打包 `dist/vm/epoxy.wasm` 并内联 `data:` 模块辅助函数 |
| `src/worker/cors-proxy.ts`、`patches/deepseek-harness.patch` | 删除手动 CORS 代理状态模块及约 190 行上游 UI 补丁 |
| `src/edge/worker.js`、`src/worker/vm/boot.ts` | 移除 `/_relay/{fetch,platform,harness,pkg}`，仅保留 `/_relay/wisp/` 与直连 CORS `fetchRoutes` |
| `tests/unit/wisp-fetch.test.ts`、`tests/cloudflare/worker.test.ts`、`tests/e2e.spec.ts`、`tests/vm-net.spec.ts`、`vitest.config.ts` | 新增自适应 Wisp 单元集成测试与浏览器自动回退 E2E 测试，更新 Cloudflare 与 VM 网络断言 |

## 留给下一个 Agent 的待办任务

1. 如后续公网流量扩大、需要防滥用加固，只需针对唯一的 `/_relay/wisp/` WebSocket 升级入口增加无感 Turnstile + 短期签名 Cookie 校验及速率限制（不再需要维护 `/_relay/fetch` 等多入口鉴权）。
2. 如需让 `cdn.dsh.1919114.xyz` 上的 `.erofs` / `.wasm` 非标准后缀享受 Cloudflare CDN 边缘缓存命中（`cf-cache-status: HIT`），参考 `011653-gemini-deployed-wisp-and-r2-cdn.md` 在 Cloudflare Dashboard 添加一条 `Cache Rules`（Eligible for cache）。

## 关键决策

| 决策 | 原因 |
| --- | --- |
| 用客户端 `@mercuryworkshop/epoxy-tls/minimal-epoxy` over Wisp 替代边缘 `/_relay/{fetch,platform,harness,pkg}` | 边缘侧收敛至单一 `/_relay/wisp/` TCP 隧道，API Key 与 OAuth 凭证全程端到端 TLS 加密，彻底规避 Cloudflare Workers `fetch()` 同域/CF-IP 拦截限制与开放 HTTP 代理风险，同时将上游补丁削减近半。 |
| 本机与内网地址（`localhost`/`127.0.0.1`/RFC1918）永不回退至 Wisp | 本机服务（如本地 Ollama）仅在用户浏览器侧可达，直连失败时转发至远端代理既无意义也会触发 Wisp SSRF 拦截。 |
| 通过 `browser-workspace` 插件向 `settings.general.group` 注入「网络」分组承载自定义 Wisp URL | 复用上游既有插槽契约，实现原生视觉一致的设置项且保持对 `vendor/deepseek-harness` 零额外补丁。 |

## 阻塞项

- （无）

## 建议下一步

在真实生产页面 `https://dsh.1919114.xyz/` 验证 DeepSeek 账号登录、自定义无 CORS 模型提供商推理、`web_fetch` 工具抓取及自定义 Wisp 代理切换体验。
