# 交接记录 — 161645-gpt-split-runtime-fonts

## 继承背景

上一阶段见 [161642-gpt-split-office-runtime.md](./161642-gpt-split-office-runtime.md)。

## 本次完成

- [x] 生成 29 款西文及符号字体的基础包和 5 个独立 CJK 资源。FFmpeg 按文件或家族读取，PDF 恢复仅读取文楷，字体写入 MEMFS 时可共享缓冲。

## 当前状态

涉及 `scripts/pack-dist.ts`、`src/shared/protocol.ts`、`src/sw/sw.ts`、`src/worker/modules/ffmpeg/commands.ts`、`src/worker/modules/ffmpeg/runner.ts`、`src/worker/modules/office/index.ts`、`src/worker/modules/office/runner.ts`、`src/worker/vm/boot.ts`、`src/worker/vm/runtime-fonts.ts`、`tests/unit/office-assets.test.ts`、`tests/unit/office-bridge.test.ts`、`tests/unit/ffmpeg-memory.test.ts`、`tests/unit/ffmpeg-bridge.test.ts`。

旧版缺少新清单，npm run build 后 4 个文件 13 项通过，再单跑 office-assets 全 4 项通过，包含损坏校验和未选资源缺失。Chrome Worker 崩溃恢复测试通过。

## 关键决策

保留 Linux 包以维持 guest 安装路径，发布及 iOS 本地资源增加约 49 MiB。分件校验 SHA-256，按序解压。

## 待验证与阻塞

未测 iOS 真机。常规 Office 会话下一阶段再收窄候选集合。

## 下一步

为同步的字体匹配回调提前筛选文档所需的 CJK 资源。
