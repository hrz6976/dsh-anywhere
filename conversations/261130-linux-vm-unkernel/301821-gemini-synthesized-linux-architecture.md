# 交接记录 — 301821 · gemini · synthesized-linux-architecture

## 继承上下文

本文件是 `linux` 分支（基于 `main` @ `59cf8ee`）在首轮多模型（Gemini / Claude / Codex）调研与交叉评审后的**总收敛交接文档**，整合了同目录全部 7 份前置记录的实测数据、共识结论与分歧点：

1. `301654-gemini-researched-unkernel-linux.md` — `unkernel` 源码调研、体积与 Wisp/CF 限制初判
2. `301709-gpt-reviewed-linux-plan.md` — Codex 审计 + Chrome 158 嵌套 Worker 实测（无隔离 `235 ms` 跑通 `uname -sm` → `Linux aarch64`）
3. `301710-claude-architecture-review-unkernel.md` — Claude 首轮架构评审（嵌套 Worker、9p 20 ms 延迟、`bwrap`、`fetchRoutes`、删 `just-bash`）
4. `301711-gpt-reviewed-demo-ux.md` — Codex 端到端 Demo 验收闭环复审
5. `301747-gemini-designed-fs-and-persistence.md` — 放开重构约束后的“工作区真相源反转”（ext4 + `ctx.fs`）、PyPI 2026-11-30 实时核验纠偏、软件包持久化与 Proxy 重构
6. `301756-gemini-researched-ios-and-erofs.md` — OPFS 物理目录形态、`.erofs` 缓存/离线策略、iOS 27+ 真机与 WebKit 限制调研
7. `301805-claude-reviewed-fs-and-ios.md` — Claude 二轮源码级评审（砍掉 9p、policy 下沉 `openat2`、`HOME=/data/home`、`upper` 绑定 `imageId`、iOS bfcache 与存储分区隔离等）

> 注：本轮尝试了 `claude` / `codex` / `dsh headless` 三路并行评审，其中 `claude` 已完成并归档为 `301805`；`codex`（`gpt-6.2-astra`）因当前 shell 走 ChatGPT OAuth 报 `model_not_in_accessible_catalog`、`dsh headless` 因当前 shell 未配置 `DEEPSEEK_API_KEY` 暂未运行，后续可在配置好对应 profile/key 后随时补充。

---

## 一、已达成的架构共识（可直接作为重构基线）

### 1. 总体拓扑：控制面留 JS，执行世界彻底交给真实 Linux (`unkernel`)

```text
Browser Page (stock dsh web UI)
  └─ dsh-host Worker（控制面，原生 JS，不改 bootstrap.ts）
       ├─ MemoryVfs + 极简 opfs-mirror（OPFS: dsh-meta-v1/）
       │    仅存 Harness 自身元数据（bundles/、config/、cordis.patch.yml、
       │    .credentials.yaml、sessions/、storages/）—— 永不暴露给 VM
       │
       ├─ @dsh-browser/linux-runtime（Cordis 插件，替换 fs-local / subprocess-local / sandbox-local）
       │    ├─ ctx.fs         ──vsock──▶ guest 常驻 dsh-fsd（粗粒度 RPC + openat2 围栏 + 单目录 inotify）
       │    ├─ ctx.subprocess ──vsock──▶ unkernel kwtty（pipes + 真实 PTY）
       │    └─ ctx.sandbox    ──▶ 文件围栏在 dsh-fsd 内执行 + 非 full 命令用 bwrap
       │
       └─ unkernel 嵌套 Worker（createKernel({ worker: true, cpus: 1 })，无需 COOP/COEP）
            ├─ 根文件系统：overlayfs (lower=/kw/layer:/kw/distro, upper=/data/distros/<imageId>/upper)
            └─ /data（OPFS OpfsDisk: kwdisk/kwdata-v1/，真实 ext4，8 MiB 稀疏分片）
                 ├─ /data/workspaces/**  ← 用户工作区唯一真相（原生 ext4，完整 symlink，0 9p 延迟）
                 ├─ /data/home/**        ← HOME=/data/home（~/.local / ~/.cache / ~/.npm / ~/.cargo）
                 └─ /data/attachments/** ← 聊天上传附件直接经 dsh-fsd 写入（彻底不挂 9p！）
```

### 2. 收敛后的核心工程决策

