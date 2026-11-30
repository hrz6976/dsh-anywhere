# 交接记录 — 301710 · claude · architecture-review-unkernel

## 继承上下文

- 上一份：`301654-gemini-researched-unkernel-linux.md`（unkernel 调研 + 分阶段路线）。
- 本次角色：独立架构评审。对照 `vendor/unkernel/` 源码与 `dsh-browser` 现有代码逐条核验 gemini 的结论，并提出一个**不同的**目标架构。
- 本次未改代码，只新增本文档。分支仍为 `linux`。

---

## 一、对原提案的评审

### 认同（已核验）

| 结论 | 核验依据 |
|---|---|
| 接缝选在 `child-process.ts` / `pty.ts`，不需要上游补丁 | 两个文件已经接管全部进程与终端 |
| 单核 Worker 模式不需要 COOP/COEP | `js/core/worker-host.ts:1203`：`shared` 只在 `sharedMemoryAvailable()` 时开启，否则用 `"messages"` 传输 |
| 用 npm 包 `unkernel`，不 submodule 自建 | 自建需要 Zig + 内核工具链，成本与收益不成比例 |
| `.wasm` / `.erofs` 不进首屏 precache | 同意 |
| 凭证不能暴露给 VM | 同意，但隔离方式见下文 |

### 问题（按严重程度）

**1. 线程拓扑自相矛盾，而且做复杂了。** 原文让 `bootstrap.ts` 起一个兄弟 Worker，用 MessageChannel 连到 `dsh-host`；又说 9p server 在“宿主线程”。如果 VM 在兄弟 Worker 里 inline 运行，9p server（`Fs` 实现）也在兄弟 Worker 里，而 `MemoryVfs` 在 `dsh-host`。结果是每次 9p 操作都要再跨一次线程，还得为同步的 `MemoryVfs` 写一层异步 RPC。原文以“嵌套 Worker 在 WebKit 有风险”为由拒绝嵌套，但 `dsh-host` **已经在用嵌套 Worker**（`main.ts` 里 shell child Worker 加载同一 bundle 运行 `runShellProcess`），这条理由不成立。
→ 正解：`dsh-host` 直接调用 `createKernel({ worker: true })`，由 unkernel 自己起内核 Worker。`vm` 句柄、9p `Fs` 适配器、`spawn` 都在 `dsh-host` 里，与 `MemoryVfs` / `child_process` 同线程、同步访问。不改 `bootstrap.ts`，也不需要 MessageChannel 管道。

**2. 漏掉了最大的性能风险：繁忙 guest 下的 9p 延迟。** `vendor/unkernel/.agents/status.md` 写明，vsock 包只在内核让出时才被处理；guest 繁忙时，worker 模式下**每个请求约 20 ms**（实测 20.1 ms，空闲时只要几十 µs），而 9p 走的就是 vsock。`npm install` / `pip install` / `git clone` 都是“CPU 忙 + 海量小文件”的负载。如果工作区是 9p 挂载，几万次文件操作 × 20 ms，会从“慢”变成“不可用”。另外，这些文件全部写进内存里的 `MemoryVfs`，再经 `opfs-mirror` 回写 OPFS，内存占用和 IO 都会翻倍。原提案把 9p 当成透明的，没有考虑这一点。见下文 §3.3。

**3. “Phase 1 离线 POC”替代不了现在的 just-bash。** 原版 Alpine 镜像只有 busybox：没有 git、python、rg、pdftotext、zip。而当前 just-bash 路径通过 isomorphic-git、Pyodide（加上 `package.json` 的 `pythonWheels`）、自带 rg/pdftotext/archive 都提供了。也就是说，离线的 VM 比现状**功能更少**，而联网又被排到 Phase 2。这违反“每层都在可用的产品上增长”。
→ 正解：自带一个**预装 agent 工具链的发行版镜像**（§3.4），离线即达到并超过现有能力；网络只是增强。

**4. “VM 即沙箱边界、忽略 landlock grants”放弃得太早。** 默认内核没有 Landlock，但 defconfig 开启了 `CONFIG_NAMESPACES=y`、`CONFIG_USER_NS=y` 和 `CONFIG_SECCOMP_FILTER=y`（`kernel/patches/linux/wasm-add-kw_defconfig.patch:57-92`）。完全可以用现成的 **bubblewrap**（Alpine 包 `bubblewrap`）按每条命令构造 mount namespace，把 `--ro`/`--rw` grants 映射为 `--ro-bind`/`--bind`。这样由内核强制执行，语义比现在 just-bash 的 `SandboxFileSystem` 更真实。见 §3.5。

