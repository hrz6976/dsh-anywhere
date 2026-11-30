# 交接记录 — 301747 · gemini · designed-fs-and-persistence

## 继承上下文

- 所在主题目录：`conversations/261130-linux-vm-unkernel/`，分支：`linux`。
- 已阅读同目录全部前置记录：
  - `301654-gemini-researched-unkernel-linux.md`（首轮 `unkernel` 调研与分层路线）
  - `301709-gpt-reviewed-linux-plan.md`（Codex 审计 + Chrome 158 嵌套 Worker 235 ms 实测）
  - `301710-claude-architecture-review-unkernel.md`（Claude 架构评审：嵌套 Worker、9p 20 ms 瓶颈、`bwrap`、`fetchRoutes`、删 `just-bash`）
  - `301711-gpt-reviewed-demo-ux.md`（Codex Demo 验收闭环复审）
- **本轮新约束（用户明确放开）**：
  - 暂时完全不顾旧版本/旧浏览器兼容性，可彻底重构文件系统、组织架构与 Proxy。
  - 重点聚焦两个核心设计问题：**① 新的文件系统与目录树如何设计实现**；**② 如何可靠持久化用户之前安装过的软件包（含升级/崩溃/配额回收）**。

## 本次会话完成的工作

- [x] 核查上游 `vendor/deepseek-harness/packages/fs/`、`packages/ssh/`、`packages/api/workspace-files/`、`packages/deliverables/`：确认 Harness 的工作区访问（Files 面板、文件监听、模型工具、交付物）**100% 走异步 Cordis 服务 `ctx.fs` / `ctx.subprocess` / `ctx.sandbox`**，且上游已有 `packages/ssh/` 作为“本地控制面 + 独立 POSIX Linux 执行世界”的一等范式。
- [x] 核查 `vendor/deepseek-harness/packages/experimental/webworker-runtime/src/storage/memory.ts`：确认 `MemoryVfs` 无符号链接支持，且 `src/sw/sw.ts` 现有缓存策略会破坏 `.erofs` 的 `206 Partial Content` Range 请求。
- [x] 实时查询 PyPI JSON API（2026-11-30）验证 35+ 常见 C/Rust 扩展包的 `aarch64` `manylinux` vs `musllinux` wheel 现状，纠正此前过时判断。
- [x] 深入源码核查 `unkernel` OPFS 块存储与持久化机制：`vendor/unkernel/js/core/opfs-disk.ts`、`js/web/opfs.ts`、`js/web/disk.ts`、`vendor/unkernel/.agents/data-disk.md`。
- [x] 输出本轮重构方案：反转工作区真相源（Linux `ext4` 为唯一真相）、完整三层目录树、软件包持久化与升级治理方案、以及重构后的 Proxy 网关设计。

---

## 一、核心架构重构：文件系统与文件树设计

### 1.1 为什么放弃“9p 挂载 `/dsh`”，改走“反转真相源”

此前三方方案围绕“把 `MemoryVfs` 通过 9p 挂载进 Linux”产生了 5 个结构性痛点：
1. `MemoryVfs` 不支持符号链接，破坏 `npm install`（`.bin/*`）、Python `.venv` 与含 symlink 的 `git` 仓库；
2. `unkernel` 在 guest CPU 繁忙时 vsock 约 20 ms 才让出处理一次，9p 在 `npm i`/`git clone`/`pip` 等海量小文件负载下会撞上性能悬崖；
3. 文件在 JS 堆 `MemoryVfs` + `dsh-vfs-v1` OPFS + guest `ext4` 多份存储，大项目极易爆内存；
4. 需要在 9p 层做黑名单过滤防止 `.credentials.yaml` 泄漏；
5. 还要继续伪装 `node:child_process`、`node-pty`、`landlock-run` 垫片。

