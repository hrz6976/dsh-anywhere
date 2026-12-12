# 交接记录 — 121614 · GPT · feat(net): route Host HTTP once and prevent ambiguous POST replay

## 继承的上下文

接续 42f6d22 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

N2 合并 Host 请求入口。只按成功的无正文 GET、HEAD 学习来源，选择的出口不可用时报错。保留握手重连，取消断线后的业务重发。预设来源跳过直连，VM 资源使用原生请求。跨域重定向需调用方显式处理，自动跟随只支持一次同源只读跳转。

## 当前状态与验证

Chrome 本地服务读取请求体后断开，在旧构建 20 秒内收到 6 次主 POST，新装编辑、保存、刷新后 1 次。Playwright Chrome 四项通过，含 Wisp 下 web_fetch 和纯 Chat。npm run typecheck、build 和相关单测 16/16 通过。

## 阻塞与限制

仅收紧新装的 DeepSeek 默认策略，显式重试和其他提供方行为未变。首个 POST 送达不明不会自动改走代理。EasyTier HTTP 暂不可用。

## 后续任务与建议下一步

将默认策略下移至 web 包配置，验证已有配置的行为。N4 接入 VM 热切换与持久化。回退会恢复不安全的传输重试。
