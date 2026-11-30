# 交接记录 — 301805 · claude · reviewed-fs-and-ios

> 本文件由本机 `claude` CLI（只读 `plan` 模式，直接核对源码 `vendor/unkernel/.agents/status.md`、`js/core/vsock.ts`、`src/sw/sw.ts`、`vendor/deepseek-harness/packages/ssh/ssh/README.md`）对 `301747` 与 `301756` 的独立交叉评审原文归档。

# 独立架构评审：301747 / 301756 方案

我核对了以下源码：`vendor/unkernel/.agents/status.md:96-111`、`vendor/unkernel/js/core/vsock.ts`、`src/sw/sw.ts`、`vendor/deepseek-harness/packages/ssh/ssh/README.md`。没有修改任何文件，计划文件也没写。

**总体结论**：方向对（以 ext4 为工作区真相），但这套方案低估了三件事：vsock 延迟、守护进程的工作量、VM 不可用时 UI 怎么办。持久化部分有一个真漏洞（ABI 漂移），也有几处过度设计。另外两份文档在"预装还是薄底座"上互相矛盾，需要拍板。

---

## 1. 文件系统反转：更优，但不是"零补丁、几百行"

**结论：采纳。** 符号链接缺失、9p 小文件性能悬崖、两份内存副本、凭证过滤，这四个问题是结构性的，只有让 ext4 当真相源才能一次消掉。下面是被低估的坑。

**① 20 ms 延迟没有消失，只是换了位置。**
- `status.md:96-111` 写明，guest 繁忙时，worker 模式下**所有 vsock 包**都要等内核让出，约 20 ms 一次。dsh-fsd 走的也是 vsock。
- 所以 agent 在 `npm i` 期间调用 read/edit/list，或者 Files 面板展开目录，每一次 RPC 都要等约 20 ms。
- 上游提出的修复是共享环形缓冲，依赖 SharedArrayBuffer，也就是要跨源隔离（COOP/COEP）。
- 因此单核、非隔离的前提下，这是长期常量。**RPC 必须设计成粗粒度**：`list` 一次带回 stat、`read` 整个文件、patch 一次往返。不能照搬 POSIX 那种逐个调用的接口。

**② "与 `packages/ssh` 同构、零上游补丁"只在概念上成立，代码复用不了。**
- 上游 helper 是 Node 程序（`launch: executable | node-script`），传输层是 OpenSSH 子进程（`ssh/README.md:41,62`）。浏览器里没有 OpenSSH；在 guest 里跑 Node helper，在模拟 CPU 上的内存和冷启动代价都太高。
- 所以 dsh-fsd 实际上是**重写上游 helper 协议**：resolve/targetKey、policy、patch、move 的部分成功结果、watch、终端活动观察，host 侧还要写三个 provider。
- "300–500 行 C"低估了一个数量级。按"一个模块 + 一个 guest 二进制 + 一条构建链"来做预算。

**③ 可用性被绑在 VM 上。**
- JS 侧读不了 ext4。VM 没启动、OOM 或崩溃时，Files 面板、交付物、附件全部不可见。
- iOS 进程被杀、切回冷启动时，看到文件要先等 VM 启动。
- 第二个标签页被 OPFS 独占锁挡住，**连只读查看都做不到**。这是产品层面的退化，必须明确接受，并做"VM 启动中 / 已被其他标签页占用"的 UI 状态。

**④ 强制执行点分裂。** 301747 让 host 侧的 `UnkernelFileSystem` 判断 policy，进程用 bwrap 隔离。这是两套路径解析，存在 symlink 逃逸和 TOCTOU 风险。
- 应该把 policy 下沉到 guest 守护进程，用 `openat2(RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS)` 做解析。
- host 只负责翻译 `FsError`。

**⑤ inotify 不递归。** 打开 `node_modules` 或 `.git` 的监听会耗尽 watch 配额。只监听 `ctx.fs.watch` 实际订阅的那个目录，不要在工作区根做递归监听。

**⑥ 附件仍走只读 9p，多了一个实体。** 附件直接经 dsh-fsd 写入 `/data`，**彻底不挂 9p**，传输通道只保留 vsock 一条。

