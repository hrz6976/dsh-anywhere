# 交接记录 — 161635-gpt-isolated-office-fontconfig

## 继承背景

上一阶段见 [161633-gpt-released-vm-blobs.md](./161633-gpt-released-vm-blobs.md)。

## 本次完成

- [x] 独立字体配置模块，Linux 构建输入只追踪字体配置。

## 当前状态

涉及 `scripts/build-alpine-erofs.ts`、`scripts/guest-prebuilds.ts`、`src/worker/modules/office/runner.ts`、`src/worker/modules/office/fontconfig.ts`、`prebuilds/SHA256SUMS`、`tests/unit/office-fontconfig.test.ts`。

旧版改动加载器即导致 prebuilds:check 失败。新指纹通过该检查。比对了原版、提取后和 poppler-utils 内的 local.conf，office-fontconfig 测试通过。

## 关键决策

原预构建输入指纹可由 c5ae90e 复现。构建脚本只改引用路径，配置逐字节一致，故停止全量重建，仅更新输入指纹，保留所有包及其摘要。

## 待验证与阻塞

未重新生成无关的 Alpine 和 OpenCV。

## 下一步

在两个 Go WASM 入口设置并验证 GC 目标。
