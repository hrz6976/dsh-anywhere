# DSH Anywhere 的 iPhone 原生能力调研

2026-12-14 · Build 7 · iOS 27.2 SDK

## 语音输入与麦克风权限

语音输入插件通过 WebKit 的 `getUserMedia` 获取麦克风音频，再调用已配置的转写服务。Build 6 缺少 [NSMicrophoneUsageDescription](https://developer.apple.com/documentation/bundleresources/information-property-list/nsmicrophoneusagedescription)，iOS 在首次访问时终止了进程。Build 7 在 `Info.plist` 提供默认用途说明，在 `InfoPlist.xcstrings` 提供中英文提示。继续由系统在使用时询问用户，启动时不预申请权限。

构建后对实际的 App 包执行 `bash ios/check-permissions.sh /path/to/DSH.app`。脚本检查最终的 `Info.plist` 和两种语言的 `InfoPlist.strings`，确保麦克风、相机的用途说明均为非空字符串。

真机复测时，首次打开语音输入应能看到授权提示。拒绝后应仍可打字，允许后应能启动并取消语音输入。取消后确认麦克风已释放。无需发送语音或重装应用。

## 原生交互

**Build 6 已接入实例扫码和触觉反馈。** 两项能力共用现有工作区插件和一个原生消息入口。正常聊天时相机保持关闭，扫码与触感都无需启动 Linux。

## 代码分工

- [工作区插件](../plugins/browser-workspace/src/client.tsx)通过 Cordis 的设置和对话插槽添加触觉开关与审批提示。开关默认开启，设置保存在本机。审批只订阅当前会话，挂载、切换会话和同一请求重新渲染时不补震。
- [原生调用模块](../plugins/browser-workspace/src/native.ts)封装 WebKit 消息。只有 iOS 构建且存在原生处理器时才显示这两个入口。其他平台仍可选取二维码图片或输入地址。
- [NativeBridge](NativeBridge.swift)限定来源和操作，过滤非前台请求，相邻触觉反馈至少间隔 350 毫秒。扫码还需要隔离脚本环境记录的真实按钮点击，一次有效，1.5 秒过期。
- [InstanceScanner](InstanceScanner.swift)负责相机授权、VisionKit 和停止扫描。用户轻点二维码后，候选内容由[实例编辑器](../plugins/browser-workspace/src/instances.tsx)和图片入口共用的[校验逻辑](../src/shared/dsh-instances.ts)检查。点「连接」后才在默认浏览器中打开。

| 顺序 | 用户从哪里进入 | 完成后的结果 | 相对工作量 |
|---|---|---|---|
| 1 | 设置 → 主机 → 管理实例 → 添加实例 → 扫一扫 | 识别电脑上的 DSH 登录码，核对目标地址，手动确认 | 小 |
| 1 | 当前对话出现新的待批准操作 | 一次短触感，屏幕保留问题和选择 | 小 |
| 2 | 输入框「＋」→ 拍照或从照片选取 | 一张可预览、可移除的草稿附件 | 中 |
| 2 | 已下载的文件 → 快速查看 | 直接阅读 PDF、图片和支持的 Office 文档 | 小至中 |
| 3 | 输入框「＋」→ 扫描文稿 | 选择生成 PDF、提取文字，或把表格转为可编辑内容 | 中至大 |
| 3 | 从其他 App 的分享面板选择 DSH | 下次打开 DSH 时选择工作区或草稿 | 大 |

## 第一轮

### 用相机连接已有的 DSH 实例

[实例编辑器](../plugins/browser-workspace/src/instances.tsx)已经能在本地解码二维码图片，适合处理同一台手机里的截图。电脑展示二维码时，增加「扫一扫」就能省去拍照、保存和挑图。入口放在添加实例表单内，欢迎页继续只显示账户操作。

1. 用户点「扫一扫」后打开 [VisionKit 扫描器](https://developer.apple.com/documentation/visionkit/scanning-data-with-the-camera)。检查 `isSupported` 和 `isAvailable`。第一版只识别单个 QR 码，关闭[高帧率跟踪](https://developer.apple.com/documentation/visionkit/datascannerviewcontroller/ishighframeratetrackingenabled)。相机不可用时仍能选图和粘贴。
2. 复用 [parseInstance](../src/shared/dsh-instances.ts) 的校验规则。扫码只接受一次性登录码，和现有图片入口保持一致。识别后立即停止扫描，显示协议、主机、端口和路径。未加密的 HTTP 保留现有提示。格式正确并不能证明目标可信，仍由用户核对后点「连接」。
3. 原始票据只在本次确认期间使用。收藏只保存干净地址，不记录原码、自动复制、自动打开网址或交给模型。相机画面不进入网页。取消、切后台、会话失效或页面重载时释放相机并丢弃未使用结果。

### 触觉只传达明确的状态变化

[Apple 触觉设计指南](https://developer.apple.com/design/human-interface-guidelines/playing-haptics)建议短促、一致、可以关闭，并保留视觉反馈。现有 [BrowserController](DSHApp.swift) 可以直接使用 [UIKit 标准反馈](https://developer.apple.com/documentation/uikit/uifeedbackgenerator)，首版无需自定义振动波形。

| 事件 | 建议触感 | 防止误触发 |
|---|---|---|
| 当前可见会话首次出现需要决定的批准请求 | 一次提示，确有风险时才用 warning | 按请求标识去重，忽略历史回放、切回前台和重新挂载 |
| 扫码通过校验并显示确认卡片 | 一次轻触 | 如果系统已反馈，就不叠加。连接成功另有含义 |
| 用户主动发起的导入完成或失败 | success 或 error | 整批一次，取消不震动 |
| 手动切换模型 | 可选 selection | 只在实际变更后触发，系统控件已有触感就跳过 |

[工作区插件](../plugins/browser-workspace/src/client.tsx)已消费会话状态。需区分待输入、待批准和真正失败，单靠 `running` 变成 false 无法判定成功。第一版不为逐字输出、每个工具调用、普通点击、侧栏动画或每次发送增加触感。拍照曝光或录音期间抑制自定义反馈。只在可预见的短交互前考虑 [prepare()](https://developer.apple.com/documentation/uikit/uifeedbackgenerator/prepare%28%29)，不持续预热。

## 第二轮

### 先验证系统文件选择，再决定是否写专用相机

- 当前 [InputBar](../vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/InputBar.tsx) 使用文件输入框。iOS 的 [WKWebView 默认允许文件选择](https://developer.apple.com/documentation/webkit/wkuidelegate/webview%28_%3Arunopenpanelwith%3Ainitiatedbyframe%3Acompletionhandler%3A%29)。先在真机记录现有「文件」菜单，再试独立的图片输入和 [capture="environment"](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/capture)。该属性只表达拍摄偏好，不能保证所有系统版本都直接打开后摄。通用文件、ZIP 导入和二维码图片入口保持独立。
- 需要稳定的照片专用界面时用 [PHPicker](https://developer.apple.com/documentation/photokit/selecting-photos-and-videos-in-ios)。选取用户指定的照片无需申请完整照片库访问。只拍静态照片时不申请麦克风权限。Build 6 已为扫码配置中英文 `NSCameraUsageDescription`。将来支持拍照时记得同步更新[用途说明](https://developer.apple.com/documentation/avfoundation/requesting-authorization-to-capture-and-save-media)。
- [聊天图片类型列表](../vendor/deepseek-harness/packages/client/ui-conversation/src/client/service.ts)包括 JPEG、PNG、WebP、GIF。验证 iPhone 拍照、选图后实际收到的类型。若收到 HEIC，作为图片发送时先处理方向、移除位置元数据并转成受支持的格式。用户明确导入原始文件时保持原件。保留原有数量、大小、会话能力和上传检查。
- 相机确认后进入当前会话草稿，用户仍需主动发送。现有附件路径可能在选取后立即向当前主机传输文件，远端场景须在交付前标明目的地。切换会话后不把迟到的结果加进另一个草稿。大图优先用 [Image I/O 下采样](https://developer.apple.com/videos/play/wwdc2018/416/)，避免整张原图先解码再缩小，也避免用 Base64 在 Swift 和 JavaScript 间复制多页文件。

### 已有下载直接预览

[下载处理](DSHApp.swift)已有本地临时文件和系统分享面板。对 [Quick Look](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller) 能预览的文件提供「快速查看」，保留「分享」和「存到文件」。预览与分享全部结束后清理临时目录。首版只做已有文件的只读预览，保留 [Office 转换器](../src/worker/modules/office/runner.ts) 做重算、转换和需要特定排版的输出。只对原本需要转换的流程比较成本，已生成的 PDF 不能倒算成节省了一次转换。

## 后续方向

- **扫描文稿与文字**。用 [文稿相机](https://developer.apple.com/documentation/visionkit/vndocumentcameraviewcontroller)逐页取图，按需用 [Vision 文档识别](https://developer.apple.com/videos/play/wwdc2025/272/) 在设备上提取段落、表格。例子是把纸质表格转成可校对的 Markdown，或者只把电脑屏幕上的英文报错插入草稿。对数字、中文、代码缩进和相似字符保留预览校对。逐页处理，用户只要文字时不附原图。
- **系统分享入口**。当前已经能从 DSH 分享出去。接收 Safari 网页、照片和文件可用 [Share Extension](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/Share.html) 和 [App Group](https://developer.apple.com/documentation/xcode/configuring-app-groups) 暂存用户选中的内容。主应用打开后再确认导入，完成或过期就清理。扩展不启动 VM，不直接写 WebKit 的 OPFS。需单独验证签名、空间不足和重复导入。
- **简化登录**。现有 [账户桥接](../src/worker/account-bridge.ts)使用 HTTP 回环回调。[ASWebAuthenticationSession 的公开回调类型](https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession/callback)有自定义协议与 HTTPS。先验证服务端允许的回调，再考虑自动返回。当前可以优先改善用户主动粘贴的体验，避免读取剪贴板历史或把回调地址写入日志。

## 接入边界与验收

优先使用原生文件选择或应用插件已有的事件。需要回传扫码结果时，可用 [WKScriptMessageHandlerWithReply](https://developer.apple.com/documentation/webkit/wkscriptmessagehandlerwithreply) 限定少数操作。检查对应 WebView、[主框架和来源](https://developer.apple.com/documentation/webkit/wkframeinfo)，与本次启动的本地首页协议、主机和端口逐项匹配。来源检查不能证明用户意图，打开摄像头仍需用户发起并展示可取消的系统界面。拒绝子框架、并发扫描与过期请求。不要给模型、终端、网页预览或远端实例提供通用设备调用接口。

| 待做的真机测试 | 验收标准与观测指标 |
|---|---|
| 首次启动、拒绝权限、取消、锁屏再返回 | 首屏无相机提示，替代入口可用，相机指示灯及时熄灭，草稿不丢失 |
| 无效二维码、重复识别、HTTP 地址、正常一次性码 | 无自动访问，确认只出现一次，收藏、日志与剪贴板无意外凭据 |
| 历史消息恢复、连续输出、同一批准请求反复渲染 | 不补震、不连震。关掉触觉后仍可完成操作 |
| 横竖拍 HEIC、大图、十页文稿、存储不足、切换会话 | 方向正确，传输目的地清楚，取消或失败后无残留附件和临时副本 |
| 连续十次打开和关闭相机，分别在 VM 关闭、空闲和忙碌时执行 | 看相机退出后的 CPU、内存、唤醒和热状态是否回落。对照首帧延迟、最长帧间隔和系统卡顿 |

## Build 6 验证记录

沿用 Build 5 的 Harness 0.3.0-rc.1（`bb6cdc3826`），通过 `DSH_REPO_ROOT` 指向已构建的上游目录。工作区的 rc.2 在 Chrome 和 WebKit 回归中会停在「正在启动插件」，用改动前的工作区插件在 Chrome 也能复现。未修改上游检出版本。

- 真机覆盖安装后正常恢复原会话，启动时没有请求相机权限。
- 模拟器验证了设置开关、界面布局、脚本点击拦截、ARM Linux、OPFS 和本机 Wisp。临时测试程序模拟了拒绝授权、无效码和一次性登录码，确认页面只展示地址。安装包不包含模拟返回值。
- 8 项相关单测、7 项 Chrome 和 WebKit 实例管理回归、TypeScript 检查与 Go 竞态测试通过。
- 真机取景、实际触感和额外功耗仍需实测。复测可沿用[现有性能方案](Profiling.md)。按 [Apple Power Profiler 说明](https://developer.apple.com/documentation/xcode/measuring-your-app-s-power-use-with-power-profiler)，充电时的整机功耗读数不能用于估算续航。
