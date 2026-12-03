# 交接记录 — 011805 · gemini · diagnosed-fs-and-paths

## 继承上下文

- 线程目录：`conversations/261130-linux-vm-unkernel/`
- 前序记录：
  - 见 `conversations/261130-linux-vm-unkernel/011732-gemini-added-office-cjk-fonts.md`（提交 `2470152`：34 款 Office 度量兼容与中文字体打包及 `office-worker` 挂载）
  - 见 `conversations/261130-linux-vm-unkernel/011742-gemini-unified-wisp-fetch.md`（提交 `39f102c`、`780ab3d`：宿主机自适应 `wisp-fetch` 与边缘路由收敛；当前 `main` `HEAD` 为 `780ab3d`，均尚未 `git push`）

## 本次完成的工作

- [x] **上传 Office 完整字体包至 R2 CDN 并验证边缘缓存**：
  - 将 `distros/wasm/libreoffice.a2006faf7299/`（共 39 个文件，含 `soffice.{wasm,data,cjs,data.js.metadata}`、`prebuilds.json` 及全部 34 款西文/中文字体）上传至 R2 桶 `dsh-browser-distros`，实测 `https://cdn.dsh.1919114.xyz/distros/wasm/libreoffice.a2006faf7299/fonts/*.{ttf,otf}` 返回 `206 Partial Content` 且第二次请求命中 `cf-cache-status: HIT`。
- [x] **完成真实 Agent 运行暴露的两大类问题全链路根因定位**：
  1. **问题 1a — 桥接 CLI 工具未映射到 `/usr/bin`、`/usr/local/bin`、`/bin`**：
     - 根因：`unkernel` 的 `createKernel({ commands })` 执行 `kwbox cmd sync`（见 `vendor/unkernel/guest/src/kwcmd.c:87,180-187`），仅在 `/run/kw/bin/<name>` 下创建指向 `/usr/bin/kwbox` 的符号链接。当 Agent 检查 `/usr/bin/soffice`、`/usr/bin/ffmpeg`，或通过 Python `subprocess.run(..., env={...})` 传入不含 `/run/kw/bin` 的自定义环境（libc `execvp` 回退查找 `_PATH_DEFPATH = "/usr/local/bin:/bin:/usr/bin"`）时，命令无法找到。
     - 机制确认：`vendor/unkernel/guest/src/kwbox.c:109-115` 直接根据 `argv[0]` 的 basename 分发到 `kwcmd_main`（连接 vsock 端口 `1020`），因此在 `/usr/bin`、`/usr/local/bin`、`/bin` 创建指向 `/usr/bin/kwbox` 的符号链接即可零成本原生生效。
  2. **问题 1b — 34 款 Office 与中文字体未映射到 Linux VM `/usr/share/fonts`**：
     - 根因：34 款字体目前仅存在于 R2 的 `libreoffice.<hash>/fonts/` 供 `office-worker.js` 拉取，Linux VM 内部没有对应的 `/usr/share/fonts/dsh/` 与 `fontconfig`（`fc-list`、`fc-match`）。Agent 在 VM 内执行 `fc-list` 或使用 Python `matplotlib` / `Pillow` / `reportlab` 绘图渲染中文时看不到任何中文字体或 Office 度量字体。
  3. **问题 2a — 大文件跨桥读取退化至 `0.5 MB/s`（93MB 耗时 186s、VM load=0）**：
     - 根因：`src/worker/vm/fs-client.ts:93-97` 的 `GuestFsClient.readLoop()` 在每收到一个 `16 KiB` 分片时都执行了全量重分配拷贝：
       ```ts
       const merged = new Uint8Array(buf.byteLength + value.byteLength)
       merged.set(buf, 0)
       merged.set(value, buf.byteLength)
       buf = merged
       ```
       读取单个 `93 MiB` 文件（`5,952` 个 `16 KiB` 分片）在宿主机 Worker JS 线程触发了 $O(N^2)$ 内存分配与拷贝（累计拷贝约 **290 GB** 内存！），导致 JS 线程 100% 卡死在 GC/memcpy 上而 Linux VM 内部 `load` 始终为 `0`。
  4. **问题 2b — 单文件超过 `128 MiB` 写入失败并导致 `dsh-fsd` 断开**：
     - 根因：`src/guest/dsh-fsd.c:1489` 硬编码了 `if (hl > (16u << 20) || bl > (128u << 20)) break;`！当 `ffmpeg` 输出或 `fs.writeAtomic` 写入超过 `128 MiB` 的单帧数据时，`dsh-fsd` 直接跳出主循环退出，客户端收到 `ECONNRESET: dsh-fsd connection closed`。此外，`handle_read` 与 `main` 均一次性对整文件执行 `malloc(to_read)` / `malloc(bl)`，大文件在移动端小内存 VM 中极易触发 OOM。
  5. **问题 2c — `dsh-fsd` 经由 `kwtty` 管道中转的帧切分开销**：
     - 根因：`GuestFsClient.spawn()` 通过 `kernel.spawn('/usr/local/bin/dsh-fsd', [], { pty: false })` 走 `kwtty` 管道。宿主机向 guest 写入时，`vendor/unkernel/js/core/tty.ts:783`（`TTY_MAX_WRITE = 4096`）会把 `100 MiB` 切成 **25,600 个 4 KiB 帧**一次性排入 Promise 队列，并在 guest 内经 `kwtty` 进程二次转发至匿名管道；guest 向宿主机输出时受限于 `OUT_MAX = 16384`。而 `WorkerKernel` 与 `KernelInstance` 均已公开暴露原生 `kernel.vsock`（`64 KiB` virtio-vsock 包 + 硬件级窗口流控，零 `kwtty` 中间进程与管道拷贝）。
  6. **问题 2d — `ffmpeg` WASM 桥的冗余整文件读取、深拷贝与逐字节比对**：
     - `src/worker/modules/ffmpeg/commands.ts:55-60`：`stageInputs()` 未区分输入参数与输出参数；当 `ffmpeg -y -i in.y4m out.mp4` 覆盖已存在的旧 `out.mp4` 时，会先把旧的几十 MB `out.mp4` 从 `dsh-fsd` 读出并塞进 `MEMFS`！
     - `src/worker/modules/ffmpeg/index.ts:18-22`：`prepareRequest` 对刚创建的 `stdin` 与 `files` 又做了一次 `.slice()` 全量拷贝才 `postMessage` transfer。
     - `src/worker/modules/ffmpeg/runner.ts:113,241`：执行结束后 `walkUserFiles()` 把 `MEMFS` 里**未修改的输入大文件**也执行 `fs.readFile(full).slice()` 拷出，再用 JS 循环 `bytesEqual()` 逐字节比对数千万字节！
     - 附注：实测 `@ffmpeg/core` 0.12.10（`--disable-pthreads` 单线程编译）下运行 `libx265` 默认参数会因内部线程池等待而挂起（即测试 Agent 提到的「坏掉的编码器」之一）。
