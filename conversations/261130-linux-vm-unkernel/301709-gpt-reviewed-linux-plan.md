# 真实 Linux 工作区实验审计

## 继承上下文

见同目录 301654-gemini-researched-unkernel-linux.md。当前分支 linux。上游源码是未跟踪的本地参考，原计划把代理、发行版、依赖和默认后端列为待定项。

## 已完成与当前状态

- 在临时目录解包 unkernel@0.3.0-261129-61519ce，使用本机 Chrome 158.0.8127.38 headless、localhost 静态服务、无隔离响应头。页面创建 module Worker，后者调用 checkSupport()、createKernel({worker:true,cpus:1}) 和 vm.exec('uname',['-sm'])。crossOriginIsolated=false，输出 Linux aarch64，stderr 为空，退出码 0。单次从支持探测到命令结束 235 ms，未包含 SDK 导入、页面及 Worker 初次加载。未接 dsh 打包链。
- 审阅 tests/e2e.spec.ts 的三档权限、child-process.ts 的 grants、pty.ts、MemoryVfs.openFileSync、OPFS mirror、Workbox manifest、SW 运行时缓存与 SDK 的 Worker、PTY、Fs 合约。
- 当前只新增本条审计记录。未变更项目依赖或产品代码。

## 关键判断与后续实验

1. 在现有构建产物中做开发用 Linux 终端，固定 npm 版本、用户打开时才加载 SDK 与 wasm。默认 base BusyBox，单核、临时盘、无外网。量冷暖首个提示符、Ctrl-C、resize、退出重开与并行聊天响应；再验证目标 WebKit。上游 SDK 自建 Worker，先复用已在 Chrome 跑通的拓扑。
2. 仅挂载一个明确选定的工作区，先只读，再用于用户终端读写。复用稳定文件描述符，测两端并发编辑、rename 后的打开句柄、二进制、mirror flush 后刷新和 OPFS 不可用的反馈。MemoryVfs 不支持符号链接，需要它的工具目录可放在 guest ext4。Files 面板可见、guest 可读、刷新后存在是三项不同的断言。
3. Agent 切换的前置条件是明确每次调用的权限边界并通过现有 permissions 测试及并发会话测试。一个 VM 全局可写挂载无法表达不同调用的权限。测试 guest 实有 bash、rg、绝对 cwd、env 白名单、双输出流、stdin EOF、取消及退出事件。若产品优先 Agent，应将权限实验前移。
4. 包管理需要时再引入固定 Alpine 镜像。SW 应处理或绕过 Range，SW 控制页面后验证不同区段均返回正确字节。用目标软件包实测联网，再决定代理。快照、多核、服务预览单独立项。

## 阻塞与下一步

最小终端实验可以立即开始。Agent 的授权模型仍待设计。浏览器兼容性、dsh 打包、文件互通、网络、持久化均尚未经过本次运行验证。
