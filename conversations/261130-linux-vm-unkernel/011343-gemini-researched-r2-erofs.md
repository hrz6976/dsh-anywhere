# 交接记录 — 011343 · gemini · researched-r2-erofs

## 继承上下文

- 所属线程：`conversations/261130-linux-vm-unkernel/`
- 前置记录：
  - 见 `conversations/261130-linux-vm-unkernel/301821-gemini-synthesized-linux-architecture.md`（单核 `unkernel` UP + 零 COOP/COEP 总体架构共识）
  - 见 `conversations/261130-linux-vm-unkernel/011053-gemini-built-alpine-erofs.md`（初代单层 76.89 MiB `alpine.erofs` 构建器）
  - 见 `conversations/261130-linux-vm-unkernel/011135-gemini-completed-layer2-cloudflare-stack.md`（Layer 2 Cloudflare Worker + R2 `/distros/*` + Wisp Container）
- 并行工作区演进（当前未提交工作树已落地）：
  - `scripts/build-alpine-erofs.ts` 已升级为 `v2-layered` 双层构建：`alpine.erofs`（Core 层，`LABEL=kwroot`，约 9–11 MiB）+ `python-extra.erofs`（Python/PDF 增量层，`LABEL=dshpython`，`prefetch=0`，约 65 MiB），并在 `scripts/pack-dist.ts` 中额外暂存了单线程 `dist/distros/wasm/ffmpeg/*` 与 `dist/distros/wasm/libreoffice/*`（由独立按需销毁的 `office-worker.ts` / `ffmpeg-client.ts` 调用）。

## 本次会话完成的工作

- [x] **清理失控 `vendor/unkernel` 并检出受控 Submodule**：删除旧的浅克隆独立仓库（`6f3b27b`），按 `.gitmodules` 初始化并检出固定提交 `3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56`（`v0.3.0-261130-3ef745b`）；重置并重新应用完整 `patches/deepseek-harness.patch` 到 `vendor/deepseek-harness`（`841f76d3c5`）。
- [x] **安装构建依赖并完成全量构建验证**：通过 Homebrew 安装 `zig`（`0.17.1`）与 `pnpm`，执行 `npm ci`、上游 `pnpm run build:artifacts`、`npm run typecheck` 与 `npm run build` 全部通过。
- [x] **梳理单标签页多核调度与单线程 WASM 边界**：明确为何 `unkernel`、`ffmpeg`、`libreoffice` 均坚持单核 WASM（规避 `SharedArrayBuffer` 强制的 `COOP/COEP` 跨源隔离对 OAuth/预览 iframe 的破坏、规避 Emscripten `pthread` 嵌套 Worker 死锁、支持闲置 5s 直接 `worker.terminate()` 100% 回收线性内存防 iOS Jetsam OOM），同时通过 `Page + dsh-host + unkernel + office/ffmpeg Worker` 多独立 OS 线程 + `Transferable` 零拷贝实现组件间真多核并行。
- [x] **完成 Cloudflare R2 / Workers 计费核查与 EROFS / `HttpBase` 分片粒度诊断**：定位了当前 256 KiB 默认网络块、手动返回 `206` 导致边缘 CDN 零缓存、双倍请求计费、缺少 `--sort=tar --nofrag-first` 物理聚类排序以及 CI R2 部署漏传新分层产物的根因，并形成可执行的四步优化方案。

## 当前状态