- [ ] 实现上述两类问题的代码修复、测试与重新部署（留给下一个 Agent 执行）。

## 当前状态

| 文件 | 当前状态 |
| --- | --- |
| `src/worker/vm/fs-client.ts` | 存在 `readLoop()` $O(N^2)$ 缓冲拼接、整文件单帧发送及走 `kwtty` 管道开销 |
| `src/guest/dsh-fsd.c` | 存在 `bl > (128u << 20)` 断连硬上限与整文件单次 `malloc` |
| `src/worker/modules/ffmpeg/{index,commands,runner}.ts` | 存在已存在输出文件误读、冗余 `.slice()` 拷贝及 `MEMFS` 输入文件全量拷贝 + `bytesEqual` 逐字节扫描 |
| `scripts/build-alpine-erofs.ts`、`src/worker/vm/boot.ts` | 尚未将桥接命令链接至 `/usr/bin`、`/usr/local/bin`、`/bin`，且 `python-extra.erofs` 尚未内置 34 款字体与预生成的 `fc-cache` |

## 留给下一个 Agent 的待办任务

请遵循 `AGENTS.md`（最简直接方案、不保留无用兼容层、模块化分层、原子提交 + 交接记录），按以下顺序推进：

1. **重构 `dsh-fsd` + `GuestFsClient`：消除 $O(N^2)$ 瓶颈、解除 `128 MiB` 硬上限并切换至原生 `AF_VSOCK` 流（原子提交 1）**：
   - **`src/worker/vm/fs-client.ts`**：
     - 将 `readLoop()` 改为两阶段定长帧状态机：先读满 8 字节帧头 `[hl, bl]`，再一次性分配 `hdrBytes = new Uint8Array(hl)` 与 `body = new Uint8Array(bl)`，后续 `reader.read()` 分片直接按偏移 `set()` 填入目标数组（$O(1)$/分片，零重分配拷贝）。
     - 优先使用 `kernel.vsock?.listen(port, ...)`（选避开 `unkernel` 保留端口 `1019..1024` 的固定端口如 `2048`）配合 `dsh-fsd --vsock 2048` 建立原生 `VsockConnection` 直连（保留无 `vsock` 时的 stdio 回退以便独立测试），彻底绕开 `kwtty` 的 4 KiB / 16 KiB 管道拆包与进程中转。
     - 对大文件读写实现透明分块流式 RPC（阈值如 `CHUNK_BYTES = 4 * 1024 * 1024`）：
       - ` <= 4 MiB` 保持单次 `read` / `writeAtomic` 1-RTT 快路径；
       - `> 4 MiB` 读取：首块获取 `stat.size` 并在宿主机一次性分配 `Uint8Array(total)`，后续按 `offset` + `length = 4 MiB` 循环读取直填目标数组；
       - `> 4 MiB` 写入：新增 `writeBegin`（执行 `open_confined_parent` + `expectedKind`/`expectedVersion` 校验并打开 `.dsh-tmp-*` 返回 `writeId`）→ `writeChunk`（每次写 `<= 4 MiB`）→ `writeCommit`（`fsync` + `renameat`/`linkat` + 返回最终 `stat`）与异常时的 `writeAbort`（关闭并 `unlinkat` 临时文件）。
   - **`src/guest/dsh-fsd.c`**：
     - 支持 `--vsock <port>`（`socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0)` 连接 `VMADDR_CID_HOST` 对应端口，读写该 socket fd 替代 `STDIN_FILENO`/`STDOUT_FILENO`）。
     - 实现上述有界内存（单帧上限如 `8 MiB`，活跃写入槽表）的 `writeBegin` / `writeChunk` / `writeCommit` / `writeAbort` 操作，`dsh-fsd` 峰值堆内存恒定控制在数 MiB 内且彻底消除 `128 MiB` 单文件上限。
   - **单测验证**：在 Vitest 中新增针对 `GuestFsClient` + `dsh-fsd` 的 `160 MiB`（`> 128 MiB`）读写吞吐与完整性回归测试，确认不触发断连且耗时在百毫秒至秒级。

