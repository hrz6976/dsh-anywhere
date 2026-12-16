# 交接记录 — 161701-gpt-cached-office-metadata

## 继承背景

上一阶段见 [161658-gpt-fixed-ios-asset-cache.md](./161658-gpt-fixed-ios-asset-cache.md)。

## 本次完成

- [x] 把 Office 元数据和能力探测接入同一份 VM_ASSET_CACHE。浏览器用临时 Blob URL 提供元数据，会话退出时撤销。

## 当前状态

涉及 `src/worker/modules/office/runner.ts`、`src/worker/vm/runtime-asset.ts`、`src/worker/vm/runtime-fonts.ts`、`tests/unit/office-assets.test.ts`、`tests/vm-wasm-bridges.spec.ts`。

修改前单测复现断网探测失败，Chrome 仅缓存 3 个引擎资源。修改后 Chrome 和 WebKit 都验证 4 个文件入缓存、英文文档不请求 CJK 字体。Chrome 断网后能力检测与表格重算通过。WebKit 首次复用同端口时已安装 Python，换新端口后原断言通过。npm run build、prebuilds:check、临时 iOS Worker 构建通过。排除原有无法加载的 remote-transport.test.ts 后 38 个文件 162 项通过。

## 关键决策

探测优先检查已缓存的完整引擎，未命中时仍只发 HEAD，避免空响应覆盖 GET。Node 继续读取本地路径。

## 待验证与阻塞

原有未跟踪的 remote-transport.test.ts 使工作区全量类型检查仍有 4 项基线错误。未做 WebKit 断网切换。

## 下一步

核验独立提交快照并同步 README 中的生命周期说明。
