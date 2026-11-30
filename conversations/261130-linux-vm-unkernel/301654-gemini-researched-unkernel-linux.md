# 交接记录 — 301654 · gemini · researched-unkernel-linux

## 继承上下文

- 新建主题目录：`conversations/261130-linux-vm-unkernel/`（此前 `conversations/` 中无与浏览器端 Linux 虚拟机相关的会话记录）。
- 从 `main`（`59cf8ee`）新建并切换至开发分支 `linux`，用于后续团队讨论与推进 `dsh-browser` 的真实 Linux 虚拟机支持。
- 遵循 `AGENTS.md` 核心原则：最小化对 `vendor/deepseek-harness` 的上游补丁、按层渐进演进、优先复用现有成熟依赖、不做投机性抽象。

## 本次会话完成的工作

- [x] 将上游项目 `https://github.com/pithings/unkernel` 浅克隆至本地 `vendor/unkernel/`（commit `6f3b27b94da3ed3b5012df40a06403394717762c`，对应 npm 包 `unkernel@0.3.0-261129-61519ce`），用于源码级调研。
- [x] 完整核查 `unkernel` 架构与核心源码：
  - 浏览器兼容检测：`vendor/unkernel/js/core/support.ts`
  - 网络栈与代理：`vendor/unkernel/js/core/net-wisp.ts`、`net-fetch.ts`、`net-tunnel.ts`、`devices.ts`、`web/src/net.ts`
  - 宿主机文件系统挂载（9P2000.L over vsock）：`vendor/unkernel/js/core/fs.ts`、`9p.ts`、`mounts.ts`
  - 进程与 PTY 执行（`kwtty` over vsock）：`vendor/unkernel/js/core/tty.ts`
  - 持久化存储（OPFS / IndexedDB ext4 `/data` 盘）与整机快照挂起/恢复：`vendor/unkernel/js/web/disk.ts`、`core/snapshot.ts`、`web/src/autosuspend.ts`
  - Worker 模式与多核 SMP：`vendor/unkernel/js/core/worker-host.ts`、`worker-serve.ts`、`js/web/worker.ts`、`js/web/cpu.ts`
  - 内核配置与路线图/已知限制：`vendor/unkernel/kernel/patches/linux/wasm-add-kw_defconfig.patch`、`vendor/unkernel/.agents/status.md`、`vendor/unkernel/guest/README.md`
  - 端口预览机制：`vendor/unkernel/web/src/ports.ts`、`web/src/preview.ts`
- [x] 核查 npm registry 产物与体积（`unkernel@0.3.0-261129-61519ce` tarball 解包总计 18.7 MB，核心 `dist/unkernel.wasm` 为 13.48 MB）。
- [x] 结合 `dsh-browser` 现有扩展点（`src/worker/main.ts`、`src/worker/shell/child-process.ts`、`src/worker/shell/runner.ts`、`src/worker/shell/sandbox-fs.ts`、`src/worker/pty.ts`、`src/worker/opfs-mirror.ts`、`src/page/bootstrap.ts`、`src/page/account-bridge.ts`、`src/sw/sw.ts`、`src/edge/worker.js`、`wrangler.toml`）完成可行性、风险与分层路线评估。
- [x] 创建新分支 `linux` 并写入本交接文档。

---

## 核心调研发现（供团队讨论）

### 1. 总体结论

**完全可行，且与 `dsh-browser` 现有架构高度契合。**

- `unkernel` 将真实的 **Linux 7.3.4 内核**编译为单个 WebAssembly 模块（`unkernel.wasm`，13.48 MB，含真实 MMU、ext4、overlayfs、TCP/IP、9p、vsock），仅通过 Zig 实现的 `kwemu` + 运行时 Wasm JIT 模拟 **aarch64** 用户态，可直接运行官方未修改的 **Alpine / Debian** 软件包。
- 启动到 shell 不到 1 秒，`fork`/syscall 接近原生性能（~60 µs / ~170 ns），远强于 v86 / QEMU-wasm。
- `dsh-browser` 已将上游 DeepSeek Harness 的全部子进程和终端收口在 `src/worker/shell/child-process.ts` 与 `src/worker/pty.ts`，接入 `unkernel` **无需新增任何 `vendor/deepseek-harness` 上游补丁**。

