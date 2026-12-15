# 交接记录 — 151547 · GPT · 从 Linux 运行 Node 与包管理器

## 继承的上下文

Linux 终端和 Bash 工具需要访问同一套 Node、npm、pnpm、npx 和安装文件。

## 本轮工作与当前状态

- [x] 增加 `src/worker/modules/edge/commands.ts`、`src/worker/vm/boot.ts` 的进程授权和 `plugins/linux-runtime` 的根目录传递。提供真实路径、链接、权限元数据操作和受限工作区的 npm 缓存路径。

## 关键决策

Host 通过随进程释放的授权确定写入范围，防止通过更改环境变量扩权。共享 `/workspaces`、`/root` 和 `/tmp`。只允许工作区写入时，缓存默认落在 `/tmp`。

## 验证结果

暂存版本通过类型检查及 17 项命令、存储和 execa 单测。Chrome、WebKit 文件交换和离线安装测试通过。Chrome 验证了命令退出、只读策略及交互终端回收。

## 未验证项、阻塞与下一步

不支持原生扩展和任意 Alpine 私有路径。调整沙箱权限后应重跑 `kwbox enforces` 与本地依赖测试。