**⑦ 整盘是不透明块。** ext4 一旦损坏，所有工作区一起丢（以前是 OPFS 里的明文文件）。需要接上 unkernel 的 safe mode 和 fsck，并把"导出 ZIP"放到主路径上。

## 2. 软件包持久化：一个真漏洞，两处过度设计

**漏洞：ABI 漂移。** "重置 upper 后 `/data/user` 和工作区 100% 完好"这句话不成立。
- `.venv` 绑定的是 `/usr/bin/python3.x`，`pip --user` 装的 C 扩展、npm 原生模块链接的都是 upper/lower 里的系统库。
- 基础镜像一升级 Python 小版本，所有 venv 和原生模块都会坏。
- 文档要明确写出"数据保留，环境可能需要重建"，不要承诺"无损"。

**漏洞：包数据库遮蔽（文档已发现，但治理方式不对）。**
- 被遮蔽的不只是数据库，copy-up 到 upper 的旧库文件也会和新 lower 混成不一致的版本组合。
- **正解**：upper 和 imageId 绑定。lower 变化时，新建 upper，再重放用户装过的包。不要让旧 upper 叠在新 lower 上继续用。

**过度设计：持续同步包清单。**
- Alpine 的 `/etc/apk/world` 本身就是清单；Debian 可以在升级时从旧 upper 里执行 `apt-mark showmanual`。
- 只在镜像切换那一刻计算差集即可，不需要每次安装后挂钩子同步 `/data/pkg-manifest`。

**过度设计：一组环境变量矩阵。**
- `NPM_CONFIG_PREFIX`、`PYTHONUSERBASE`、`UV_TOOL_DIR`、`GOPATH`……
- 改成**`HOME=/data/home`**：`~/.local`、`~/.cache`、`~/.npm`、`~/.cargo` 默认都会落在 `/data` 上。另外只补一个 `npm_config_prefix=~/.local`。

**遗漏：配额耗尽。** OPFS 写入失败 → ext4 I/O 错误 → 文件系统被 remount 成只读。这条路径的检测和提示必须设计，`navigator.storage.estimate()` 解决不了这个问题。

## 3. iOS：选 Alpine，而且只选一个

- **只做一个发行版。** "Debian 走 R2 + Alpine 过渡"就是两套镜像、两套测试，违反 AGENTS.md。
- **选 Alpine，构建一个预装工具的 dsh 镜像**（沿用 301710 §3.4），理由有三：
  1. 4–10 MB 可以整包离线缓存。iOS 被杀进程后冷启动、又没网时，Debian 的按需 Range 加载直接失效。
  2. 内存更小，更接近 Jetsam 的红线。
  3. glibc 长尾缺口（matplotlib、scikit-learn、pymupdf）走 `apk add py3-*` 即可覆盖；必要时加 `gcompat`。
- **"薄底座"与"预装"的矛盾这样裁决**：现有对等工具链预装进 erofs。它不可变、不占配额、重置后还在；用户自己装的包才进 upper。这也让 §2 的"upper 绑定 imageId"成本最低。
- **被漏掉的 iOS 坑：**
  - **bfcache 持锁。** 页面进入 bfcache 时，旧页面可能还持有 `SyncAccessHandle`，新加载会撞上 `DiskInUseError`。`pagehide(persisted)` 时要停 VM 并释放锁，`pageshow` 时再重新获取。
  - **主屏幕 PWA 与 Safari 标签页的存储很可能是隔离的。** 如果属实，"引导用户添加到主屏幕"等于给了一块空盘，迁移只能靠导出/导入。我没有核实这一点，必须实机验证。
  - **内核 Worker 里的 `HttpBase` chunk Map 是否有上限**，要核查。如果无界，大镜像会被逐步读进 JS 堆，触发 Jetsam。
  - `vm.sync()` on `pagehide` 作用有限：iOS 给的时间极短，真正的保障是 `commit=1` 加 journal。不用为它设计更多机制。

## 4. Proxy：Range 切片不是最简解