### 2. 架构对接点一览

| 维度 | `dsh-browser` 现状 | 接入 `unkernel` 后的设计 |
|---|---|---|
| **Agent `bash` / 子进程** | `src/worker/shell/child-process.ts` → `just-bash` + 自定义 `git`/`python`/`rg`/`zip`/`pdftotext` | 通过 `kwtty`（vsock port 1022）调用 `vm.spawn(file, args, { pty: false })` / `vm.exec()`，获得真 Linux 进程与完整原生工具链 |
| **终端面板 (`node-pty`)** | `src/worker/pty.ts` 行缓冲模拟（不支持交互程序/方向键/TUI） | 映射到 `vm.spawn(undefined, [], { cols, rows })`，支持完整 PTY、SIGWINCH、`vim`/`htop`/REPL/信号 |
| **VFS 文件系统互通** | Host Worker 持有 `MemoryVfs`，由 `opfs-mirror.ts` 镜像到 OPFS (`dsh-vfs-v1`) | 实现轻量 `Vfs9pFs`（满足 `unkernel` 的 `Fs` 接口），通过 **9P2000.L over vsock** 挂载到 VM 内；`worker: true` 模式下 9p server 直接跑在宿主线程，VM 写入实时回写 `MemoryVfs` → OPFS → Files 面板可见，宿主修改 1 秒内对 VM 可见（`metatimeout=1000`） |
| **“常驻”与持久化** | 仅持久化 `/dsh/home` 与 `/dsh/workspace` | ① **标签页内真常驻**：独立 Worker 持续运行，多终端与 Agent 共享同一运行中 VM，后台进程/服务不销毁；② **跨刷新持久化**：OPFS 后端的 ext4 `/data` 盘（`backend: "opfs"`）+ overlayfs 保存已装软件与系统改动；③ **切后台/恢复准常驻**：`vm.snapshot({ commit, hold })` + `autosuspend` 支持整机内存快照（约 28–54 MiB）与可分离 PTY 会话恢复；④ **物理边界**：关闭整个浏览器后受 Web 平台限制无法真后台运行 |
| **Dev Server 预览（附加价值）** | 无 | `vm.fetch()` / `vm.connect(port)` over vsock 直连 guest `127.0.0.1:<port>`，配合 `src/sw/sw.ts` 可在浏览器内直接预览 VM 中启动的 Web 服务 |

### 3. 五大关键约束与工程取舍

#### (1) 外网连通方案（最大架构决策点）

浏览器无法直接建立裸 TCP/UDP 连接。Guest 内的 HTTPS/SSH/git/pip/npm 在 Linux 内做端到端 TLS，无法仅靠 `dsh-browser` 现有的 `/_relay/fetch` HTTP 代理（`unkernel` 的 `fetchRoutes` 仅拦截明文 HTTP 80 端口）。同时 `unkernel.dev` 的官方节点 `wss://wisp.unkernel.dev:6680/` 校验 Origin，**外部域名不可直接复用**。

