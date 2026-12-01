# 线上 DeepSeek Harness 启动慢交接记录

2026-12-02，新加坡时间。站点为 `https://dsh.1919114.xyz/`，调查对象是用户已有 Service Worker 控制的 Edge 标签页。此次工作为只读诊断，交付物是本记录。

## 给接手人的结论

这次导航有两个可以分别复现和处理的阻塞点。首页文档用了 **35.51 秒**。随后启动界面出现，加载运行时 Worker 的请求又在下载阶段停留了 **至少 2.4 分钟**。最后一次观察时页面仍显示“正在启动”。单独优化首页缓存可以缩短回访用户看到启动画面的时间，但本次记录还需要解释 Worker 为什么走网络，以及为什么收到响应后正文传输如此缓慢。

## 浏览器现场

沿用用户原来的 Edge Network 记录，没有刷新页面、清理缓存或切换网络。开发者工具未开启限速，“禁用缓存”和“保留日志”均未勾选。12 月 1 日初看只有两条挂起的首页请求，各传输 0 B。跨午夜复查后取得了同一标签页的请求明细。

| 请求或里程碑 | Edge 观测 | 如何解读 |
| --- | --- | --- |
| 首页 document | 200，由 Service Worker 返回，资源 18.9 kB，35.51 秒 | 导航在等待 HTML |
| Service Worker 发出的首页 fetch | 200，网络传输 8.1 kB，35.47 秒。其中 Stalled 10.31 秒，初始连接 582 ms，等待服务器响应 24.57 秒，下载 6 ms | 耗时集中在发请求前和等待首字节。外层 document 与内层 fetch 时间重叠 |
| 同一 URL 的另一条 fetch | 200，7.9 kB，36.35 秒，同样标为 sw.js:49 发起 | 现有记录不能判定触发方与两者关系，不把它计为额外的串行等待 |
| bootstrap、主 JS、主 CSS | 由 Service Worker 返回，分别为 6、7、4 ms，网络传输均为 0 B | 这几项在此次回访中很快 |
| DOMContentLoaded / load | 35.63 / 35.75 秒 | 这两个事件都早于可用界面 |
| 版本化 worker.js 的内层 fetch | 导航后 35.61 秒开始，等待响应 8.40 秒。计时随后增长到下载约 2.4 分钟，总计约 2.5 分钟 | 早期表格中的 14.66 秒和 10.1 kB 是进行中的读数。HTTP 200 表示收到了响应头，最终文件大小、完成时间及 JS 执行情况均未确认 |
| 应用状态 | 最后仍显示“正在启动”，Network 当时共 13 条，列表中未出现 VFS 归档请求 | 尚无本次线上样本的插件启动、工作区恢复或输入框就绪耗时 |

控制台同时出现 `Uncaught (in promise) NetworkError: Failed to execute 'put' on 'Cache': Cache.put() encountered a network error`。错误定位到 sw.js，未标出写入的 URL。缓存写入失败与响应流中断相容，但单凭这条错误不能判定失败的是首页还是 Worker，也不能解释最初缓存为何缺项。

## 线上独立对照

在同一台机器用 curl 对公开 URL 做独立 GET。每项启动一个新进程，允许压缩，15 秒上限。该路径不经过浏览器 Service Worker；浏览器和终端是否使用相同代理、协议与连接未验证。

| 资源 | HTTP | 首字节 | 总时间 | 结果 |
| --- | --- | ---: | ---: | --- |
| 根路径 | HTTP/2 200 | 2.262 秒 | 2.263 秒 | 收到 7,569 字节 |
| /sw.js | HTTP/2 200 | 8.977 秒 | 8.984 秒 | 收到 2,904 字节，TLS 握手完成于 8.593 秒 |
| /dsh-browser/worker.js?v=c7ea6a37ddc3 | HTTP/2 200 | 1.575 秒 | 15.003 秒 | 仅收到 1,360 字节即达到客户端设定的超时，curl 退出码 28 |

对同一 Worker 另发 HEAD，响应含 `cf-cache-status: HIT`、`cache-control: public, max-age=0, must-revalidate` 和 `content-type: text/javascript`。这是另一次请求的响应头。它不能证明当时的 Edge 请求命中同一节点，也不验证响应体完整性。独立 GET 重现了 Worker 正文缓慢，浏览器 Cache Storage 以外的传输路径值得单独检查。上述数据均为单次样本。

复测时先从线上 HTML 取当前版本号，再用实际 URL 替换下例中的版本。如果 curl 超时，保留退出码和已收字节数。

```sh
curl -fsS --compressed https://dsh.1919114.xyz/ | rg -o 'bootstrap\.js\?v=[a-f0-9]+'
curl -sS --compressed --max-time 30 -o /dev/null \
  -w 'HTTP=%{http_code} first=%{time_starttransfer} total=%{time_total} transferred=%{size_download}\n' \
  'https://dsh.1919114.xyz/dsh-browser/worker.js?v=c7ea6a37ddc3'
```

