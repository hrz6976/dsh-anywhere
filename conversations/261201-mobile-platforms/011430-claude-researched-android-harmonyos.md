# 交接记录 — 011430 · claude · researched-android-harmonyos

> 本文件由本机 `claude` 撰写：两个只读调研子代理分别检索 Android 与 HarmonyOS 的最新公开资料，再由本会话核对仓库源码与关键事实。
> - 核对过的源码：`src/worker/vm/boot.ts`、`src/shared/protocol.ts`、`src/edge/worker.js`、`src/edge/wisp-server.mjs`、`vendor/unkernel/README.md`、`vendor/unkernel/js/core/{devices,net-wisp}.ts`。
> - 抽查过的事实：OpenHarmony `ArkWebEngineVersion` 枚举原文、crates.io 上 `wisp-mux` 的版本。
> 范围只含技术，不涉及上架、法务和备案。没有修改任何代码。
> 标注：**[V]** 有来源可查；**[I]** 推断，必须真机验证。

---

## 0. 结论速览

| 平台 | 今天能否跑 VM | 关键约束 | 建议 |
|---|---|---|---|
| Android（有 GMS） | ✅ 能 | WebView 跟随 Chrome 更新，M137 起默认开启 JSPI | 先做 PWA，再做原生 WebView 壳 |
| Android（国内无 GMS 的 ROM） | ⚠️ 不确定 | 系统 WebView 版本不透明，华为 `com.huawei.webview` 有 M99 的报告 | 启动时探测 JSPI，不满足就明确提示 |
| HarmonyOS 6.0 / 6.1 | ❌ 不能 | ArkWeb 是 M132，早于 M137；没有可注入 V8 flag 的接口 | 走降级方案（见 §4），或者不支持 |
| HarmonyOS 7.0（API 26） | 🟡 很可能能 | ArkWeb 是 M144，理论上 JSPI 默认开启，但华为没有任何文档提到 JSPI | 优先真机验证；发布时装机率约 4.65% |
| 任意平台开启「坚盾守护模式」 | ❌ 不能 | 该模式下 ArkWeb 禁用 Wasm、JIT 和 Service Worker | 检测到就显示不支持页 |

**全文最重要的一条**：所有原生壳统一采用「回环同源」架构。
- 原生侧在 `127.0.0.1:<固定端口>` 上同时提供 `dist/` 静态资源和整套 `/_relay/*`。
- WebView 直接加载 `http://127.0.0.1:<port>/`。
- 前端代码零改动，因为 `RELAY` 默认就是同源的 `/_relay`。
- 详见 §3。

---

## 1. 硬约束（来自仓库）

- **JSPI**：VM 的上下文切换依赖 `WebAssembly.Suspending`，没有降级路径。
  - 支持矩阵：Chrome 137+、Firefox 153+、Safari/iOS 27+（`vendor/unkernel/README.md:201-206`）。
  - 顺带修正此前对 iOS 的判断：iOS 端最低要求 iOS 27。
- **unkernel 的 Wisp 客户端**是自研的 Wisp v1 实现（`vendor/unkernel/js/core/net-wisp.ts:3`），不是 wisp-js。服务端只需讲 v1。
- **`buildNetSpec()`**（`src/worker/vm/boot.ts:144-162`）的依赖不止 `/wisp/`：
  - 还把 Alpine、npm、PyPI 的明文 HTTP 路由到 `${relayBase}/pkg/*`。
  - 账号 API 走 `/_relay/{platform,harness}`，CORS 代理走 `/_relay/fetch`。
  - 完整契约见 `src/edge/worker.js:79-83`。
  - 原生壳要替代的是整个 `/_relay`，不只是 Wisp。
- **服务端策略**（`src/edge/wisp-server.mjs:19-32`）：只允许 TCP，禁止私网和回环地址，封禁 25/465/587 端口，每个主机 64 条流、总计 256 条。原生实现要逐条复刻。
- **`isLoopbackHttpOrigin()`**（`src/shared/protocol.ts:92`）：DeepSeek 接受回环 HTTP 源作为 OAuth 回调源。回环同源架构下，登录回调可以直接工作 [I]。

---

## 2. Android（Android 16/17，Chrome 及 WebView 当前稳定版）