2. **优化 `ffmpeg`（及检查 `office`）WASM 文件桥零冗余拷贝（原子提交 2）**：
   - **`src/worker/modules/ffmpeg/commands.ts`**：在 `stageInputs()` 中解析 `ffmpeg` 参数时，仅对 `-i <path>`（以及 `-filter_script` / `-filter_complex_script` / `-f concat` 等输入文件选项，或 `ffprobe` 的输入文件）执行 `fs.read()`；对末尾输出文件路径仅将其父目录加入 `dirs`，绝不把已存在的旧输出文件读入 `MEMFS`。
   - **`src/worker/modules/ffmpeg/index.ts`（及 `office/index.ts`）**：当 `Uint8Array` 独占底层 `ArrayBuffer`（`byteOffset === 0 && byteLength === buffer.byteLength`）且调用方不再复用时，直接 transfer 原 `buffer`，省去 `93 MiB` `.slice()` 克隆。
   - **`src/worker/modules/ffmpeg/runner.ts`**：在 `core.FS.writeFile(file.path, file.data)` 后记录该 `MEMFS` 节点的初始引用/时间戳与长度（如 `core.FS.lookupPath(file.path).node` 的 `timestamp` 与 `contents`）；`walkUserFiles()` 收集输出时若节点未发生变化则直接 $O(1)$ 跳过，彻底移除对未修改输入文件的 `fs.readFile().slice()` 与 `bytesEqual()` 逐字节扫描。
   - （可选顺手修复）评估 `@ffmpeg/core` 单线程环境下 `-c:v libx265` 默认卡死问题：若用户未显式传 `-x265-params` 时在 `commands.ts` 或 `runner.ts` 自动注入单线程安全参数（需先用单测实测 `-x265-params pools=none:frame-threads=1` 是否即可正常编码退出）。