| 模块 | 收敛方案 | 理由与关键边界 |
|---|---|---|
| **通信通道** | **只保留 vsock 一条通道，彻底不挂 9p** | 消除 `MemoryVfs` 无 symlink、busy guest 9p 20 ms 瓶颈、双份存储与凭证过滤问题；附件也经 `dsh-fsd` 写 `/data` |
| **`dsh-fsd` 守护进程** | guest 侧常驻静态二进制（C/Zig，无 Node 依赖），**粗粒度 RPC** + **guest 侧强制 policy** | 单核非隔离下 busy guest 的 vsock 延迟仍为 ~20 ms，因此 `list` 必须一次带回 `stat`、`read`/patch 一次往返；用 `openat2(RESOLVE_BENEATH \| RESOLVE_NO_MAGICLINKS)` 在 guest 内单点执行 policy，消除 host/guest 双套路径解析与 symlink 逃逸；`inotify` 仅监听订阅目录不做递归 |
| **进程与沙箱** | `kwtty` 跑进程/PTY；`full` 直接执行，`read-only`/`workspace-write` 套 `bwrap` | 核对上游三档权限测试（`tests/e2e.spec.ts` `permissions`），必要时在 spawn 层对齐 `EROFS`/`ENOENT` 与 `EACCES` 提示 |
| **OPFS 块存储** | 直接用 `unkernel` 原生 `OpfsDisk`（`backend: "opfs"`） | 落盘为 `kwdisk/kwdata-v1/{meta, e0, e1, ...}`（8 MiB 稀疏分片 + `SyncAccessHandle` + 双槽 CRC-32 + `F_DISCARD` TRIM 回收）；比 IDB 快 ~5x、flush 尾延迟 27 ms；重置数据前必须先 `vm.stop()` 释放锁 |
| **软件包持久化与升级** | ① `HOME=/data/home`（外加 `npm_config_prefix=~/.local`）；② 工作区放 `/data/workspaces`；③ **`upper` 绑定 `imageId`**，基础镜像升级时新建 `upper` 并从旧 `upper` 的 `/etc/apk/world`（或 `apt-mark showmanual`）算差集重放 | 砍掉复杂的环境变量矩阵与持续同步清单；避免旧 `upper` 与新 `lower` 混出不一致共享库；同时明确告知“数据保留，Python/原生模块遇到 ABI 变更可能需重建”；检测 OPFS 配额满导致 ext4 remount read-only |
| **iOS 27+ 约束治理** | guest 内存硬控 **256–512 MiB**、保持 1 层嵌套单核、`pagehide(persisted)` 停 VM 释放 `SyncAccessHandle` 防 bfcache `DiskInUseError`、不承诺后台跑长任务（靠 `commit=1` + journal + <1s 冷重启恢复） | JSPI 要求 iOS 27+；Jetsam 1.5–2 GB 红线；切后台几秒即冻 JS 断 WS；Safari 27 明文 HTTP 禁 JIT 慢 15x（开发调试须 HTTPS）；Safari 标签页与主屏幕 PWA 存储隔离，主路径需保留“导出/导入 ZIP” |
| **Proxy 与 SW 重构** | ① 删 `/_relay/git/*`；② 立刻修 `/_relay/fetch` SSRF（禁私网/回环/元数据 IP）并收窄为仅给 LLM CORS proxy；③ 修 `src/sw/sw.ts` 不对 `206` / `/distros/` 做普通 `cache.put()`；④ 外网走同源 `/_relay/wisp`（Turnstile + IP 限速门卫 → CF Containers 或 VPS 后端，本地 `scripts/serve.mjs` 用现成 `wisp-server-node`）+ `/_relay/pkg/*` 白名单加速 OS 包源；⑤ 砍掉 DoH `lookup` | 绕开 `cloudflare:sockets` 禁止连 CF IP（`npmjs.org` / `api.openai.com` / `api.anthropic.com`）的限制，兼顾省流、安全与本地零外部依赖 |
| **旧路径去留** | 不留长期 Settings 开关与降级兼容层；等 `linux` 分支对等性 E2E 全绿并入 `main` 时，同步删除 `just-bash`、`src/worker/shell/*`、`pty.ts`、Pyodide、`isomorphic-git` 与 `/_relay/git` | 符合 `AGENTS.md`（不留过时路径与兼容层），非 JSPI 浏览器明确提示升级 |

---

## 二、仍需人类拍板的 3 个决策点

1. **是否接受 ext4 单真相源的产品边界**：
   - 第二个标签页因 OPFS 独占锁**完全无法同时读写/查看文件**（显示“已在另一标签页打开”提示）；
   - VM 启动中、OOM 或崩溃期间 Files 面板暂不可用（靠 <1s 自动重启 + 显眼的“导出 ZIP”保底）。