### 2.1 JSPI 与 WebView 分布
- [V] Chrome 137 起，桌面、Android 和 Android WebView 均默认开启 JSPI。Chrome for Android 137 于 2025-05-27 发布；M123–M131 期间是 origin trial。
  - https://groups.google.com/a/chromium.org/g/blink-dev/c/w_jCD4gf7Bc
  - https://github.com/web-platform-dx/developer-signals/issues/521
- [I] 没有发现 WebView 专属的开关差异，有 GMS 的设备默认满足。
- [V] 华为 EMUI 和无 GMS 机型的系统 WebView 是 `com.huawei.webview`。有 Mate30 上是 M99 的报告，最新版本对应的 Chromium 版本无公开信息。
  - https://github.com/JonaNorman/WebViewUpgrade
- [V] 小米、OPPO、vivo 国内 ROM 的 WebView 版本和更新渠道均无公开文档。
  - https://openpwa.net/compatibility/cn-vendor-browsers/
- [V] 微信 XWeb 生产环境是 Chromium 138。与原生壳无关，但说明在微信内打开 PWA 页面也大概率有 JSPI [I]。
- 自带 WebView 方案（WebViewUpgrade）：[V] 可行，[I] 但脆弱，且增加约 100 MB。**不建议**。

### 2.2 内存
- [V] 64 位 Chromium 的 wasm32 上限是 4 GB。Memory64 自 Chrome 133 起默认开启。
  - https://v8.dev/blog/4gb-wasm-memory
- [I] 真正的上限是低内存查杀（LMK）：renderer 是独立进程，后台时最先被杀。3–4 GB 内存的机型上，约 1 GB 的 VM 后台大概率会被杀。guest 内存要保守，内存增长要懒分配。
- 未找到 Android 单 renderer 的内存上限数据，需要真机测。

### 2.3 存储与 Service Worker
- [V] OPFS 和 `createSyncAccessHandle` 自 WebView 109 起可用。
- [V] WebView 不支持 `persistent-storage` 权限名。`persist()` 的行为未知。数据在应用私有目录，卸载或清除数据时丢失，不会被站点淘汰策略回收 [I]。
- [V] 用 `WebViewAssetLoader`（`appassets.androidplatform.net`）时，SW 发起的请求要另外注册 `ServiceWorkerControllerCompat` 的拦截。
  - https://github.com/tauri-apps/wry/issues/1710
  - 采用 §3 的回环同源方案后，这个问题不存在。

### 2.4 回环网络
- [V] 从 https 页面连 `ws://127.0.0.1` 不算混合内容，因为回环属于「潜在可信」。
- [V] Chrome 的本地网络访问提示（LNA）：Chrome 142 起默认开启，145 起拆成 `local-network` 和 `loopback-network` 两项。
  - **WebView 中该权限恒为允许**，改为继承宿主 App 的 Android 本地网络权限。
  - https://blog.openreplay.com/chrome-local-network-access-lna-permission/
  - 结论：TWA 会弹窗，WebView 壳不会。
- [V] Android 17 上，targetSdk 37 的 App 访问局域网需要 `ACCESS_LOCAL_NETWORK` 权限；targetSdk ≤36 隐式拥有。
  - https://developer.android.com/privacy-and-security/local-network-permission
  - [I] 文档没提回环地址，需要真机确认 127.0.0.1 是否豁免。
  - **先锁定 targetSdk 36。**
- [V] API 28 起默认禁止明文流量。需要在 `network_security_config` 中只对 `127.0.0.1` 放行明文。
- [I] `addWebMessageListener` 和 `JavaScriptReplyProxy` 只在 frame 中可用，Worker 拿不到；`shouldInterceptRequest` 拦不了 WebSocket。回环是最简单的传输方式。

### 2.5 后台执行（Android 相对 iOS 的主要优势）
- [V] 前台服务（FGS）：targetSdk 15+ 时，`dataSync` 每 24 小时累计 6 小时，超时触发 `onTimeout()`，不停止就崩溃。`specialUse` 没有系统时限 [I]。
  - https://developer.android.com/develop/background-work/services/fgs/service-types
- [V] Android 16：与 FGS 并行运行的 job 也计入 job 配额。
- [V] WebView 默认不节流后台 JS。`pauseTimers()` 作用于整个进程，**VM 运行期间禁止调用**。
- [V] `setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, false)` 可以保住 renderer 的优先级。脱离视图层级的 WebView 会降到 WAIVED。必须处理 `onRenderProcessGone`。
- [I] 做法：FGS（`specialUse`）+ 保持 WebView 挂载在视图树上 + IMPORTANT 优先级。国产 ROM 的省电策略仍可能杀进程，要分别实测。