**重构原则：控制面与执行世界彻底分离（与上游 `packages/ssh/` 同构）**
- **控制面（`dsh-host` Worker，原生 JS）**：只负责 Cordis 框架、LLM 流式通信、UI API、OAuth 账号桥、Session/Settings/Credentials 存储（体量极小，仅几百 KB–几 MB）。
- **执行世界（`unkernel` 嵌套 Worker，真实 Linux aarch64）**：**Linux OPFS `ext4` 成为全部工作区文件的唯一真相源**。所有 Agent 工具、终端、编译、包管理、git/rg 都直接在 Linux 内核 page cache + ext4 上零中转运行；Harness 仅在 UI 浏览/编辑/监听文件时通过异步 `ctx.fs` 经 vsock 与 guest 通信。

### 1.2 三层文件树规划

#### (A) 浏览器 OPFS 根目录树（同源隔离，互不冲突）

```text
OPFS Root (navigator.storage.getDirectory())
├── dsh-meta-v1/                   ← 极简 opfs-mirror（仅镜像 Harness 控制面元数据）
│   ├── .dsh-modes.json            ← 保留 0o600 等 POSIX mode（如 .credentials.yaml）
│   └── home/
│       ├── cordis.patch.yml       ← 浏览器平台配置 + 用户设置修改
│       ├── .credentials.yaml      ← API Key / DeepSeek 账号凭证（永不进入 VM）
│       ├── storages/              ← workspace.json 等注册表
│       ├── sessions/              ← 会话 JSONL
│       └── attachments/           ← 聊天框上传的附件（只读投影给 VM）
│
└── kwdisk/
    └── kwdata-v1/                 ← unkernel OpfsDisk（真实 ext4 块设备，8 MiB 稀疏分片）
        ├── meta                   ← 双 4 KiB 槽位 + CRC-32 防撕裂头 + 单标签页独占锁
        ├── e0                     ← 0–8 MiB 块分片（按需创建，整片 TRIM 后自动删除）
        ├── e1                     ← 8–16 MiB 块分片
        └── ...
```

> 注：旧的 `dsh-vfs-v1/` 不再保留兼容迁移（用户已明确不顾旧版兼容）。

#### (B) `dsh-host` Worker 内存树（`MemoryVfs`）

```text
/dsh/
├── bundles/                       ← 只读 Cordis 运行时代码包（从 vfs-image.tar.gz 解包）
├── config/                        ← 只读 vfs-manifest.json 等
└── home/                          ← 与 OPFS dsh-meta-v1/home/ 双向同步
    ├── cordis.patch.yml
    ├── .credentials.yaml
    ├── storages/workspace.json    ← 记录工作区路径，指向执行世界路径 /workspaces/<name>
    ├── sessions/
    └── attachments/
```

**关键变化**：`MemoryVfs` 里**彻底不再存放任何工作区代码文件**（`/dsh/home/workspaces` 退出历史舞台）。

#### (C) Linux Guest 内部目录树

```text
/                                  ← overlayfs: lower=/kw/layer:/kw/distro, upper=/data/distros/<distro>/upper
├── usr/, etc/, var/, lib/ ...     ← 只读 distro erofs + 可写 upper（apt/apk 装的系统包落在这里）
├── data/                          ← 直接挂载 /dev/wda (ext4, label=kwdata, noatime,commit=1,discard)
│   ├── distros/
│   │   └── <distro>/
│   │       ├── upper/             ← overlayfs 上层（系统配置与 apt/apk 装的包）
│   │       ├── work/              ← overlayfs workdir
│   │       ├── lower              ← 上次启动的 base imageId
│   │       └── history            ← 基础镜像升级历史
│   ├── workspaces/                ← ★ 用户工作区唯一真相（独立于 distro upper！）
│   │   └── default/               ← 默认工作区，挂载/软链到 /workspaces/default
│   │       ├── README.md
│   │       ├── node_modules/      ← 原生 ext4，完整 symlink，零 9p 延迟
│   │       └── .venv/
│   ├── user/                      ← ★ 用户持久化工具与缓存（独立于 distro upper！）
│   │   ├── local/                 ← pip --user / uv tools / npm -g prefix / cargo bin
│   │   └── cache/                 ← XDG_CACHE_HOME / PIP_CACHE_DIR / npm_config_cache
│   └── pkg-manifest/              ← 可选：记录用户手动安装的 OS 包清单（供大版本重建恢复）
├── workspaces -> /data/workspaces ← 简洁稳定的工作区路径（workspace.json 登记 /workspaces/default）
├── home/user/                     ← 用户家目录（可把 ~/.local、~/.cache 指向 /data/user/）
└── mnt/
    └── attachments/               ← 唯一挂载的 9p（严格 readOnly: true，暴露聊天上传的附件）
```

