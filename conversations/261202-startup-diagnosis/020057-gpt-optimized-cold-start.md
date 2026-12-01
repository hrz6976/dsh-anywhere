# 冷启动交接 · 缓存、并发下载和按需 Python

## 背景

面向中国境内用户。前两份调查分别记录了线上 Edge 回访等待 HTML 35.51 秒，以及本地 Chrome 冷启动的关键路径。产品决定是始终准备 Linux 内核和 Alpine，聊天界面能用时立即显示。Python、FFmpeg、Office 随命令或导入触发。

## 依赖和显示

```mermaid
flowchart TD
  HTML[首页与启动屏] --> Worker[Host Worker]
  Worker --> Storage[探测本地存储]
  Storage --> VFS[读取压缩 VFS]
  VFS --> Host[解包、恢复工作区、启动插件]
  Host --> Chat[挂载聊天界面并关闭启动屏]
  Worker --> Manifest[读取 Linux 资源清单]
  Manifest --> Kernel[缓存或下载 Linux 内核]
  Manifest --> Alpine[缓存或下载 Alpine 基础镜像]
  Kernel --> VM[启动 Linux VM]
  Alpine --> VM
  VM --> Tools[首次运行命令或导入模块时准备工具]
  Chat --> SW[安装应用缓存并检查版本]
```

图中省略页面 JS、CSS 和 VM 本地磁盘初始化。启动屏用一条进度条合计 VFS、内核和 Alpine 已读取的字节，缓存命中计入已就绪的字节。分母由构建时三个文件的大小决定。旁边的文字独立显示解包、恢复和启动阶段。

## 实现入口

- [页面进度](../../src/page/boot-progress.ts) 与 [启动屏](../../src/page/boot-screen.html) 使用 Worker 的字节事件。
- [Host Worker](../../src/worker/main.ts) 在收到 init 后启动 Linux 资源准备，同时开始 VFS 路径。两个 Linux 文件共享下载和启动结果，VM 从本地 Blob 读取镜像。
- [构建脚本](../../scripts/pack-dist.ts) 为 VFS、内核和 Alpine 使用内容哈希 URL。[缓存策略](../../src/sw/sw.ts) 优先使用已安装的首页，后台检查新版本。内核和 Alpine 的完整响应跨应用构建复用。
- [Python 打包](../../scripts/pack-python.ts) 按解释器及标准库、第三方包、PDF 工具及字体分组，当前约 21.1、50.6、53.4 MB。首次引入一个预装第三方模块会下载整个第三方组。[安装器](../../src/worker/modules/python/install.ts) 校验长度及 SHA-256 后原子安装到持久化数据盘，命令进度走 stderr。

## 验证记录

- 本地空 Chrome 配置中，内核和 Alpine 在约 260 ms 发起，VFS 在约 295 ms 发起。时间仅描述这次本机运行。
- [并发与离线回归](../../tests/vm-boot.spec.ts) 让代理扣住三个响应的后续数据，确认唯一的进度条累计了三个响应已送达的数据、总量等于三个文件之和，才放行。断网刷新后可见输入框，且能执行 uname。服务端每个文件只收到一次 GET。
- 独立运行两个并发 python3 -V，两次均成功，只有一次解释器 HTTP 请求；断网刷新后运行标准库脚本得到 42，未再请求解释器。
- 隔离构建通过 Chrome 三项 VM/工具端到端、WebKit VM 启动、19 项单元测试和 7 项 Cloudflare 测试。隔离构建使用已有的基础镜像，并显式指向真实的上游源码目录。直接使用符号链接名称打包的测试副本曾在客户端插件加载阶段超时。
- 当前工作区重新生成了含最新 dsh-fsd 的 Alpine 和 Python 构建镜像。`npm run build` 成功，产物版本 `ea81571c1599`。类型检查、19 项单元测试、7 项 Cloudflare 测试、Chrome 并发下载与离线回归、Chrome 工具链及 WebKit VM 启动均通过。Chrome VM 持久化用例首次与 WebKit 同时清理 Playwright 跟踪目录，导致清理阶段报 ENOENT；使用独立输出目录重跑通过。

## 上线验证

尚未部署。境内不同运营商下的首访时间、代理与直连的差异仍待实测。测试时分别记录首次挂载、输入框可见、首个 Linux 命令完成三个时间点，避免将带宽竞争和程序依赖混为一谈。