### 2.6 壳形态
- **TWA**：内核是最新的 Chrome，但 App 进程里没有原生代码，回环会触发 LNA 弹窗，也没有 FGS 控制。不适合。
- **Capacitor**：不带来必需能力，只是多一层依赖。不采用。
- **纯 androidx.webkit WebView 壳**：采用。

---

## 3. 推荐架构：回环同源（Android、HarmonyOS、iOS 通用）

```
原生壳（Kotlin / ArkTS / Swift）
  ├─ 启动 Rust 核心：listen 127.0.0.1:<固定端口>
  │    ├─ GET /…                 → 内置 dist/ 静态资源
  │    ├─ /_relay/wisp/          → Wisp v1 服务端（策略同 wisp-server.mjs）
  │    ├─ /_relay/pkg/<repo>/…   → 白名单包镜像
  │    ├─ /_relay/{platform,harness}/… → DeepSeek 账号 API
  │    └─ /_relay/fetch?url=…    → CORS 代理
  └─ WebView 加载 http://127.0.0.1:<port>/
```

这样做的原因：
1. **前端零改动。** `RELAY='/_relay'` 按同源解析（`src/shared/protocol.ts:63-70`）。这是 `/_relay` 契约的第三个实现，前两个是 `src/edge/worker.js` 和 `scripts/serve.mjs`。
2. **页面是安全上下文** [I]。`http://127.0.0.1` 属于潜在可信源，SW、OPFS 和 COOP/COEP 都按标准 Chromium 行为工作，不涉及自定义 scheme 能否注册 SW、混合内容、LNA 等问题。
3. **一份策略代码。** private IP 封禁等规则只维护一处。

代价与对策：
- **端口必须固定。** 存储按「源」划分，源包含端口，换端口等于换一套存储。端口被占用时只能报错，不能随机换。
  - 选一个冷门端口，启动时若发现被占用，检查占用方是不是自己的旧实例。
- **其他 App 也能连这个回环端口。**
  - 对 `/_relay/wisp`、`/_relay/fetch` 至少要校验 `Origin`。
  - 更严格的做法：原生侧在文档开始时注入一个每次启动生成的令牌，前端带在请求头或子协议里。这需要改前端，留作第二步。
- **iOS 侧**：WKWebView 加载 `http://127.0.0.1` 需要 ATS 的 `NSAllowsLocalNetworking`。WebKit 是否把它当安全上下文（影响 SW 和 OPFS）要实测 [I]。如果不行，iOS 退回到 `WKURLSchemeHandler` 加回环 Wisp 的方案。

### Rust 核心
- [V] crates.io 上 `wisp-mux` 最新是 **5.1.0（2024-08-09，LGPL-3.0）**。6.0（MIT，在 epoxy-tls `multiplexed` 分支）未发布，只能按 git rev 固定。参考实现 `epoxy-server` 是 AGPL，只能参考不能拷贝。
- **建议：自己手写 Wisp v1 服务端，不依赖 wisp-mux。**
  - 理由：unkernel 客户端只讲 v1；v1 只有四种包（CONNECT/DATA/CONTINUE/CLOSE），服务端只有几百行；同时避开未发布版本和许可证问题。
  - 运行时用 tokio 加一个 WebSocket crate，HTTP 用 hyper，出站 HTTPS 用 rustls。
- 预估体积 [I]：stripped 之后每个 ABI 1.5–3 MB（含 HTTPS 客户端）。
- 绑定方式：
  - Android：`cargo-ndk` + JNI，接口只有 `start(port) / stop()`。
  - HarmonyOS：[V] `aarch64-unknown-linux-ohos` 是 Tier 2 target；ohos-rs（`napi-ohos`）默认用 tokio。https://github.com/ohos-rs/ohos-rs
  - iOS：静态库。

---

## 4. HarmonyOS（HarmonyOS 5/6/7）

### 4.1 ArkWeb 内核（已对照 OpenHarmony 文档原文核实）
- [V] 内核版本：4.1–5.1 是 M114；6.0 默认 M132（可选 M114）；6.1 是 M132；7.0（API 26）默认 M144（可选 M132）。
  - https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/reference/apis-arkweb/capi-native-interface-arkweb-h.md