**为什么把 `/data/workspaces` 和 `/data/user` 独立在 `/data` 原生 ext4、不放进 `overlayfs upper`？**
1. **避免 overlayfs copy-up 与 EXDEV 限制**：在 `/data` 原生 ext4 上 `rename()` 永远原子、无 copy-up 放大；
2. **数据与系统解耦**：未来基础镜像大版本更新或用户执行系统重置（`kw-overlay discard` 丢弃受损 `upper`）时，**`/data/workspaces` 里的项目代码和 `/data/user` 里的用户工具 100% 完好无损**；
3. **跨发行版共享**：如果后续从 Alpine 切到 Debian（或提供切换），同一份 `/data/workspaces` 无缝复用。

### 1.3 文件树与执行世界桥接实现（`@dsh-browser/linux-runtime`）

在 `scripts/pack-dist.ts` 的 browser profile 组装阶段，用 `@dsh-browser/linux-runtime` 插件直接替换 `fs-local` / `subprocess-local` / `sandbox-local`（与上游 `packages/ssh/` 对齐，**零上游代码补丁**）：

1. **Guest 侧常驻 `dsh-fsd`（轻量静态二进制，C 或 Zig 编写，~300–500 行，监听 vsock 固定端口如 `1030`）**
   - 不依赖 Node/Python，冷启动几乎 0 ms，随 init 启动常驻；
   - 提供精简长度前缀 JSON/二进制 RPC 原语：
     - `resolve(path, cwd)` → `realpath`（含不存在叶节点的规范化与 `targetKey`）
     - `stat(path)` / `lstat(path)` → `{ type, size, mtimeMs, mode, ino, dev }`
     - `list(path)` → `FsDirEntry[]`（区分 `file` / `dir` / `symlink`）
     - `read(path, offset, length)` → 原始字节流（支持 `readBytes`、`readByteRange`、`streamText`）
     - `writeAtomic(path, bytes, mode)` → 同目录临时文件 + `fsync` + `rename` 原子发布
     - `mkdir(path, recursive)` / `unlink(path)` / `rename(src, dst)`
     - `watch(path)` → 基于 Linux 原生 **`inotify`**（`IN_CREATE | IN_DELETE | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO | IN_ATTRIB`）推送变更事件，对接 `ctx.fs.watch()`，让 Files 面板实时更新。
     - `tarExport(dir)` / `tarImport(dir)`（或流式文件读写）→ 供 `browser-workspace` 的 ZIP 导出/拖拽上传使用，不再把整个工作区加载进 JS 堆内存。
2. **Host 侧 `UnkernelFileSystem`（实现 `@deepseek-ai/dsh-fs` `FileSystem`）**
   - 维护 per-`targetKey` 异步互斥锁；
   - `editText` / `patchText` 直接复用上游 `@deepseek-ai/dsh-fs-patch` 在 `dsh-host` 计算补丁，结合 `stat` 版本校验 + `dsh-fsd` 的 `writeAtomic` 完成原子修改（保持 `dsh-fsd` 极简无业务逻辑）；
   - 按当前 `SandboxExecutionPolicy` 拦截越权写入（`read-only` 拒绝写，`workspace-write` 仅允许工作区内写），直接抛出上游标准 `FsError`，完整保留 `tests/e2e.spec.ts` 三档权限契约。
3. **Host 侧 `UnkernelSubprocess` & `UnkernelSandbox`**
   - 普通命令与 `rg`：`vm.spawn(file, args, { pty: false, cwd, env })`（vsock `kwtty`）；
   - 终端面板：`vm.spawn(undefined, [], { pty: true, cols, rows, cwd, env })`（完整真 PTY，支持 `resize`/SIGWINCH/`Ctrl-C`/TUI）；
   - 沙箱约束：`full` 模式直接执行；`read-only` / `workspace-write` 模式使用 `bwrap`（内核已启 `CONFIG_NAMESPACES` + `CONFIG_USER_NS`）将工作区按 `--ro-bind` / `--bind` 映射执行。