## 启动路径与版本

- 线上 HTML 和线上 SW 预缓存清单都引用 `c7ea6a37ddc3`。本地已有 dist 的 HTML 引用 `d641f85696ab`。工作树基线为 main 的 `7b29c73`。调查前已有修改的 vendor/deepseek-harness 子模块和一份未跟踪的凭据主题交接文件，均未动。没有重新构建或部署。
- 已直接读取线上 `/sw.js`。导航会先请求网络以重新验证 HTML，只有 fetch 抛错后才查缓存的 index.html。代码没有设定等待上限。普通静态资源则按完整 URL 查 Cache Storage，未命中才请求网络。两个分支的运行时 cache.put 都没有等待写入结束或处理其 rejection。本地对应实现见 [sw.ts](../../src/sw/sw.ts)。浏览器显示的发起行 49、66 与刚下载的线上脚本行号不对应，活动控制器脚本版本仍需核实。
- 构建时会把带版本号的 Worker 和 VFS 显式加入预缓存。安装阶段对各项独立捕获失败，仍可继续激活。因此“已有控制器”或“清单里有 URL”都不足以证明该版本 Worker 已完整写入。激活阶段会删除旧版缓存。[构建清单](../../scripts/pack-dist.ts) · [安装和激活逻辑](../../src/sw/sw.ts)
- 页面创建 Worker 后等待 host 连接。进度标记依次涵盖 runtime、storage、download、unpack、restore、host、client、mounted。页面在 UI 挂载回调里注册 SW，已有控制器发生切换时会先 flush 再刷新。导航缓存调整要同时覆盖新版本切换，否则有可能让旧首页引用和缓存中的新资源错配。[页面入口](../../src/page/bootstrap.ts) · [启动阶段](../../src/page/boot-progress.ts)
- 仓库的 Cloudflare 配置把首页及这条 JS 路径交给静态资产服务。Wisp、模型服务和 R2 镜像均未出现在这次已定位的请求链里。[部署配置](../../wrangler.toml)

## 历史对照

11 月 29 日的独立实验使用全新浏览器配置和本地限速反向代理。移出插件媒体后，基础归档从 16,335,161 降到 13,453,487 字节；在该组限速条件下，Edge 从导航到 UI 挂载由 7.32 秒降至 6.34 秒。历史实验还验证过归档只下载一次、安装后离线可用。本次生产记录发生在已受控制的回访页面，最晚观察时仍在取 Worker，无法用旧实验的归档下载耗时解释这次等待。[重复下载调查](../261129-browser-cold-start/292122-gpt-fixed-double-download.md) · [阶段计时](../261129-browser-cold-start/292132-gpt-profiled-boot-progress.md) · [媒体拆分对照](../261129-browser-cold-start/292136-gpt-deferred-plugin-assets.md)

## 接手顺序与验证标准

1. **先保留故障页的缓存证据。** 在 Edge 的 Application 面板记录当前控制器、active/waiting 状态、缓存名称，以及完整版本化 Worker URL 和 index.html 是否存在。记录现有请求最终的传输大小、错误和时间，区分“请求时缺失”与“稍后写入”。如能成功启动，再读当次 `dsh:*` 性能标记。首轮取证保持页面和缓存原状。
2. **对照同一 Worker 的完整 GET。** 同网络重复请求，记下协议、首字节、完整传输时间、字节数、退出码和边缘节点标识；再用独立网络做一组相同测试。同一版本至少取一份完整正文用于对比。在全新浏览器配置采一次冷启动，等 SW 激活后在同配置采一次回访，分别报告 document、worker.js、VFS 和 mounted。区分浏览器缓存缺项与网络正文慢，两者可以同时成立。
3. **根据复现结果选择改动。** 若证实回访首页有当前版本的完整缓存，先在本地验证优先返回匹配版本首页的方案；若 Worker 键缺失，先区分预缓存部分失败、版本切换及运行时写入失败。若命令行完整 GET 也反复停滞，应带具体请求时间、节点和传输数据排查静态资产交付。首页改快后仍须单测 Worker 下载。
4. **验收看输入框可用。** 在同一限速条件下比较改动前后回访导航到 HTML、Worker 就绪、`dsh:mounted` 和输入框可见时间。覆盖首次安装、已缓存回访、已缓存但网络长时间挂起、离线重开、旧标签页跨版本更新、Worker 缓存缺项后恢复。复用 [现有启动与离线用例](../../tests/e2e.spec.ts)。本次没有变更应用行为，未运行构建或回归套件。

当前缺口是故障时刻的 Cache Storage 快照、活动控制器版本、Worker 最终传输结果，以及第二条首页 fetch 的触发方。现有证据足以定位两段用户可感知的等待，尚不足以把网络延迟归责给某个代理、边缘节点或源站。