- [V] `ArkWebEngineVersion` 枚举：`SYSTEM_DEFAULT=0`、`ARKWEB_M114=1`、`ARKWEB_M132=2`、`ARKWEB_M144=3`（26.0.0 起）、`ARKWEB_EVERGREEN=99999`（API 23 起，6.1 及之后生效）。
  - ArkTS 接口：`WebviewController.setActiveWebEngineVersion()`。NDK 接口：`OH_NativeArkWeb_SetActiveWebEngineVersion`。
  - 必须在 Web 引擎初始化前调用。只能在系统已有的内核之间选择，**拿不到更新的内核**。
- [V] 新内核只随系统大版本发布，没有发现 ArkWeb 独立更新的证据 [I]。
- [V，缺失] 华为文档完全没有提到 JSPI，也没有任何传入 V8 或 Blink 启动参数的接口。
- [V] 7.0 / SDK 26.0.0 于 2026-08-29 发布，当时装机率约 4.65%。https://www.ithome.com/0/996/013.htm
- **可行性判断**：6.x 不能跑。7.0 很可能能跑，前提是华为没有关掉 JSPI。

### 4.2 能力
- [V] Service Worker：`setServiceWorkerWebSchemeHandler`、`warmupServiceWorker`（API 12+）。自定义 scheme 可以设为 SECURE、FETCH_ENABLED 等，但能否在自定义 scheme 上注册 SW 没有文档 [I]。回环同源方案可以绕开这个问题。
- [I] OPFS、Worker、Worker 里的 WebSocket、IndexedDB：没有 ArkWeb 专门的文档。Chromium 在 M102 之前就有，M132/M144 应该都在。
- [V] **坚盾守护模式**是用户可开启的系统模式，开启后 ArkWeb 禁用 WebAssembly、JIT 和 SW（原因是「WebAssembly 依赖 JIT」）。需要检测并显示不支持页。
  - https://harmonyosdev.csdn.net/68916e37a6db534ba2bece88.html
- [I，较强] 普通模式下 ArkWeb 的 V8 在系统渲染进程中运行，并且开启 JIT。坚盾模式的说明反过来印证了这一点。第三方 App 自身的 JIT 受 `ALLOW_WRITABLE_CODE_MEMORY`（ACL 权限，仅 PC/2in1/平板）限制，但这个限制**不作用于 ArkWeb 自己的 V8**。需要用 CPU 基准对比同一 SoC 上的 Chrome 来确认。
- [V] 华为浏览器的 PWA 支持（manifest 安装、standalone、SW）没有文档；「添加到桌面」只是快捷方式。https://openpwa.net/reference/platforms/harmonyos/

### 4.3 原生网络
- [V] `socket.constructTCPSocketServerInstance()` 可以监听 127.0.0.1，只需要 `ohos.permission.INTERNET`。
- [V] `webSocket.createWebSocketServer()`：API 19 起提供，但 API 23 起才覆盖全部设备类型。
  - https://developer.huawei.com/consumer/cn/doc/harmonyos-references/js-apis-websocket
  - 只用 ArkTS 也能实现最小的 Wisp。但还要实现 `/pkg`、`/fetch` 和静态资源服务，所以仍然推荐 Rust 核心。

### 4.4 后台执行
- [V] 长时任务类型包括 DATA_TRANSFER、AUDIO_*、LOCATION、TASK_KEEPING（API 21+，仅 PC/2in1）等。系统会校验 App 是否真的在执行声明的任务。DATA_TRANSFER 要求用实况窗显示进度，且 10 分钟无进度会被取消。
  - https://raw.githubusercontent.com/openharmony/docs/master/zh-cn/application-dev/task-management/continuous-task.md
- [I] 手机上后台长时间运行 agent 基本不可行，最多在有真实下载进度时用 DATA_TRANSFER。2in1 设备可以用 TASK_KEEPING。

### 4.5 先例
- [V] HiSH（QEMU + Alpine）：应用市场版本因政策没有 JIT，手机上用 TCI 解释执行。https://github.com/harmoninux/HiSH
  - 这说明 **原生 QEMU 路线在手机上很慢**，反而突显了「在 ArkWeb 的 V8 里跑 Wasm」这条路线的优势。
- [V] `fellow99/dsh-desktop-ark`：在 HarmonyOS 2in1/平板上用系统 ArkWeb 跑 DeepSeek Harness 的 Web UI，并在同一进程内嵌 Node。**值得确认它和本项目以及「dsh-go」的关系**，有可能可以复用。
  - 同作者的 https://github.com/fellow99/pi-desktop-ark 记录了手机上 ACL 权限显示已授予，但 App 自有 JIT 仍然 SIGTRAP。