**5. Settings 开关 + 长期共存与 AGENTS.md 冲突。** “Linux VM 开关”是用户配置；“不支持则降级 just-bash”是长期兼容层。AGENTS.md 要求不做投机配置、删除过时路径。见 §3.7。

**6. 外网方案：B 被判“致命”，A 引入另一套运维。** 两者之间有更好的点：Cloudflare 自己的容器，加上包仓库走 `fetchRoutes`。见 §3.6。

**7. 快照 / autosuspend 列为路线项属于投机。** 启动不到 1 s，`/data` 盘已经能保留系统状态。快照只对“保留正在运行的进程”有价值，目前没有这个需求。先不做，等 dev server 预览真的需要时再说。

---

## 二、方向性判断：unkernel 是对的选择吗？

是。简要对比：

- **WebContainers**：闭源、商用要授权、只有 Node，还强制 COOP/COEP。
- **CheerpX**：闭源，且需要跨源隔离。
- **v86**：x86-32，很慢，生态老旧。
- **container2wasm**：整机模拟，比 unkernel 慢一个数量级以上。

unkernel 是 MIT SDK 加真实内核，又有 Alpine/Debian 的 aarch64 全量包，同类里没有对手。**主要风险是成熟度**（0.3.0 夜间版，worker 模式标为 experimental）。应对：锁定精确版本，升级时整套 E2E 回归。

另一个被否决的激进方案：把整个 dsh harness 搬进 VM，用 guest 里的 Node 运行。这样会丢掉现有的浏览器集成（账号桥、OPFS、Files 面板），还要承受模拟开销，没有收益。

---

## 三、我的目标架构

### 3.1 一句话

> **harness 不动，它的“手”换成真 Linux。** `dsh-host` Worker 拥有一个 unkernel VM（`worker: true`，单核）。`/dsh` 经 9p **以同一路径**挂进 guest。agent 的每条命令由 `bwrap` 按 grants 包好，再通过 kwtty 执行；终端面板是真 PTY。VM 用自建的 `dsh` 镜像，开箱带全套工具；外网走同源的 `/_relay/wisp`。

### 3.2 拓扑

```
page ── bootstrap.ts（不变）
  └─ dsh-host Worker（main.ts）
       ├─ MemoryVfs ⇄ opfs-mirror（不变，用户文件的唯一真相）
       ├─ child_process.spawn ──┐
       ├─ node-pty ─────────────┤  src/worker/vm/  （新，唯一的 VM 模块）
       │                        │    boot.ts   createKernel({ worker:true, cpus:1, distro, disks:[opfs /data], mounts:[/dsh→VfsFs], net })
       │                        │    vfs-9p.ts MemoryVfs → unkernel Fs 适配（仿照 shell/vfs-fs.ts）
       │                        │    spawn.ts  argv/grants → bwrap → vm.spawn(pipes) → WorkerChildProcess
       │                        │    pty.ts    vm.spawn(pty) → node-pty 形状
       └─ unkernel 内核 Worker（SDK 自己创建；嵌套 Worker，已有先例）
```

- **路径恒等**：guest 内的挂载点就是 `/dsh`。harness 传来的 cwd、argv、脚本里的绝对路径都不需要翻译。这是整个设计里最省代码的一点。
- **VM 懒启动**：host ready 后在空闲时预热，第一条命令 await 它。`unkernel.wasm` 走 SW 的 runtime cache，不进 precache。
- **两套持久化，各管一块**：`dsh-vfs-v1` 存用户文件；unkernel 的 OPFS `/data` 盘存 guest 系统状态（apk 装的东西、`/root` 等）。“重置存储”两者都清。

### 3.3 文件系统：9p 是“工作区窗口”，不是 guest 的磁盘

原则是**用户文件走 9p，生成物留在 guest 原生 ext4**。

- `/dsh` 经 9p 导出，挂载选项启用缓存（unkernel 默认 `metatimeout=1000`，具体缓存模式在 spike 里测）。
- 重量级的生成目录**不经过 9p**：`node_modules`、`.venv`、`__pycache__`、`target/`、`.cache`。可选做法：
  - **(a)** 用环境变量把缓存与安装位置指向 guest 本地：`npm_config_cache`、`PIP_CACHE_DIR`、`UV_CACHE_DIR`、`CARGO_TARGET_DIR`、`XDG_CACHE_HOME` → `/data/...`。零代码，先做。
  - **(b)** 如果测下来 `node_modules` 仍是瓶颈，由 spawn 包装层（同一个 bwrap 调用）在工作区的 `node_modules` 上 bind 一个 guest 本地目录。harness 的 grep/读文件看不到它，正好也不该看到。