4. **生命周期与单标签页锁**
   - **并行预热**：`dsh-host` 启动 Cordis 的同时后台拉起 `createKernel({ worker: true, cpus: 1, disks: [{ kind: 'data', template: 'bundled', backend: 'opfs' }] })`。由于冷启动仅 ~235–600 ms，UI 挂载完成时 VM 基本同步就绪；若极早期有 `ctx.fs` 调用则 `await vmReady`。
   - **单标签页独占锁**：`OpfsDisk` 依赖 `meta` 文件的 `FileSystemSyncAccessHandle` 独占锁（并发打开会抛 `DiskInUseError`）。启动前先用 `navigator.locks.request('dsh-linux-vm', { ifAvailable: true })` 探测：若已被另一标签页持有，明确提示用户切回原标签页（或提供“接管/仅查看”选项），避免静默失败。
   - **重置存储顺序**：点击“清空浏览器数据”时，必须先 `await vm.stop()` 释放所有 OPFS `SyncAccessHandle`，再 `resetDataDisk({ backend: 'opfs' })` + 清空 `dsh-meta-v1/`。

---

## 二、如何保存用户之前安装过的软件包（持久化与升级完整方案）

### 2.1 常态持久化（同镜像版本，刷新/重启浏览器后 100% 留存）

已通过 `vendor/unkernel/.agents/data-disk.md` 与 `js/core/opfs-disk.ts` 源码核实，**`unkernel` 原生 `OpfsDisk` + `overlayfs` 已经解决了常态持久化**：
- `/dev/wda`（OPFS `kwdisk/kwdata-v1/`）挂载为 `/data`（ext4，`noatime,commit=1,discard`）；
- 根 `/` 是 `overlayfs`，`upperdir=/data/distros/<name>/upper`；
- 用户或 Agent 通过 `apt-get install` / `apk add` 安装的全部系统软件包、动态库、可执行文件及包数据库（`/var/lib/dpkg/*` 或 `/lib/apk/db/*`）全部实时同步写入 OPFS 8 MiB extent 分片，并由 ext4 journal + 双槽 CRC-32 `meta` 头保障崩溃一致性；
- 根据 `unkernel` 2026-11-29 实测（headless Chromium 回放 Debian `apt-get install` trace）：OPFS extent 比 IndexedDB **写入/冷读快 ~5x、打开快 ~13x、flush 尾延迟从 889 ms 降至 27 ms**。

### 2.2 四类软件包的合理落点（避免重装 & 避免镜像升级冲突）

| 软件包类别 | 实际落盘位置 | 是否受 distro `upper` 重置影响 | 说明 |
|---|---|---|---|
| **OS 系统包**（`apt` / `apk`：`git`, `rg`, `gcc`, `poppler-utils`, `sqlite3`, `ffmpeg` 等） | `/data/distros/<name>/upper`（通过 overlayfs） | 受 `upper` 影响（见 2.3 治理） | 走系统包管理器原生数据库，刷新/重启直接保留 |
| **用户级全局 CLI / 语言工具**（`uv tool`, `pip --user`, `npm -g`, `cargo`, `go install`） | `/data/user/local`（配环境变量 `NPM_CONFIG_PREFIX=/data/user/local`、`PYTHONUSERBASE=/data/user/local`、`UV_TOOL_DIR=/data/user/local/uv-tools`、`GOPATH=/data/user/go`、`PATH=/data/user/local/bin:...`） | **不受影响** | 脱离 overlayfs `upper`，即使重建系统层依然立即可用 |
| **项目级依赖**（`node_modules`, `.venv`, `target`） | `/data/workspaces/<id>/...` | **不受影响** | 随项目走，原生 ext4 支持完整 symlink |
| **包管理器下载缓存**（`pip` / `uv` / `npm` cache） | `/data/user/cache`（`XDG_CACHE_HOME` 等） | **不受影响** | 二次安装同版本包几乎瞬间完成，且可一键清理回收配额 |

