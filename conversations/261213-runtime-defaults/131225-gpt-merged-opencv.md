# 交接记录 — 131225 · GPT · merged-opencv

## 继承的上下文

接续 ec762b0。用户希望让体积较小的 OpenCV 复用 Python 扩展包的下载和安装流程。

## 本轮工作

- [x] 先修改 OpenCV 的真实 VM 测试，确认旧的独立 opencv 索引会触发失败。
- [x] 在 pack-python.ts 发现模块之前解压 cv2 和 dist-info，复用 sitecustomize.py 的导入钩子。OpenCV 编译脚本加入输入校验，编译产物仅保存在构建缓存。
- [x] 移除运行时专用加载器、重复元数据、独立下载项、单独归档和 CI 排除项。更新预编译包、校验文件、索引与 README。

## 当前状态与验证

`npm run prebuilds:check`、独立 SHA256SUMS 校验、`npm run typecheck`、`npm run build`、`node scripts/link-dist-assets.mjs` 全部通过。检查 dist 和 .assetsignore 中无独立 opencv 项。`opencv.test.ts` 与 `layered-erofs.test.ts` 在 VM 内通过，覆盖首次导入、二次复用、版本元数据、图像处理与四种编码格式、标准库、NumPy、办公库、字体及 PDF 工具。

## 关键决策

合并包从 50,576,946 增至 55,475,559 字节。只用标准库时仍只取基础包。为保持 Alpine 版本固定，停止了全量刷新，在临时目录用已校验的原归档重组 Python 层，复用此前编译的 cv2，调用新的 packPython 重打包。逐项比对合并后 6,952 个文件与链接，内容、权限、目标均一致。基础包仅 sitecustomize.py 改变。字体、Poppler 与 Alpine 保持原始哈希。未从源码重新编译 OpenCV。

## 阻塞

无。

## 后续任务与建议下一步

下次刷新原生组件时可在干净缓存下运行 `npm run prebuilds:update -- --force` 验证完整交叉编译。日常构建直接使用仓库中的预编译包。