| 方案 | 机制 | 优点 | 缺点 / 硬限制 |
|---|---|---|---|
| **A. 独立轻量 Wisp 代理（推荐）** | 低配 VPS / Fly.io / Cloudflare Containers 运行开源 Wisp Server（如 `wisp-server-node` / `epoxy`） | 完整外网 TCP（含所有 CF CDN 站点如 `registry.npmjs.org`）+ 可选 UDP；无 100s WS 空闲强断 | 需维护一个轻量代理节点；必须实施 Origin 校验 + 鉴权/限速 + 禁连私网/回环 IP 防 SSRF |
| **B. 复用 Cloudflare Workers 跑 Wisp** | `src/edge/worker.js` 用 `WebSocketPair` + `cloudflare:sockets` (`connect()`) 暴露 `/_relay/wisp` | 零额外服务器、同域部署 | **致命限制**：① **Cloudflare 禁止 `connect()` 连接 Cloudflare 自身 IP**，导致 `registry.npmjs.org` 等大量 CF 代理站点全部报错无法连接（GitHub/PyPI/Alpine/Debian 走 Fastly 可通）；② CF 边缘 WS 空闲 100s 断连需心跳；③ 6 并发握手限制、禁 25 端口、仍需防滥用鉴权 |
| **C. 内置 Tailscale Exit Node** | 直接使用 `unkernel` SDK 内置的纯 JS Tailscale 客户端（WireGuard over DERP WebSocket，无需 UDP/宿主机客户端） | 零代理运维成本；支持完整 TCP + UDP + 内网穿透 + 外部入站连接 VM | 依赖用户自备 Tailscale / Headscale 账号及 Exit Node，非零配置开箱即用 |
| **D. 混合架构（最务实）** | 默认接独立轻量 Wisp（或允许 Settings 自定义 `wss://` Wisp 地址）+ `fetchRoutes` 分流大流量只读 HTTP 软件源降低 Wisp 流量 + 可选开启 Tailscale | 兼顾开箱即用、带宽成本与高阶私有网络场景 | 需在 `plugins/browser-workspace` 中增加少量网络配置项 |

> Wisp 协议固有小限制：不支持 TCP 半关闭（`shutdown(SHUT_WR)`）；不带原生 DNS（默认分配 `198.18.0.0/15` 占位 IP 由服务端解析，如需真实 IP 可给 `wispBackend(url, { lookup })` 接 DoH 解析器）。

#### (2) Worker 线程拓扑与 COOP/COEP 取舍

- **不可 inline 运行在 `dsh-host` Worker 内**：高负载时每 20ms 才让出事件循环，长 syscall 会卡死 Cordis RPC 与流式对话。
- **推荐拓扑**：由 `src/page/bootstrap.ts` 创建独立兄弟 Worker（`unkernel-worker`），通过 `MessageChannel` 与 `dsh-host` Worker 直连，避免嵌套 Worker 在部分 WebKit 环境下的兼容风险，也避免主线程中转数据。
- **单核 vs SMP 多核**：
  - **单核独立 Worker（`cpus: 1`）**：**完全不需要 `COOP/COEP`**，OPFS 持久化盘可用，**不破坏**现有 DeepSeek OAuth 登录弹窗（`src/page/account-bridge.ts`）与外部 CDN 加载。
  - **多核 SMP（`cpus: 2~4`）**：需 `COOP: same-origin` + `COEP: require-corp`（或 `credentialless`）开启 `SharedArrayBuffer`，可能影响弹窗与第三方资源加载。**建议一期采用单核独立 Worker，二期再评估 `COEP: credentialless` 开启 SMP。**

#### (3) 安全沙箱（`landlock-run`）与凭证隔离

- 已核查 `vendor/unkernel/kernel/patches/linux/wasm-add-kw_defconfig.patch`：**默认内核未开启 `CONFIG_SECURITY_LANDLOCK`**。
- **严禁将整个 `/dsh/home`（包含 `.credentials.yaml`、`cordis.patch.yml` 等凭证/配置）直接暴露给 VM**。
- 推荐策略：9p 仅导出工作区目录（如 `/dsh/home/workspaces`）或显式黑名单过滤敏感文件；对于未授权路径，9p `Fs` 层直接抛出 `FsError('EACCES')` 对齐上游权限提示语义。需注意单个 9p 挂载点在 VM 内为全局视图，无法按并发进程 PID 区分不同 `landlock-run` grants，建议明确将 VM 自身作为沙箱边界。

#### (4) 发行版镜像、体积与 Cloudflare Assets 限制