### 2.3 基础镜像更新（Image Update）时如何保住用户装过的包？

这是持久化方案里最容易被忽略的边界（详见 `vendor/unkernel/.agents/data-disk.md` L60–65）：
- `unkernel` 关闭了 overlayfs 的 `redirect_dir`/`index`/`xino`/`metacopy`，因此更新只读下层 `erofs` 镜像时，**原有 `upper` 会继续叠加生效，用户之前装过的包不会丢失**。
- **潜在冲突**：如果用户在旧镜像上运行过 `apt`/`apk`，包数据库（`/var/lib/dpkg/status` 或 `/lib/apk/db/installed`）已被 copy-up 到 `upper`，它会遮蔽新版基础镜像中新增预装包的数据库记录。
- **治理策略（3 条组合）**：
  1. **基础镜像尽量“薄而稳”**：基础 `.erofs` 尽量贴近上游标准发行版 + 极少数不变的底座（`dsh-fsd`、`bwrap`、`ca-certificates`、`curl`、`git`、`rg`、`python3`），减少频繁变更 `lower`；常规软件由用户在持久化 `/data` 上按需安装。
  2. **记录“用户手动安装包清单”以支持无损重建**：
     - Debian：`apt-mark showmanual`（减去基础镜像初始清单 `/etc/dsh-base-packages.list`）即可精准得到用户后来装过的所有 OS 包；
     - Alpine：`/etc/apk/world`（减去初始清单）同理。
     - 每次成功执行包安装后或定时同步一份轻量清单到 `/data/pkg-manifest/user-packages.txt`。如果未来真的遇到不兼容的大版本升级（如 Debian 13 → 14）或用户触发“重置系统层（保留工作区）”，系统先 `kw-overlay discard` 重置 `upper`，启动后读取 `/data/pkg-manifest/user-packages.txt` 一键重装（或提示用户确认重装），工作区 `/data/workspaces` 和 `/data/user` 始终原封不动。
  3. **安装中途刷新/断电自愈**：
     - Alpine `apk`：经 `unkernel` 实测（50%/90% 强杀），重新运行 `apk add` 即可自动清理残留 `.apk.<hash>` 并完成；
     - Debian `apt`/`dpkg`：在 guest 开机 init 脚本里检测 `/var/lib/dpkg/updates/` 非空时自动执行一次 `dpkg --configure -a`（极快），防止上次装包中途关标签页导致后续 `apt` 锁死。

### 2.4 存储空间配额与 TRIM 回收

- `/data` ext4 盘默认逻辑容量 4 GiB，按实际写入块占浏览器配额；若用户装了很多大模型/大型工具链接近满盘，SDK 支持通过 `openDataDisk({ size })` + guest 开机自动 `kwbox growfs` 在线扩容（4 GiB → 16 GiB 仅需 40 ms，上限受 `navigator.storage.estimate()` 剩余配额约束）。
- 提供“清理包缓存并回收空间”操作：在 guest 内执行 `apt-get clean`（或 `apk cache clean`）+ 清空 `/data/user/cache` + **`fstrim /data`**。由于 `OpfsDisk` 实现了 `F_DISCARD`，整片 8 MiB 空闲后会自动删除对应 `e<N>` 文件，**真正把磁盘配额还给浏览器**。

---

## 三、发行版选型（含 2026-11-30 PyPI 实时验证纠偏）

