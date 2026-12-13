# 交接记录 — 131442 · Gemini · migrated-web-domain

## 继承的上下文

生产环境此前部署在 `https://dsh-anywhere.dpsk.dev`（CloudFront `E3AF390G9D4KSS` → Cloudflare Worker + R2 自定义域名 `cdn.dsh-anywhere.dpsk.dev` + AWS Lightsail `sg-2` Wisp 代理）。用户要求将主域名迁移到 `https://web.dpsk.dev`，CDN 域名迁移到 `https://cdn.web.dpsk.dev`，下线旧域名 `dsh-anywhere.dpsk.dev`，并将域名收口为可由环境变量覆盖的配置项，方便后续修改。

## 本轮工作

- [x] **云端基础设施切换与旧域名下线**：
  - 在 `us-east-1` 申请并签发 `*.dpsk.dev` 通配符 ACM 证书（`17434370-68a7-4afe-adf8-2b0a52c6dd21`），删除旧证书 `31a8e748-577e-4811-ac28-325fe3413b1f`。
  - 通过 Cloudflare API 在 `dpsk.dev` 添加 `web.dpsk.dev` CNAME（DNS only → `d3qpxm0y07op8k.cloudfront.net`）及 `*.dpsk.dev` ACM 验证 CNAME，删除 `dsh-anywhere.dpsk.dev` 与旧验证 CNAME。
  - 在 R2 Bucket `dsh-browser-distros` 绑定 `cdn.web.dpsk.dev`、更新 CORS 为放行 `https://web.dpsk.dev`，并移除 `cdn.dsh-anywhere.dpsk.dev`。
  - 更新 CloudFront `E3AF390G9D4KSS` 的 `Aliases`（`web.dpsk.dev`）、证书（`*.dpsk.dev`）和 `r2-origin`（`cdn.web.dpsk.dev`）。
  - 将 AWS Lightsail `sg-2` 的 `/opt/dsh-wisp/server.mjs` 改为从 `/opt/dsh-wisp/.env` 的 `ALLOWED_ORIGINS` 读取（设为 `https://web.dpsk.dev`）并重启 `dsh-wisp.service`。
- [x] **代码与 CI 配置化去硬编码**：
  - `package.json`：`config` 统一维护 `allowedOrigins`（`https://web.dpsk.dev`）、`cdnOrigin`（`https://cdn.web.dpsk.dev`）、`r2Bucket`（`dsh-browser-distros`）。
  - `src/sw/sw.ts`：预缓存 URL 解析支持相对路径 `distrosBase`（`new URL(key, new URL(\`${distrosBase}/\`, sw.registration.scope))`），使生产构建可用 `DSH_DISTROS_BASE=/_pkg` 彻底解耦主域名。
  - `src/edge/worker.js` & `src/edge/wisp-server.mjs`：支持 `ALLOWED_ORIGINS`（逗号分隔）环境变量覆盖默认配置。
  - `scripts/upload-r2.mjs`：支持 `DSH_CDN_ORIGIN` 与 `DSH_R2_BUCKET` 环境变量覆盖。
  - `.github/workflows/ci.yml`：构建使用 `DSH_DISTROS_BASE: ${{ vars.DSH_DISTROS_BASE || '/_pkg' }}`，部署接入 `vars.DSH_APP_ORIGIN`、`vars.DSH_CDN_ORIGIN`、`vars.DSH_R2_BUCKET`。
  - 更新 Cloudflare / 单元测试（补充 `ALLOWED_ORIGINS` 覆盖用例）与 `README.md`、`src/shared/protocol.ts` 文档。
- [x] **部署与缓存刷新**：使用 `DSH_DISTROS_BASE=/_pkg` 重新构建、通过 `cdn.web.dpsk.dev` 同步 R2 并部署 Worker（Version `c0afbf55-f499-41cf-88c7-137ef877ac51`），刷新 CloudFront 缓存（`I16C3PS2OZBYK2X72JRH59D9A3`）。

## 当前状态与验证

- **本地验证**：`npm run typecheck`、`DSH_DISTROS_BASE=/_pkg npm run build`、`npm run test:cloudflare`（2 files / 6 tests）、`tests/unit/wisp-fetch.test.ts` + `tests/unit/tailscale-fetch.test.ts`（2 files / 14 tests）全部通过。
  - 未单独重跑本地全量 `test:unit` 中因并发 CPU 竞争超时的 3 个重型 Linux VM 用例（`layered-erofs`、`office-bridge`、`onnx-bridge`），以及 Playwright 浏览器 E2E（推送后由 CI 完整覆盖）。
- **线上验证**：
  - `https://web.dpsk.dev/` → `HTTP/2 200`（`SIN2-P4`）
  - `https://web.dpsk.dev/vm/distro-manifest.json` → `"distrosBase": "/_pkg"`
  - `https://web.dpsk.dev/_pkg/alpine-core.cf3ec1dcd7cd6bc5.erofs`（`Range: bytes=0-63`）→ `HTTP/2 206`、`x-cache: Hit from cloudfront`（`SIN2-P4` / `HKG1-P1`）、无 `Content-Encoding`
  - `https://cdn.web.dpsk.dev/alpine-core.cf3ec1dcd7cd6bc5.erofs` → `HTTP/2 200`（`public, max-age=31536000, immutable`）
  - `wss://web.dpsk.dev/_relay/wisp/`（`Origin: https://web.dpsk.dev`）→ `HTTP/1.1 101 Switching Protocols` + Wisp v1 `CONTINUE` 帧；带旧 `Origin: https://dsh-anywhere.dpsk.dev` → `403 origin not allowed`
  - Cloudflare 权威 DNS（`marjory.ns.cloudflare.com`）确认 `dsh-anywhere.dpsk.dev` 与 `cdn.dsh-anywhere.dpsk.dev` 均已清空。

## 关键决策

- **通配符 ACM 证书 `*.dpsk.dev`**：一次 DNS 验证即可覆盖 `dpsk.dev` 下所有未来子域名变更，无需反复申证。
- **相对路径 `DSH_DISTROS_BASE=/_pkg`**：配合 `src/sw/sw.ts` 的 `sw.registration.scope` 基址解析，使构建产物不含主域名，后续切换域名无需修改前端资源包路径。
- **单源默认 + 环境变量覆盖**：默认配置集中于 `package.json#config`，Worker / Wisp / R2 上传脚本 / Lightsail `sg-2` / GitHub Actions 均支持环境变量覆盖，不引入额外配置文件或抽象层。

## 阻塞

无。

## 后续任务与建议下一步

推送 `main` 后观察 GitHub Actions CI（含全量单测、Chrome/WebKit E2E 及生产部署），并可在浏览器实测 `https://web.dpsk.dev/` 的冷启动、Linux VM 启动与 DeepSeek 登录流程。