- **度量门槛（Phase 1 必须产出数据）**：在 9p 挂载的工作区里跑 `git clone` 一个中型仓库、`npm i` 一个中型项目、`pytest` 一个小项目，记录耗时，并和放在 `/data` 本地的同样操作对比。如果 9p 慢 5 倍以上，就把 (b) 作为默认。
- **凭证**：适配器直接**隐藏**（ENOENT，不是 EACCES）`/dsh/home/.credentials.yaml`、`cordis.patch.yml` 等敏感文件，作为纵深防御。名单在 `vfs-9p.ts` 里写死，不做成配置。

### 3.4 自带 `dsh` 发行版镜像（替代“离线只有 busybox”）

- 以 unkernel 的 Alpine 镜像为基础，预装 agent 需要的工具：`git`、`python3`，以及与 `package.json` 里 `pythonWheels` 对应的包（有 `py3-*` 的直接 apk，没有的在构建时 `pip install`）、`ripgrep`、`poppler-utils`、`zip`/`unzip`、`curl`、`jq`、`bubblewrap`、`nodejs`/`npm`。
- 构建方式（需要 spike 选一种）：
  1. 在 Node 里用 unkernel CLI 启动官方 Alpine（Node 有原生 socket，构建期联网无障碍），`apk add …` 后把根 overlay 导出为 erofs，并写入 KWDISTRO 头（格式见 `js/core/distro.ts` 头注释）；
  2. 在构建机上 `apk --root --arch aarch64 --no-scripts` 交叉安装，再用 `mkfs.erofs` 打包。
  不要 fork unkernel 的 `guest/build.sh`（工具链太重）。
- 托管：erofs 按 Range 懒加载，首屏只拉 prefetch 段，所以总体积不是首屏成本。≤25 MiB 放 CF `[assets]`；超过就放 R2，同域经 Worker 转发以支持 Range。镜像按内容哈希命名，`immutable` 缓存。
- **这一步让 VM 在零网络时就超过现状**，也让 §3.7 的删除成为可能：之后可以删掉 Pyodide、isomorphic-git、自带 rg/pdftotext/archive 命令、`pythonWheels` 配置。

### 3.5 沙箱：`landlock-run` → `bwrap`

```
landlock-run --ro A --rw B -- argv
  ⇒ bwrap --die-with-parent --unshare-pid --proc /proc --dev /dev --tmpfs /tmp
          --ro-bind /usr /usr --ro-bind /etc /etc ...（系统只读）
          --ro-bind A A --bind B B --chdir <cwd> -- argv
```

- 保留 `child-process.ts` 现有的 `parseLandlockArguments`，只改执行目标。
- **待核验**：上游 sandbox 插件把 `EACCES` 文案转成提权提示，而 bwrap 下写只读路径得到的是 `EROFS`（“Read-only file system”）、未授权路径得到 `ENOENT`。需要查上游插件的匹配逻辑。如果只认 EACCES，就在 spawn 层根据 stderr 做最小改写，或者调整 bind 策略。**不要**为此改上游。
- 网络隔离不在本轮范围，与现状一致。

### 3.6 外网：同源 `/_relay/wisp` + 包仓库走 `fetchRoutes`

| 流量 | 路径 | 理由 |
|---|---|---|
| apk / npm / pip 的**只读下载** | guest 访问 `http://<registry>` → `fetchRoutes` → 宿主 `fetch` → 已有的 `/_relay/fetch` | GET/HEAD 即可满足；免去 guest 内 TLS 的 CPU 开销；可利用 CF 缓存；不受“CF 不能 `connect()` 到 CF IP”的限制（npm registry 就在 CF 上）。安全性：guest↔宿主是进程内通道，宿主↔外网是 HTTPS |
| 其他任意 TCP（git over ssh/https 推送、curl 任意站点、数据库等） | Wisp → 同源 `wss://<origin>/_relay/wisp` | 同源、同一套 Origin 校验，不需要第二个域名 |

`/_relay/wisp` 的后端选择，按长期性排序：