此前曾误判“PyPI 绝大多数 C 扩展包不发 `musllinux_aarch64`”。本轮直接请求 PyPI JSON API 实时核验（35+ 包）后得到准确结论：
- **已有官方 `musllinux_aarch64` wheel**：`numpy 2.5.5`、`pandas 3.1.1`、`scipy 1.18.1`、`lxml 6.2.1`、`pillow 13.0.0`、`pyarrow 26.0.1`、`polars-runtime-32 2.2.0`、`cryptography`、`pydantic-core`、`ruff`、`uv`、`orjson`、`tiktoken`、`grpcio`、`shapely`、`psycopg2-binary`、`uvloop`、`cffi`、`pyyaml` 等均已原生支持。
- **仍独缺 `musllinux_aarch64`（仅有 `manylinux_aarch64`）**：`matplotlib 3.11.2`（有 `musl_x86_64` 但缺 `aarch64`）、`scikit-learn 1.9.1`、`duckdb 2.0.1`、`pymupdf 2.2`、`opencv-python 5.1.0.95`、`statsmodels 0.15.0`、`lightgbm`、`xgboost`、`torch 2.15.0`；此外大量第三方预编译 Linux aarch64 CLI 仍动态链接 glibc。
- **选型建议**：
  - 既然重构后倾向启用 **Cloudflare R2 Range 懒加载**（首屏只拉几 MB 预取区）且面向通用 Coding Agent，推荐 **Debian 13 (aarch64 glibc)**（与 `unkernel.dev` 默认一致，长尾 `pip install` 与第三方二进制零坑，避免模拟 CPU 上触发 C++ 源码编译）；
  - 若首期希望零 R2 依赖、纯 CF `[assets]` 25 MiB 内上线，**Alpine 3.24（4.3 MB）** 可用性也已相当高（仅 `matplotlib` 等少数包需改走 `apk add py3-matplotlib`）。

---

## 四、Proxy（`src/edge/worker.js`）重构要点摘要

配合本次重构，建议将现有 4 条零散路由收口为清晰的 **2 层同源网关**：

1. **删除 / 收缩旧路由**：
   - 删除 `/_relay/git/*`（guest 用真 `git`）；
   - `/_relay/fetch` 仅保留给浏览器端 `cors-proxy.ts` 转发 LLM API，并补齐 SSRF 防护（禁私网/回环/元数据 IP）；
   - 保留 `/_relay/platform/*` 与 `/_relay/harness/*`（DeepSeek 账号登录）。
2. **新增 VM 网络与镜像路由**：
   - `/_relay/wisp`（同源 WebSocket → 裸 TCP/UDP）：CF Worker 做鉴权/限流门卫，后端接 **Cloudflare Containers**（Workers Paid \$5/月 + 按量出口）或 **自有轻量 VPS**（`wisp-server-rs` / `epoxy`），彻底绕开 `cloudflare:sockets` 禁止连接 CF IP（导致 `npmjs.org` / `api.openai.com` / `api.anthropic.com` 不通）的限制。
   - `/_relay/pkg/*`（可选，高性价比）：无状态 CF Worker + `caches.default` 代理 `http://deb.debian.org` / `http://dl-cdn.alpinelinux.org` 给 `unkernel` 的 `fetchRoutes`，省掉 Wisp 出口流量费与 guest TLS CPU 开销。
   - `/distros/*`：CF Worker 绑定 R2 输出 `.erofs` 并支持 `206 Partial Content` + `immutable`；**同步修改 `src/sw/sw.ts` 显式绕过带 `Range` 头的请求与 `/distros/`**。
   - 本地开发与 CI：在 `scripts/serve.mjs` 内置 ~80 行 Node Wisp server（基于 `node:net`），本地与 Playwright 零外部依赖。
3. **防滥用与真实 DNS**：
   - 不可仅靠 `Origin` 头（易伪造）；在 `/_relay/wisp` 入口用 Turnstile 或登录态签发短效 HMAC query token（`?t=...`），Wisp 出口硬禁私网/回环/25 端口并限流；
   - 给 `wispBackend(url, { lookup })` 接 DoH 解析器，让 guest 拿到真实 IPv4 而非 `198.18.0.0/15` 假 IP。

---

## 当前状态

| 文件 / 路径 | 状态 |
|---|---|
| `conversations/261130-linux-vm-unkernel/301654-gemini-researched-unkernel-linux.md` | 已提交到 `linux` 分支（`e9ee66d`） |
| `conversations/261130-linux-vm-unkernel/301709-gpt-reviewed-linux-plan.md` | 工作区未提交（Codex 审计） |
| `conversations/261130-linux-vm-unkernel/301710-claude-architecture-review-unkernel.md` | 工作区未提交（Claude 架构评审） |
| `conversations/261130-linux-vm-unkernel/301711-gpt-reviewed-demo-ux.md` | 工作区未提交（Codex UX 复审） |
| `conversations/261130-linux-vm-unkernel/301747-gemini-designed-fs-and-persistence.md` | **本次新增**（工作区未提交，与前三份保持一致便于统一提交） |
| `vendor/unkernel/` | 本地浅克隆参考（未跟踪） |

