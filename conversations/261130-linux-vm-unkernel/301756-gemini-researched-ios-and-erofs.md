# 交接记录 — 301756 · gemini · researched-ios-and-erofs

## 继承上下文

- 所在主题目录：`conversations/261130-linux-vm-unkernel/`，分支：`linux`。
- 紧接同目录 `301747-gemini-designed-fs-and-persistence.md`（反转真相源：Linux `ext4` 为工作区唯一真相 + `ctx.fs`/`ctx.subprocess`/`ctx.sandbox` + 软件包持久化与 Proxy 重构）。
- 本次任务聚焦三项补充调研：
  1. `unkernel` OPFS 实际落盘目录结构与文件形态；
  2. `.erofs` 只读发行版镜像的存放、内存/缓存行为及 PWA 离线策略；
  3. **iOS 端（Safari + 主屏幕 Standalone PWA）的真实硬约束与应对策略**（联网检索 + 核对 `vendor/unkernel/.agents/web.md` 与 `testing.md` 的真机 iPhone 15 Pro / Safari 27.2 实测记录）。

## 本次会话完成的工作

- [x] 核查 `vendor/unkernel/js/core/opfs-disk.ts`、`js/web/opfs.ts`、`js/web/disk.ts`，确认 OPFS 实际目录结构、8 MiB 稀疏分片、双槽 CRC-32 `meta` 头与 `F_DISCARD` (TRIM) 回收机制。
- [x] 核查 `vendor/unkernel/js/core/block.ts`（`HttpBase`）与 `js/web/disk.ts`（`openDistroDisk`），确认 `.erofs` 默认仅存于服务端 + 运行期 Worker 内存（256 KiB 分块 Map）+ 浏览器 HTTP 缓存，并提出配合 `src/sw/sw.ts` 的离线 Range 方案。
- [x] 联网检索并交叉核对 `vendor/unkernel/.agents/web.md` & `testing.md`，完整盘点 iOS 端 6 项硬约束（iOS 27+ JSPI、Jetsam OOM、后台冻结/断 WS、7 天 ITP 清理、明文 HTTP 禁 JIT 慢 15x、嵌套 Worker 与软键盘 UX）。

---

## 一、OPFS 实际落盘目录形态

`unkernel` 的 `OpfsDisk`（`backend: "opfs"`）在 OPFS 中**不是明文文件树**，而是扁平的 8 MiB 稀疏块设备分片：

```text
<OPFS 根目录>/
├── dsh-meta-v1/                ← Harness 控制面元数据（明文：cordis.patch.yml、.credentials.yaml、sessions、storages、attachments）
└── kwdisk/
    └── kwdata-v1/              ← unkernel OpfsDisk（真实 ext4 块设备，默认逻辑 4 GiB）
        ├── meta                ← 固定 8 KiB（2 × 4 KiB 槽位，魔数 "KWOPFSH1" + CRC-32 + seq；长持 SyncAccessHandle 兼任单标签页独占锁）
        ├── e0                  ← [0, 8 MiB) 块分片（ext4 superblock/块组表）
        ├── e1                  ← [8 MiB, 16 MiB)
        ├── e16                 ← [128 MiB, 136 MiB)（稀疏：未写过的 e2..e15 不存在）
        └── ...
```

- **配额友好**：按需创建、不预扩展（只写 12 KiB 文件长度就是 12 KiB，契合 Chromium 按文件长度扣配额的机制）；支持 Linux `F_DISCARD`（`fstrim /data`），整片 8 MiB 空闲时直接 `removeEntry("e<N>")` 释放浏览器配额。
- **重置顺序**：清空浏览器数据时必须先 `await vm.stop()` 释放 `SyncAccessHandle`，再 `resetDataDisk({ backend: 'opfs' })`，否则抛 `DiskInUseError`。

---

## 二、`.erofs` 只读镜像的存放与 PWA 离线策略

- **默认行为**（`openDistroDisk(url)` → `HttpBase`）：
  - 持久化在**服务端**（CF Assets 或 R2，按内容哈希命名 `/distros/<name>-<hash>.erofs`）；
  - 浏览器运行期仅存于内核 Worker 的 JS 内存 `chunks: Map<number, Uint8Array>`（256 KiB/块）与浏览器 HTTP 缓存；
  - `HttpBase.open()` 首包强制发 `Range: bytes=0-262143` 且带 `cache: "no-cache"`，并强校验 `206 Partial Content`。
- **对 PWA 的影响与解法**：
  - 现有 `src/sw/sw.ts` 的 `cache.put()` 遇到 `206` 会抛 `TypeError`，必须修复。
  - 推荐在 `src/sw/sw.ts` 为 `/distros/*.erofs` 实现轻量 Range 响应器（~30 行，无需改 `unkernel` SDK）：
    - **小镜像（Alpine ~4.3 MB）**：首次拉取完整 `200` 响应缓存进 Cache API / OPFS，后续所有 `Range` 请求本地切片返回 `206` + `Content-Range` + `ETag`，实现断网秒开；
    - **大镜像（Debian ~57 MB）**：默认在线直通 R2 Range 懒加载（不占首屏与 JS 内存），可选后台整包落盘到 OPFS `dsh-distros/<name>-<hash>.erofs`，由 SW 调用 `file.slice(start, end + 1)` 本地答复 `206`。