3. **将 CLI 工具与 34 款字体完整映射至 Linux VM 标准路径（原子提交 3）**：
   - **CLI 标准路径映射（`scripts/build-alpine-erofs.ts` + `src/worker/vm/boot.ts`）**：
     - 在 `alpine-core.erofs` 构建阶段为 `ffmpeg`、`ffprobe`、`soffice`、`libreoffice`、`dsoffice` 创建 `/usr/bin/<cmd> -> /usr/bin/kwbox`、`/usr/local/bin/<cmd> -> /usr/bin/kwbox` 与 `/bin/<cmd> -> /usr/bin/kwbox` 符号链接；
     - 同时在 `src/worker/vm/boot.ts` 的 `INIT_SCRIPT`（挂载 `/usr` overlayfs 之后）遍历 `/run/kw/bin/*` 同步补齐 `/usr/bin/` 与 `/usr/local/bin/` 下的 `kwbox` 符号链接，确保动态注册的命令在 `PATH=/usr/bin:/bin` 或绝对路径调用下均一致可用。
   - **Linux VM 字体与 Fontconfig 映射（`scripts/build-alpine-erofs.ts`）**：
     - 在 `python-extra.erofs` 中安装 `fontconfig`，调用 `ensureOfficeFonts()` 将全部 34 款字体拷入 `/usr/share/fonts/dsh/`（在 `classifyPythonBucket` 中放入尾部冷桶，使不读字体的会话保持 `0 B` 字体块下载）；
     - 写入 `/etc/fonts/local.conf`（与 `src/worker/modules/office/runner.ts` 保持一致的西文/中文 `<alias>` 替换规则，并指定 `<cachedir>/usr/lib/fontconfig/cache</cachedir>`），在镜像打包前执行 `fc-cache -f` 预生成缓存，使 VM 内 `fc-list`、`fc-match "Microsoft YaHei"` 毫秒级返回且零网络拉取；
     - 在 Python `matplotlib` 配置中将 `Noto Sans SC`、`Carlito`、`Liberation Sans` 加入 `font.sans-serif` fallback 并设置 `axes.unicode_minus: False`，让 Python 中文图表开箱即用。

4. **全量构建、R2 上传与线上部署验证（切勿 `git push`）**：
   - 运行构建时务必显式带上 CDN 环境变量：
     ```bash
     DSH_DISTROS_BASE=https://cdn.dsh.1919114.xyz/distros npm run build
     ```
     （注：前序并行提交 `780ab3d` 部署时若未传 `DSH_DISTROS_BASE` 会回退到相对路径，重新带该变量构建部署可确保所有大镜像/WASM 走 `cdn.dsh.1919114.xyz`。）
   - 将新生成的 `dist/distros/python-extra.<new-hash>.erofs` 上传至 R2 `dsh-browser-distros`（带 `--cache-control "public, max-age=31536000, immutable" --remote`）。
   - 执行 `npx wrangler deploy --containers-rollout=none` 更新线上 Worker 与静态资源（保持运行中的 `WispContainer` 实例不中断）。

## 关键决策

| 决策 | 原因 |
| --- | --- |
| `dsh-fsd` 改走原生 `AF_VSOCK` + `4 MiB` 分块流式读写，而非仅调大 `128 MiB` 阈值 | 单纯调大 `bl` 上限仍会导致宿主机与移动端 Linux VM 双侧一次性 `malloc` 数百 MB 并受限于 `kwtty` 4 KiB 管道拆包；流式分块 + 原生 `vsock` 同时解决吞吐（提升百倍以上）、内存峰值（恒定 `< 8 MiB`）与文件大小无上限三个问题。 |
| 字体放入 `python-extra.erofs` 冷桶并预建 `fc-cache`，而非每次启动从宿主机复制进 ext4 | 复用现有按需 HTTP Range 只读块设备机制：不占用用户 OPFS 配额、零冷启动开销、`fc-list` 仅读几十 KB 缓存即可看到全部 34 款字体，真正渲染时才按需拉取对应字体的压缩块（~3–4 MiB）。 |
| 通过 `/usr/bin/<cmd>`、`/bin/<cmd> -> /usr/bin/kwbox` 暴露桥接命令 | 复用 `unkernel` 既有 `kwbox` 多合一入口设计，零额外二进制体积，兼容硬编码路径与精简 `PATH` 子进程。 |

## 阻塞项

- （无）

## 建议下一步

先从 `src/worker/vm/fs-client.ts` 与 `src/guest/dsh-fsd.c` 入手实现定长帧读取状态机、原生 `vsock` 直连与 `4 MiB` 分块流式读写，并用 `> 128 MiB` 文件读写单测验证吞吐与稳定性。