---

## 关键决策（本轮形成共识 / 待团队最终拍板）

| 决策点 | 推荐方案 | 理由 |
|---|---|---|
| **工作区真相源** | **Linux `ext4`（`/data/workspaces`）为主**，通过 `ctx.fs` + vsock `dsh-fsd` 供 Harness 异步访问；放弃 9p 挂载 `/dsh` | 一次性消除 symlink 缺失、9p 繁忙 20 ms 瓶颈、双份内存存储、凭证过滤问题，且完全契合上游 `packages/ssh/` 抽象 |
| **持久化块设备** | `unkernel` 原生 `OpfsDisk`（`backend: "opfs"`） | 8 MiB 稀疏分片 + `SyncAccessHandle` + 双槽 CRC-32 + TRIM 回收；比 IDB 快 5x，尾延迟 27 ms |
| **用户包持久化分层** | OS 包留 `overlayfs upper`；用户级工具/缓存放 `/data/user`；工作区依赖放 `/data/workspaces`；额外保存手动包清单 | 既开箱持久化，又保证重置系统层或升级镜像时用户数据与工具链不丢 |
| **发行版** | **Debian 13 (glibc)**（R2 Range 懒加载），或首期 Alpine 过渡 | Debian 彻底避免长尾 Python wheel（`matplotlib`/`duckdb`/`scikit-learn`/`pymupdf`）和第三方 CLI 的 musl 坑 |
| **外网 Proxy** | 同源 `/_relay/wisp`（CF Worker 鉴权门卫 + Containers 或 VPS 后端）+ `/_relay/pkg/*` 走 `fetchRoutes` + `scripts/serve.mjs` 内置本地 Wisp | 避开 `cloudflare:sockets` 禁连 CF IP 的硬伤，兼顾省流、安全与本地零外部依赖测试 |

---

## 待团队拍板与下一个 Agent 的可执行任务

### 拍板清单
1. 确认采用 **“Linux `ext4` 为工作区真相 + `@dsh-browser/linux-runtime` (`ctx.fs`/`ctx.subprocess`/`ctx.sandbox`)”** 方案（替代 9p 挂载方案）。
2. 确认线上 `/_relay/wisp` 后端选 **Cloudflare Containers** 还是 **自有 VPS**，以及准入策略（Turnstile vs 仅登录用户）。
3. 确认发行版直接上 **Debian 13 + R2**，还是先用 **Alpine** 跑完 L0/L1。

### L0 最小验证（拍板后立刻开工，1–2 天）
1. **WebKit 嵌套 Worker + OPFS 实测**：在 Playwright WebKit（iPhone 13）上跑通 `dsh-host` 嵌套 `createKernel({ worker: true, cpus: 1, disks: [{ kind: 'data', template: 'bundled', backend: 'opfs' }] })`，验证 OPFS `SyncAccessHandle` 读写与刷新留存。
2. **验证 Cordis 服务替换无上游补丁**：在 `scripts/pack-dist.ts` 中试装配最小 `@dsh-browser/linux-runtime` 替换 `fs-local` / `subprocess-local` / `sandbox-local`，确认 Files 面板、`read`/`write`/`edit`、`bash`、`terminal` 全部走到新服务。
3. **验证 `dsh-fsd` 原型 + `bwrap` + `sw.ts` Range 绕过**：编写最小 `dsh-fsd` 原型（`stat`/`list`/`read`/`writeAtomic`/`inotify`），验证三档权限测试（`tests/e2e.spec.ts` `permissions`）与 `sw.ts` 激活下的 `.erofs` Range 加载。

## 建议下一步

与 Claude / Codex 及团队成员核对本交接文档中的**“反转真相源（ext4 + `ctx.fs`）”**与**“三层包持久化 + 镜像升级治理”**设计；定稿后将 `conversations/261130-linux-vm-unkernel/` 下的评审文档统一提交到 `linux` 分支并启动 L0 验证。
