# 交接记录 — 121621 · GPT · feat(net): publish persisted egress to Host and running Linux

## 继承的上下文

接续 3103447 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

N4 串行写入并刷盘后才更新内存，保存失败恢复原文件，取消旧 network.json 迁移。损坏配置阻止代理并在设置提示。已知私网归属优先，离线不转公网，更新 VM 的 Wisp 地址时关闭旧套接字，合成地址只在本次出口有效。

## 当前状态与验证

先复现 6 个失败和 EasyTier 子网误探测。npm run typecheck、build、test:unit 109/109 通过。Chrome 的 Wisp、保存的组网、设置、VM curl 和 PyPI 通过，已有配置测试在 Chat 载入时误点目录。改测试仅在标准模式选目录，单独重跑通过。

## 阻塞与限制

热切换地址冲突与持久化错误使用单测，未实测跨真实出口切换、MagicDNS 缓存过期和 DHCP 获取地址前的未知子网。已建立的连接和在途请求不会移到新网络。

## 后续任务与建议下一步

S3 按新拨号时的全局配置连接 SSH。N5 验证 EasyTier HTTP。回退会重新允许备用代理。
