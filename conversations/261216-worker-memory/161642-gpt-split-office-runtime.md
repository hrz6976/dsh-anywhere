# 交接记录 — 161642-gpt-split-office-runtime

## 继承背景

上一阶段见 [161638-gpt-released-tailscale-worker.md](./161638-gpt-released-tailscale-worker.md)。

## 本次完成

- [x] 发布独立的 wasm.gz、data.gz、cjs.gz 和 metadata.json，分离编译与数据读取。更新预取、CI 产物及集成测试。

## 当前状态

涉及 `.github/workflows/ci.yml`、`scripts/link-dist-assets.mjs`、`scripts/pack-dist.ts`、`src/shared/protocol.ts`、`src/worker/modules/office/index.ts`、`src/worker/modules/office/runner.ts`、`src/worker/modules/ffmpeg/runner.ts`、`src/worker/vm/boot.ts`、`src/worker/vm/fetch-progress.ts`、`src/worker/vm/package-install.ts`、`src/worker/vm/runtime-asset.ts`、`tests/unit/office-assets.test.ts`、`tests/unit/office-bridge.test.ts`。

旧版清单测试失败。npm run build、prebuilds:check、link-dist-assets.mjs 成功。Office 真实集成 3 项，拆包与缓存 2 项，FFmpeg 内存 2 项通过。类型检查仅基线问题。

## 关键决策

保留上游 tar 作为构建输入。对所有平台仅复用编译模块及工厂。浏览器对不可变下载使用 VM_ASSET_CACHE，iOS 使用本地包。

## 待验证与阻塞

未发布 R2。需在字体拆分后跑 Playwright。

## 下一步

按字体文件拆分 CJK，保持 Linux 的完整字体包并验证两种消费者。