- Cloudflare Workers `[assets]` 单文件限制为 **25 MiB**：
  - `unkernel.wasm`（**13.48 MB**，压缩后约 4–5 MB）与 `alpine.erofs`（**~4.3 MB**）均低于上限，可直接随 `dist/` 部署。
  - `debian.erofs`（**~57 MB**）超过 25 MiB 限制；若需完整 glibc 生态（预编译 Python wheels、官方 Node/uv/Rust 二进制等），需托管到 **Cloudflare R2** 或支持 **HTTP Range** 的对象存储（`unkernel` 按需 Range 懒加载，首屏只拉预取区）。
- `unkernel.wasm` 与 `.erofs` **不得**进入 `src/sw/sw.ts` 的首屏 Workbox precache 清单，必须按需/后台懒加载，避免拖慢现有首屏冷启动。

#### (5) 浏览器兼容、性能、稳定性与许可证

- **JSPI 门槛**：需 `Chrome/Edge 137+`、`Firefox 153+`、`Safari 27+ / iOS 27+`。启动前用 `checkSupport()` 检测，不支持的环境自动降级回现有 `just-bash`。
- **性能与移动端内存**：纯计算（如大型 `npm install`、C++/Rust 重度编译）显著慢于原生；日常脚本、`git`、`curl`、`python3`、轻量构建与测试完全可用。移动端建议默认 `256 MiB` 内存并启用 `autosuspend`；注意 `vendor/unkernel/.agents/status.md` 记录 WebKit 长会话释放 JIT 模块存在 ~50 MiB 未明内存增长，需实现 VM 异常退出自动重启（保留持久化 `/data` 盘）。
- **成熟度**：`unkernel` 处于高速迭代期（`0.3.0`，2026-11 刚切到 aarch64，`worker: true` 仍标为 `experimental`），一期保留 `just-bash` 共存与开关切换非常必要。
- **许可证**：JS SDK 为 **MIT**，`unkernel.wasm`（Linux 内核 + busybox）为 **GPL-2.0-only**（整体 npm 包 `MIT AND GPL-2.0-only`）。作为独立 `.wasm` 资源分发并保留 `LICENSE`、`THIRD-PARTY.md` 与上游源码链接即可，不传染业务代码。

---

## 当前状态

- 当前 Git 分支：`linux`（基于 `main` @ `59cf8ee` 创建）。
- `vendor/unkernel/` 已克隆在本地工作区作为调研源码参考，**暂未加入 `.gitmodules` 或提交到 Git**（等待团队确定后续以 `npm install unkernel` 还是 git submodule 方式消费）。
- `vendor/deepseek-harness/` 保持原工作区补丁状态，未做任何改动。

| 文件 / 路径 | 变更 |
|---|---|
| `conversations/261130-linux-vm-unkernel/301654-gemini-researched-unkernel-linux.md` | 新建本次调研与架构交接文档（已提交到 `linux` 分支） |
| `vendor/unkernel/` | 本地浅克隆 `pithings/unkernel` @ `6f3b27b`（未跟踪，仅作本地参考） |

---

## 待团队拍板与下一个 Agent 的待办任务

### 需先确认的 4 个产品/架构决策

1. **外网代理策略**：选择方案 A（自建独立轻量 Wisp 节点）、方案 B（CF Workers Wisp + 接受 CF IP 限制 / npm 换源）、方案 C（仅 Tailscale）还是方案 D（混合 + Settings 可配自定义 Wisp URL）？若自建 Wisp，鉴权方式如何设计（防开放代理滥用）？
2. **默认发行版与资产托管**：一期先仅用 `alpine.erofs`（4.3 MB，纯 CF Assets 零外部依赖），还是同步配置 Cloudflare R2 托管 `debian.erofs`（57 MB，完整 glibc 生态）？
3. **依赖引入方式**：直接 `npm install unkernel` 消费预编译 `unkernel.wasm`（推荐，构建零维护），还是将 `vendor/unkernel` 纳入 submodule 自行定制构建？
4. **与 `just-bash` 的关系**：作为 Settings 可选开关与 `just-bash` 共存（支持 JSPI 时可选/默认开启，不支持时回退 `just-bash`），还是长期完全替代 `just-bash` + Pyodide + isomorphic-git？

