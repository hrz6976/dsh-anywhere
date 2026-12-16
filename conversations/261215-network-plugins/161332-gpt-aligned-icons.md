# 交接记录 · 组网插件图标

## 继承的上下文

见 [Tailscale 插件拆分](160615-gpt-extract-tailscale.md)。用户要求两个插件采用官方标志，同时让大小和配色与实验性插件列表一致。

## 本次完成

保留官方图形，在 36×36 画布上将两者都放进居中的 22×22 区域。[查看实验性插件列表截图](mesh-checks/plugins.png)。

## 当前状态

| 文件 | 变更 |
| --- | --- |
| `plugins/easytier/icon.svg` | 内嵌 [EasyTier 官方桌面版 44×44 PNG](https://github.com/EasyTier/EasyTier/blob/d6a1b6dc5cd66d6fba2771df81a75519587085f5/easytier-gui/src-tauri/icons/Square44x44Logo.png)，保留原蓝色 |
| `plugins/tailscale/icon.svg` | 使用 [Tailscale 官方网页图标](https://github.com/tailscale/tailscale/blob/1780eabbda8083e9a28aadf78912dce4ad215b76/client/web/src/assets/icons/tailscale-icon.svg) 的九个路径，套用自动授权审查插件的蓝色渐变，调整浅色点透明度 |

- 直接使用原始应用图标时，Chrome 实测两个图案均占满 36×36，Tailscale 还有黑底。调整后，Playwright 读取插件列表中图像的非透明区域，Chrome 和 WebKit 的两个图案均为 21 至 22 像素，蓝色检查通过。WebKit 按仓库测试惯例使用独立持久配置目录。
- 对照仓库中的上游资源，确认 EasyTier 解码后的 PNG 字节和 Tailscale 的九条路径分别与原文件一致。
- `npm run build`、`npm run typecheck` 通过。`npm test -- tests/e2e.spec.ts:825 tests/tailscale-remote.spec.ts --workers=3` 共 12 项通过。

## 后续任务

未在实体手机上检查。若升级上游图标，复查两种浏览器的插件列表。

## 关键决策

尺寸和颜色都由插件自身的图标资源定义，保持通用卡片样式及上游代码不变。

## 阻塞项

无。

## 建议下一步

用截图对照相邻的自动授权审查、变更请求与工作树和连接器图标，检查视觉大小。