- **`sw.ts` 确实会坏**：`sw.ts:81` 在 `res.ok` 时执行 `cache.put(req.url, res.clone())`，206 也算 ok，于是 put 会 reject。
- 但用 SW 来模拟 Range 不是最简解。镜像是 Alpine 小镜像时，**先整包下载到 OPFS，再把本地 File/Blob 作为块设备交给 unkernel**。SW 只需要对 `/distros/` 直接放行。
  - L0 要核实 `openDistroDisk` 或块层接口是否接受本地来源。
  - 如果不接受，再退回 SW 切片方案。
- **`/_relay/pkg/*` 有价值，但要收窄：**
  - 只允许一份主机白名单（Alpine CDN、registry.npmjs.org、pypi.org、files.pythonhosted.org），否则就是一个开放代理。
  - apk 索引有签名，所以 HTTP 下完整性仍有保障。
  - npm 和 pip 需要把 registry/index 指向 `http://` 镜像地址；pip 还要配 `trusted-host`。
  - 有了它，L1 不需要 Wisp。
- **砍掉 DoH 的 `lookup`。** Wisp 协议本身就把主机名交给服务端解析，guest 拿到 `198.18/15` 的假 IP 不影响 TCP。真实 DNS 是多出来的实体。
- **本地 Wisp 不要手写 80 行协议实现。** 按 AGENTS.md，用现成的 wisp-js 或 wisp-server-node。
- **HMAC token 的签发方不明。** 用 API Key 的匿名用户没有登录态。WS 握手时用 Turnstile 加每 IP 限速，比 HMAC 更现实。
- **补齐 `/_relay/fetch` 的 SSRF 防护**：同意，与 VM 无关，应该先单独做。

## 5. 拍板与 L0

**推荐架构（一句话）：** 控制面留在 `dsh-host`。执行世界是单核 unkernel，跑预装工具的 Alpine dsh 镜像（整包离线），`/data` ext4 是工作区唯一真相。host 和 guest 之间**只有 vsock 一条通道**：进程和 PTY 用 `vm.spawn`，文件用一个粗粒度 RPC 的 guest 守护进程，policy 在 guest 里执行（openat2 + bwrap）。不挂 9p。
- `HOME=/data/home`。
- upper 与 imageId 绑定，镜像切换时重放 `world`。
- 网络：L1 用 `/_relay/pkg`（白名单）+ `fetchRoutes`，Wisp 推迟到 L3。

**L0 清单（每项都要产出数据或明确的通过/失败）：**
1. **vsock RPC 延迟**：在 guest 里跑一个 echo 守护进程，分别测空闲时和 `apk add` / 忙循环期间的 p50/p99。这个数字决定 RPC 的粒度。
2. **iOS 27 真机 + Playwright WebKit**：
   - 嵌套 `createKernel({worker:true,cpus:1})` 能启动，OPFS 盘刷新后数据仍在。
   - bfcache 往返不报 `DiskInUseError`。
   - Safari 与主屏幕 PWA 的存储是否隔离。
   - 跑 python 生成 docx 和 `npm i` 时的峰值内存（Jetsam）。
3. **守护进程原型**：实现 stat、list(+stat)、read、writeAtomic、单目录 inotify，以及 openat2 越权拒绝。记录二进制大小、RSS、冷启动时间，并确定实现语言和构建链。
4. **Provider 替换**：在 `pack-dist.ts` 的 profile 里替换 fs-local、subprocess-local、sandbox-local，确认不需要改上游。同时核查上游 sandbox 插件对 EACCES 和 EROFS 的文案匹配，以及 `tests/e2e.spec.ts` 的三档权限是否通过。
5. **Alpine dsh 镜像**：构建流程跑通并记录体积；**断网**状态下从本地缓存冷启动成功；确认 unkernel 是否接受本地 File 作为 distro 盘。
6. **bwrap**：在 guest 内验证 user namespace 能用，`--ro-bind` / `--bind` 生效。

**需要你拍板的两点：**
- 是否接受"第二个标签页完全不可用、VM 未就绪时看不到文件"这个产品退化？
- 是否接受"只做 Alpine、Debian 不做"？
