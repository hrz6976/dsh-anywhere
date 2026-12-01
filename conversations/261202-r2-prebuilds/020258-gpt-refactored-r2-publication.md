# 交接记录 · R2 发布与首页刷新

## 发布范围

延续本目录的打包讨论。每次构建在 R2 根目录发布 14 个文件，使用 16 位内容 SHA-256 前缀。保留 alpine-core 和 ffmpeg-core 名称。lazy/ 下的分片沿用上游完整 SHA-256。旧版本的对象继续供已安装的客户端使用。

## 构建和部署

- prebuilds/index.json 包含各包的 URL、长度、完整 SHA-256、命令和链接。浏览器通过 VM 清单读取这个不可变索引。首页、service worker、VM 清单、kernel 和 Epoxy 仍使用 Workers Static Assets。
- LibreOffice 的加载器、WASM、数据和元数据在仓库中独立存放。126 MiB 的 WASM 由 Git LFS 管理。构建通过硬链接生成本地预览，部署直接上传已验证的文件。LibreOffice 和 guest 使用同一份字体归档。
- dist/.assetsignore 同时列出 R2 上传对象和 Workers 排除项。npm run deploy 先检查并上传对象，再发布 Worker。CI 的 push 保留现有容器。npm run dev:edge 使用本地 R2。
- 配方指纹继续由带标签的输入计算。SHA256SUMS 独立验证输出内容。刷新 prebuilds 和替换 LibreOffice 的步骤见 README。

## 首页刷新

生产站的 /index.html 会以 307 重定向到 /。旧 service worker 将带重定向标记的响应存入缓存，Chrome 刷新时返回 net::ERR_FAILED。现在预缓存时保留响应体和 HTTP 头，清除重定向标记；导航缓存缺失时直接读取应用根路径。

## 本地验证

- Node 24 的类型检查、生产配置构建、预构建输入检查和全部输出校验通过。本次构建含 14 个根文件和 64 个 lazy 分片；逐个检查文件哈希，并核对索引和 Office 引用。
- 19 个单元及 VM 集成测试、7 个 Cloudflare 测试通过。Chrome 与 WebKit 的 VM 和 Office/FFmpeg 浏览器测试共 5 项通过，1 项按项目配置跳过。Chrome 的专用冷启动测试在旧版本重现刷新失败，在修复版本验证在线和离线刷新通过。
- Wrangler 采用主分支相同的 --containers-rollout=none 完成 dry-run。上传脚本用模拟响应验证已存在、缺失和探测失败三种情况。

## 发布状态

推送 main 会启动 GitHub Actions。部署在远端构建和两组浏览器测试通过后执行。线上回归点是受 service worker 控制的首页刷新，以及首页缓存后的离线启动。