2. **只选一个发行版：Alpine 预装镜像 vs Debian 13 (glibc)**：
   - **Alpine（Claude 强推）**：体积更小、内存占用更低（利好 iOS Jetsam），2026-11-30 实测 PyPI 上 `numpy`/`pandas`/`scipy`/`lxml`/`pillow`/`pyarrow`/`polars`/`uv`/`ruff` 均已有 `musllinux_aarch64` wheel，仅 `matplotlib`/`scikit-learn`/`duckdb`/`pymupdf`/`opencv` 等缺 musl wheel（部分可走 `apk add py3-*`）。**注意需 L0 实测**：预装全套 Python 办公/科学计算工具 + Node + git + rg + poppler + bwrap 后的实际 `.erofs` 体积（可能达 35–80 MB，未必能压在 10 MB 内）。
   - **Debian 13 (glibc)**：长尾 `pip install` 与第三方 Linux aarch64 二进制零坑，但基础镜像 57 MB，必然依赖 R2 Range 懒加载（或后台落 OPFS 离线缓存），且内存与断网冷启负担略高于 Alpine。
3. **线上 `/_relay/wisp` 后端选型**：
   - **Cloudflare Containers**（Workers Paid \$5/月 + 按量 CPU/内存/出口流量，统一 `wrangler.toml` 部署）vs **自有轻量 VPS**（固定低价，CF Worker 做 Turnstile/限速门卫反代）。

---

## 三、L0 Spike 最小验证清单（拍板后第一步，1–2 天，每项产出实测数据）

1. **WebKit / iOS 27 真机 + Playwright WebKit 验证**：
   - `dsh-host` 嵌套 `createKernel({ worker: true, cpus: 1, disks: [{ kind: 'data', template: 'bundled', backend: 'opfs' }] })` 启动、写入与刷新留存；
   - `pagehide(persisted)` / `pageshow` bfcache 往返不出现 `DiskInUseError`；
   - 实机核实 iOS Safari 标签页与主屏幕 Standalone PWA 的 OPFS 存储是否隔离；
   - 实测在 iOS 上跑 Python 生成 docx 与 `npm i` 时的峰值内存（Jetsam 裕量）。
2. **vsock 粗粒度 RPC 延迟实测**：
   - 在 guest 内起最小 echo / fs 原型，分别测空闲时与 `apk add` / 忙循环期间的 vsock RPC p50/p99 延迟。
3. **`dsh-fsd` 原型 + Cordis Provider 替换验证**：
   - 实现最小 `dsh-fsd`（`stat`、`list` 含 stat、`read`、`writeAtomic`、单目录 `inotify`、`openat2` 围栏），记录二进制体积、RSS、冷启耗时并确定实现语言（C vs Zig）与构建链；
   - 在 `scripts/pack-dist.ts` 替换 `fs-local`/`subprocess-local`/`sandbox-local`，确认零上游补丁，并验证 `bwrap` 与 `tests/e2e.spec.ts` 三档权限（含 `EACCES`/`EROFS` 提示文案）。
4. **镜像体积、离线加载与 `/_relay/pkg` 验证**：
   - 试打包预装工具的 Alpine `.erofs`（并与 Debian 13 对比），记录真实体积与首屏 prefetch 字节数；
   - 核实 `unkernel` 块层是否接受 OPFS 本地 `File/Blob` 作为只读 distro 盘（若不支持则验证 `sw.ts` Range `206` 切片方案），并验证断网冷启动；
   - 若 L1 先用 `/_relay/pkg`（`fetchRoutes`），实测 `apk`、`npm`、`pip` 哪些需要 Worker 重写返回体里的 `https://` → `http://`。

---

## 当前状态

| 文件 / 路径 | 状态 |
|---|---|
| `conversations/261130-linux-vm-unkernel/` 下全部 8 份调研/评审/总结文档 | 已全部提交并推送到远端 `origin/linux` 分支 |
| `vendor/unkernel/` | 保留为本地未跟踪参考克隆（未提交） |
| `vendor/deepseek-harness/` | 保持原工作区补丁状态（未改动） |

## 阻塞项

- 等待团队就第二节的 3 个产品/基础设施问题拍板（ext4 单标签页边界、Alpine vs Debian 单发行版选择、Wisp 后端 Containers vs VPS）。

## 建议下一步

团队审阅本总结文档并拍板上述 3 项决策后，立即按第三节 L0 清单产出真机 WebKit/iOS、vsock 延迟、`dsh-fsd` 原型、Cordis provider 替换与镜像体积实测数据，再进入 L1 正式实现。