| 文件 / 路径 | 当前状态与发现的问题 |
| --- | --- |
| `vendor/unkernel` | 已切换为受控 Git submodule，指向 `3ef745b6d1bbe3c0af1f96cb0ed5591bf7ea2d56` |
| `vendor/deepseek-harness` | 已完整应用最新 `patches/deepseek-harness.patch` 并完成 `pnpm run build:artifacts` |
| `src/edge/worker.js` (`serveR2Distro`) | 每次 `/distros/*` Range 请求都会触发 1 次 Worker 调用（Paid \$0.30/M，Free 100k/天上限）+ 1 次 R2 Class B（超出 10M 后 \$0.36/M）；且手动构造 `206 Partial Content` 被 Cloudflare 边缘缓存视为 **uncacheable**（跨用户 0 CDN 命中）；同时固定 URL 未带内容 Hash 却返回了 `immutable` |
| `src/worker/vm/boot.ts` | `alpine.erofs` 与 `python-extra.erofs` 均未显式传 `chunkSize`，沿用 `unkernel` `HttpBase` 默认 `256 KiB` 粒度 |
| `scripts/build-alpine-erofs.ts` | 已拆分为双层 EROFS（`-C131072` 压缩簇 + `--MZ --MZ-front`），但尚未对导出 tar 流按模块访问局部性排序，也未传 `--sort=tar --nofrag-first`，导致 `-Efragments` 将小文件尾部集中打入 65 MiB 镜像最末尾 `packed_inode`，引发跨偏移随机 Range 请求 |
| `scripts/pack-dist.ts` & `.github/workflows/ci.yml` | `dist/.assetsignore` 排除了整个 `distros/`，但 `ci.yml` 的 `deploy` 任务目前只上传了 `dist/distros/alpine.erofs`，漏掉了新增的 `python-extra.erofs` 与 `distros/wasm/**`；此外瘦身后的 `alpine.erofs`（~10 MiB）已小于 Workers `[assets]` 25 MiB 单文件上限 |

## 留给下一个 Agent 的待办任务

1. **调大 `HttpBase` 网络分片粒度（保留 EROFS `-C131072` 解压簇不变）**：
   - 修改 `src/worker/vm/boot.ts` 中 `createKernel` 的磁盘配置：保持 EROFS 镜像构建时的 `-C131072`（128 KiB 物理压缩簇，避免单核 WASM 解压放大），但将 `python-extra.erofs` 的 `HttpDiskSpec` 显式配置为 `chunkSize: 2 * 1024 * 1024`（`2 MiB`，或 `4 MiB`），将 Python 冷启动/导包时的 Range 请求次数压缩 8x–16x（R2 免公网流量费，仅按请求次数计费）。
   - 检查 `scripts/build-alpine-erofs.ts` 中开机自动挂载 `/run/dsh-python` 的逻辑：确保开机 `INIT_SCRIPT` 仅挂载并读取已在 `--MZ-front` 前置元数据区内的块，不在未运行 Python 的普通会话里触发额外的数据区 Range 读取。
2. **在 `scripts/build-alpine-erofs.ts` 中落地文件聚类排序与 `--sort=tar --nofrag-first`**：
   - 参考 `vendor/unkernel/guest/lib/image.sh`（第 222–243 行），在生成 `python-extra`（及 `core`）的 tar 流时按工作负载聚类重排文件顺序：
     - `core` 层：Boot Set（`/sbin/init`、`sh`、`musl`、`/usr/local/bin/dsh-fsd`、`bwrap`、`/etc/**`、terminfo）置顶，后接 `git` / `rg` / `curl` / `jq`；
     - `python-extra` 层：`python3 + libpython3*.so + stdlib` 连续置顶 → `numpy` → `pandas` → `matplotlib + seaborn` → `openpyxl + docx + pptx + pypdf` → `poppler-utils`。
   - 调用宿主 `mkfs.erofs` 时补齐 `--sort=tar --nofrag-first=<前置文件数>`，防止高频小文件尾巴落入镜像末尾的 `packed_inode`，使 `import numpy/pandas` 在物理偏移上连续分布并命中 `HttpBase` 的 `4 MiB` 顺序预读（`readAhead`）。