### 4.6 JSPI 不可用时的降级（6.x）
| 方案 | 做法 | 代价 |
|---|---|---|
| A. Asyncify | 用 Binaryen Asyncify 重新编译 unkernel 内核 | 体积和速度都有明显损失；属于对上游的大改动 |
| B. 同步内核加 Atomics | 内核 Worker 同步运行，用 `Atomics.wait` 阻塞；另一个辅助 Worker 做异步 I/O | 需要 SAB/COI（回环同源可以提供）；要大改 unkernel 的 worker 拆分 |
| C. 原生 VM | 走 HiSH 的路线 | 手机上没有 JIT，非常慢 |
| D. 远程 VM | 服务器上跑 VM | 违背「100% 本地」定位 |

A 和 B 都和「对上游补丁最小」的原则冲突，需要明确拍板。**建议：只支持 7.0+，6.x 显示不支持页**；7.0 的普及度随时间自然上升。

---

## 5. 真机验证清单（按优先级）

**HarmonyOS 7.0 手机 + 6.1 手机（对照组）**
1. 在主线程和 Dedicated Worker 里分别检查 `typeof WebAssembly.Suspending`、`WebAssembly.promising` 是否存在，并真正调用一次包装过的导出函数。
2. `setActiveWebEngineVersion(ARKWEB_EVERGREEN)` 在 7.0 上是否生效，以及内核版本号的读数。
3. Wasm CPU 基准：同一 SoC 上对比 Chrome，确认 JIT 层级。
4. 内存上限：VM 达到实际规模时，渲染进程是否被 OOM 杀掉。
5. 在 `http://127.0.0.1:<port>` 源上：SW 注册、OPFS 同步句柄、`crossOriginIsolated`、`persist()` 和 `estimate()` 的结果。
6. 长时任务下，后台能存活多久。

**Android（Pixel，Android 17 + 一台小米/OPPO/vivo 国内 ROM + 一台华为 EMUI）**
1. 国产 ROM WebView 的版本号和 JSPI 探测结果。
2. targetSdk 37 下访问 127.0.0.1 是否需要 `ACCESS_LOCAL_NETWORK`。
3. `http://127.0.0.1` 源在 WebView 里是否算安全上下文，SW 和 OPFS 是否正常。
4. 锁屏 1 小时以上，FGS `specialUse` + IMPORTANT 优先级下 renderer 能否存活，分品牌测。
5. 3–4 GB 内存机型上的 OOM 表现。
6. `pauseTimers()` 是否影响 Worker（只用于确认，正常运行时不调用）。

**现成的低成本手段**：加一个 `/support` 诊断页，一次性输出 JSPI、OPFS、SW、COI、存储配额、内核 UA 等信息。各种 WebView 和浏览器打开就能拿到结果。

---

## 6. 建议的推进顺序

1. **诊断页**（只改前端，零风险）。先拿到 HarmonyOS 7.0 和国产 ROM 的实测结果，再决定 HarmonyOS 做不做。
2. **Rust 回环核心**：手写 Wisp v1 + `/_relay` 全契约 + 静态资源服务，在桌面上用现有 e2e（`tests/vm-net.spec.ts`）对着它跑通。
3. **Android 壳**：Kotlin 单 Activity + WebView 加载回环源 + FGS + JNI。targetSdk 36。
4. **HarmonyOS 壳**：仅在第 1 步证实 7.0 有 JSPI 后再做。ArkTS + `ARKWEB_EVERGREEN` + NAPI。
5. **iOS 壳**：复用同一个 Rust 核心，先验证 WKWebView 是否把回环源当安全上下文。

## 7. 未决问题（需要负责人回答）

- 「dsh-go」项目在哪里？本机 `~/Documents/GitHub` 下没有找到。它和 `fellow99/dsh-desktop-ark` 是什么关系？如果 dsh-go 在 Android 上原生执行 Linux 二进制，会受 Android 10+ W^X 限制；本方案的 Wasm VM 不受影响。
- 是否接受「HarmonyOS 只支持 7.0+」？如果必须支持 6.x，需要决定是否对 unkernel 做 Asyncify 或同步内核改造（§4.6）。
- Rust 核心放在本仓库，还是单独开一个仓库，供三个壳共享？