1. **Cloudflare Containers** 跑一个成熟的开源 Wisp server。由 `src/edge/worker.js` 鉴权后转发 WebSocket，同一个 `wrangler.toml` 部署。容器出口是普通公网，不受 CF IP 限制。**需要 spike 核实**：Containers 的 WebSocket 转发、出口限制、计费、冷启动。
2. 如果 1 不可行：独立 VPS 跑 Wisp（即原方案 A），Worker 只做鉴权和转发。
3. 不做 Tailscale，不做“Settings 自定义 Wisp URL”。等有用户提出需要再说，没必要提前加配置。

防滥用（无论哪种后端都必须做）：

- 只接受 `allowedOrigins` 来源。
- 禁连私网、回环、链路本地和 CF 元数据地址。
- 禁 25 端口。
- 每连接与每 IP 限速。

**分层**：Phase 1 只接 `fetchRoutes`（零新基础设施，已能 `apk add` / `npm i` / `pip install`）。Wisp 放在 Phase 2。

### 3.7 just-bash 的去留：不加开关，按阶段替换

- 开发期在 `linux` 分支上直接把 `child-process.ts` / `pty.ts` 指向 VM。不加 Settings 开关，不加运行时降级分支。
- 合并 `main` 的条件：一套**对等性 E2E**（agent 的 bash、grep、git、python 生成 docx/xlsx/pptx、pdftotext、zip、终端交互）在 Chromium、Firefox、WebKit 全部通过。
- 合并时同一个 PR **删除** just-bash 路径：`runner.ts`、`sandbox-fs.ts`、`vfs-fs.ts`、`commands/*`、Pyodide 与 `pythonWheels`、isomorphic-git 与 `/_relay/git`（git 改走 guest 的真 git，经 Wisp 或 fetchRoutes）。
- 不支持 JSPI 的浏览器：显示“需要更新浏览器”，不保留旧引擎。**这是产品决策，需要用户拍板**（见 §五）。

---

## 四、分层路线（每层都可用）

**L0 · spike（1–2 天，丢弃式，结论写回本目录）**

- 在 `dsh-host` 里 `createKernel({ worker: true, cpus: 1 })`：验证嵌套 Worker 在 Chromium、Firefox、WebKit 下能启动，并且 OPFS `/data` 盘在嵌套 Worker 里可用。
- 写一个最小的 `MemoryVfs` → `Fs` 适配，在挂载的 `/dsh` 上跑 §3.3 的度量门槛。
- 在 guest 里 `apk add bubblewrap`，验证一条 `--ro-bind` / `--bind` 命令可用，并记录 EROFS/ENOENT 的文案。
- 二选一，跑通 `dsh` 镜像的构建流程。

**L1 · VM 成为 agent 的 shell（离线可用）**

- `src/worker/vm/` 四个文件（§3.2）+ `dsh` 镜像 + `fetchRoutes` 包仓库路由。
- `child-process.ts` 只改执行目标；`pty.ts` 换成真 PTY。
- E2E：启动、9p 双向读写（VM 写入后 Files 面板可见、harness 写入后 VM 可见）、刷新后 `/data` 仍在、bwrap grants 生效。

**L2 · 对等并删除旧路径（合并 main）**

- 对等性 E2E 全绿后，删除 just-bash / Pyodide / isomorphic-git 相关代码与配置。

**L3 · 全功能外网**

- `/_relay/wisp`（Containers 优先）+ 防滥用 + `@network` E2E。

**L4 · 按需**

- `vm.fetch()` + SW 实现 dev server 预览；需要时再引入快照；再往后评估 `COEP: credentialless` + SMP。

---

## 五、需要用户拍板

1. **just-bash 的最终命运**：L2 时**删除**（我的建议；不支持 JSPI 的浏览器提示升级），还是长期保留降级路径？
2. **镜像托管**：接受自建 `dsh` 镜像，并在超过 25 MiB 时启用 R2 吗？
3. **Wisp 后端**：先 spike Cloudflare Containers，可以吗？不行再上 VPS。
4. **`vendor/unkernel/`**：目前是未跟踪的本地克隆，只作参考。建议加入 `.gitignore`，或调研结束后删除，不要提交。

## 当前状态

| 文件 / 路径 | 变更 |
|---|---|
| `conversations/261130-linux-vm-unkernel/301710-claude-architecture-review-unkernel.md` | 新建本评审与替代方案（未提交） |
| `vendor/unkernel/` | 仍为未跟踪的本地参考克隆 |

## 建议下一步

用户拍板 §五 后执行 L0 spike。首要产出是 §3.3 的 9p 度量数据，它决定工作区生成物的存放策略，进而影响 L1 的实现。