3. **重构 `distros/` 分发架构、内容 Hash 命名与 CI R2 同步（消除双倍计费与 CDN 漏缓存）**：
   - **Core 根镜像直出静态资源**：`alpine.erofs` 在 `v2-layered` 下仅 ~10 MiB（≤ 16 MiB，`HttpBase` 自动走单次流式 `GET 200` 整包拉取，且远低于 Workers `[assets]` 25 MiB 限制）。将其移出 R2（或保留在 `[assets]` 下并带上版本/Hash，例如 `/vm/alpine-core.<hash>.erofs`），即可享受 Cloudflare Workers Static Assets **免费无限请求 + Service Worker `Cache Storage` 整包离线缓存**。
   - **大体积按需产物走 R2 自定义域名（或整包边缘缓存）+ 内容 Hash 文件名**：将 `python-extra.<hash>.erofs` 与重型 `wasm/libreoffice/*`（及 `wasm/ffmpeg/*`，或同样将 <25 MiB 的 `ffmpeg-core.wasm` 放入 `[assets]`）文件名带上内容 Hash；优先绑定 **R2 Custom Domain**（如 `distros.dsh.1919114.xyz`，配置允许 `Range` 与暴露 `Content-Range, ETag, Accept-Ranges` 的 CORS 规则），彻底绕开 `src/edge/worker.js` 的 `serveR2Distro()`，实现 **0 Worker 请求计费 + Cloudflare 原生边缘 CDN Range Slicing 跨用户缓存**。
   - **修复 `.github/workflows/ci.yml` 部署脚本**：同步更新 `dist/.assetsignore` 与 `ci.yml` 的 `Upload distro EROFS to Cloudflare R2` 步骤，确保所有排除在 `[assets]` 之外的 R2 产物（`python-extra*.erofs` 及任何保留在 R2 的 `wasm/**`）在 `wrangler deploy` 前完整上传至 `dsh-browser-distros` 桶。
4. **添加 Range 请求次数基准断言**：
   - 在 Playwright 测试（如 `tests/vm-boot.spec.ts` / `tests/vm-runtime.spec.ts`）中拦截并统计 `/distros/*` 请求数与状态码，验证：① 纯 Shell 会话对 `python-extra` 请求数 ≤ 1（仅首块探测）；② `python3 -c "import numpy, pandas, openpyxl, docx"` 的总 Range 请求数从数十/上百次收敛至个位数到十余次以内。

## 关键决策

| 决策 | 依据 |
| --- | --- |
| 全栈坚持单核 WASM（`unkernel` UP + 单线程 `ffmpeg`/`libreoffice` 独立 Worker），不启用 `SharedArrayBuffer` | 避免全站强制 `COOP/COEP` 破坏 OAuth 弹窗与外部资源/沙箱预览，规避 Emscripten `pthread` 在嵌套 Worker 下的同步等待死锁，并保留 `worker.terminate()` 秒级归还数百 MB 线性内存的能力以防移动端 Jetsam OOM；多核并行通过多独立 `DedicatedWorker` 实现。 |
| 区分“解压粒度”与“网络粒度”：保持 EROFS `-C131072`（128 KiB），仅将 `HttpBase.chunkSize` 提升至 `2 MiB`–`4 MiB` | R2 出站流量 \$0、按请求次数收 Class B 费用（\$0.36/百万次），放大网络 `chunkSize` 可立砍 90%+ 请求数与 RTT；而保持 128 KiB EROFS 物理簇可避免 Linux 内核每次随机读 4 KB 页时在单核 WASM 中解压数 MB 数据的 CPU/内存浪费。 |
| 不依赖 Worker 手写 `206` 代理 R2，改用 `[assets]` 承载 <25 MiB 核心文件 + R2 Custom Domain 承载大体积分层镜像 | Worker 手动返回的 `206` 响应无法被 Cloudflare 边缘 CDN 缓存且同时消耗 Worker 与 R2 双份请求配额；小于 16 MiB 的 Core 镜像走 `[assets]` 免费且可进 SW 离线缓存，65 MiB Python 层走 R2 Custom Domain 可白嫖 Cloudflare 原生边缘 Range 切片缓存。 |

## 阻塞项

- **本机环境小提示**：本机 macOS 在后台更新了 Xcode，当前调用系统 `/usr/bin/git` 会弹出交互提示要求同意新版 Xcode 许可协议；在终端执行一次 `sudo xcodebuild -license accept`（或 `brew install git`）即可恢复 CLI `git` 命令无交互运行。
- **线上基础设施配置（上线前）**：若采用 R2 Custom Domain 方案，需在 Cloudflare 控制台为 `dsh-browser-distros` 桶绑定自定义子域名并配置 CORS 响应头规则。

## 建议下一步

先在本地修改 `scripts/build-alpine-erofs.ts` 与 `src/worker/vm/boot.ts`，落地 tar 文件按包聚类排序 + `--sort=tar --nofrag-first` 与 `chunkSize: 2 * 1024 * 1024`，并用 Playwright 对比优化前后冷启动及 `import pandas` 的实际 HTTP Range 请求次数，随后同步更新 R2 静态分发路径与 `.github/workflows/ci.yml`。