### 决策确认后的分阶段实施任务

1. **Phase 1 — 最小离线 Linux POC（单核独立 Worker + 9p VFS 互通 + 开关切换）**
   - 在 `tsdown.config.ts` 中新增独立兄弟 Worker 入口（例如 `src/vm/worker.ts`），并在 `src/page/bootstrap.ts` 建立 `unkernel-worker` ↔ `dsh-host` 的 `MessageChannel`。
   - 在 `src/worker/vm/` 实现 `Vfs9pFs`（适配 `MemoryVfs` 到 `unkernel` `Fs` 接口，过滤 `.credentials.yaml` 等敏感路径）并挂载到 VM 内。
   - 在 `src/worker/shell/child-process.ts` 和 `src/worker/pty.ts` 增加 VM 路由分支（开启 Linux VM 模式时通过 `vm.spawn()` 执行，否则走原 `just-bash`）。
   - 在 `plugins/browser-workspace` 设置页新增 Linux VM 开关与状态展示（基于 `checkSupport()` 检测 JSPI）。
   - 更新 `scripts/pack-dist.ts` 与 `src/sw/sw.ts`，确保 `unkernel.wasm` 与 `.erofs` 懒加载而不进入首屏 precache。
2. **Phase 2 — 打通外网与真实包管理**
   - 按拍板的外网方案接入 `wispBackend` / `fetchRoutes` / 可选 `tailscale` 配置。
   - 补充 Playwright E2E 测试（`tests/`）：覆盖 JSPI 探测、VM 启动、9p 文件双向读写、OPFS 持久化重启留存、外网 `curl`/`apk`/`git`（标记 `@network`）。
3. **Phase 3 — 准常驻体验与进阶能力**
   - 接入 `vm.snapshot({ commit, hold })` 实现切后台/刷新自动挂起与恢复（重点验证 iOS/WebKit）。
   - 接入 `vm.fetch()` + `src/sw/sw.ts` 实现 VM 内本地 Web Server 实时预览。
   - 评估 `COEP: credentialless` 开启多核 SMP 与 R2 托管 `debian.erofs`。

---

## 关键决策

| 决策 | 理由 |
|---|---|
| 分支命名为 `linux` | 用户要求简洁直观，专门承载 Linux VM 调研与后续开发讨论。 |
| 暂不将 `vendor/unkernel` 提交为 submodule 或 gitlink | 尚未敲定是通过 npm 包 `unkernel` 消费还是源码 submodule 定制；保持 `linux` 分支提交干净可逆。 |
| 建议独立兄弟 Worker + 单核优先（不强开 COOP/COEP） | 避免阻塞 `dsh-host` Cordis 事件循环，规避嵌套 Worker 兼容风险，且不破坏现有 DeepSeek OAuth 登录弹窗与外部 CDN 加载。 |
| 建议 9p 层隔离宿主机敏感凭证而非依赖内核 Landlock | `unkernel` 默认内核未编入 `CONFIG_SECURITY_LANDLOCK`，且在 9p 边界直接隐藏凭证文件更简单彻底。 |

## 阻塞项

- **等待人工决策**：上述 4 个架构决策点（外网代理方案与防滥用策略、Alpine vs Debian/R2 托管、npm 依赖 vs submodule、与 `just-bash` 共存策略）需由团队讨论拍板后再进入代码实现。

## 建议下一步

与团队围绕本交接文档中的 4 个待拍板决策（尤其是外网 Wisp 代理部署与发行版托管方式）达成一致后，直接从 Phase 1（独立兄弟 Worker + Alpine + 9p VFS 挂载 + 设置开关）开始最小端到端 POC。