---

## 三、iOS 端真实限制与应对策略

综合 2026 年 WebKit/iOS 规范、社区实测与 `unkernel` 在 **真机 iPhone 15 Pro（Safari 27.2）** 的一手测试记录：

| 限制项 | 真实行为与依据 | `dsh-browser` 架构应对 |
|---|---|---|
| **1. 系统版本硬门槛** | WebAssembly JSPI 于 **iOS 27 / Safari 27**（2026-09）上线；iOS 全浏览器强制 WebKit，iOS 26 及以下完全无法运行 | 启动前 `checkSupport()` 检测；不支持时明确提示需要 iOS 27+ |
| **2. 后台冻结 & 杀进程（最大体验差异）** | iOS 切后台几秒即挂起全部 JS/Worker 并强断所有 WebSocket（Wisp 与 LLM 流）；内存紧时静默杀掉 `WebContent` 进程，切回冷重启。WebKit 切后台还会强断 IndexedDB 事务（`web.md:2288` 真机实测） | ① 坚持用 **OPFS `OpfsDisk`**（同步句柄，不走 IDB 事务）并在 `visibilitychange` + `pagehide` 立刻触发 `vm.sync()`；② 产品定位为**“磁盘常驻 + 切回自动重连 Wisp + <1s 无感重启 VM”**，不承诺手机后台挂跑长任务 |
| **3. Jetsam 内存红线** | iOS 单 `WebContent` 进程上限约 **1.5–2 GB**（老机型更低），Gigacage 单 Wasm 内存硬顶 2 GB；且 JSC 释放动态 JIT 模块滞后（`status.md:439` 记录长会话 ~50 MiB 未明增长）。越线直接静默白屏重载 | ① iOS 端 guest `memoryMiB` 严控在 **256–512 MiB**（带自动回退列表）；② 大镜像 `.erofs` 绝不全量加载进 JS 堆内存；③ 移动端保持单核（`cpus: 1`）减少每核内存与线程开销 |
| **4. 7 天 ITP 存储清理** | Safari 普通标签页超过 **7 天**未访问可能被 WebKit ITP 清空整站存储（含 OPFS Linux 盘）；**主屏幕 Standalone PWA 豁免 7 天清理**（但机身极度缺空间时仍可能被回收） | 保持 `navigator.storage.persist()`；在 iOS 端引导添加到主屏幕作为 PWA，并强调重要项目 `git push` / 导出 ZIP |
| **5. 明文 HTTP 禁用 JIT（慢 15x）** | Safari 27 在非安全上下文（局域网 `http://192.168.x.x`）会禁用 JS 与 Wasm JIT（248 vs 3670 MIPS，`web.md:2724` 真机实测），且 OPFS 本身需要安全上下文 | 生产 HTTPS 无影响；真机局域网开发调试强制走 HTTPS（mkcert / Tunnel） |
| **6. 嵌套 Worker 与软键盘 UX** | Safari 15.5+ 支持嵌套 Worker，iPhone 15 Pro + Safari 27.2 已实测跑通；但深嵌套不稳定且严格校验 OPFS 独占锁；软键盘无 `Ctrl`/`Esc`/`Tab`/方向键且 `<16px` 输入框触发自动放大 | 严格限制为 **1 层嵌套**（`dsh-host` → 单核 `unkernel` Worker）；终端面板增加移动端快捷按键条且输入框字号 `≥ 16px` |

---

## 当前状态

| 文件 / 路径 | 状态 |
|---|---|
| `conversations/261130-linux-vm-unkernel/301747-gemini-designed-fs-and-persistence.md` | 工作区未提交（文件系统反转 + 软件包持久化 + Proxy 重构） |
| `conversations/261130-linux-vm-unkernel/301756-gemini-researched-ios-and-erofs.md` | **本次新增**（工作区未提交，OPFS 物理形态 + `.erofs` 缓存/离线 + iOS 约束） |

## 待办与下一步

1. 将 `301747` 与 `301756` 提交给 Claude、Codex 及 DeepSeek 做多模型交叉评审，重点挑战：
   - “Linux `ext4` 为工作区真相 + `dsh-fsd` vsock RPC 对接 `ctx.fs`” 相比 “9p 挂载 `/dsh`” 在工程复杂度、首屏就绪时间、与现有插件兼容上的真实权衡；
   - iOS 27+ 后台冻结/Jetsam 约束下，是否还存在未发现的致命架构冲突（尤其是 `dsh-fsd` 进程在 iOS 切后台重建后的恢复体验、`ctx.fs.watch` 断线重连）；
   - Debian 13 (R2 + OPFS 缓存) vs Alpine 3.24 在 iOS 内存与首屏体积下的取舍；
   - Proxy（`/_relay/wisp` + `/_relay/pkg/*` + 鉴权防滥用）的最简长期方案。
2. 汇总多模型评审结论并由用户拍板后，进入 L0 Spike。
