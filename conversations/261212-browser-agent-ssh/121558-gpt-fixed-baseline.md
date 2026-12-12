# 交接记录 — 121558 · GPT · chore(vendor): pin Harness 0.3.0-alpha.1 and unkernel 8c60aa6

## 继承的上下文

接续 ebc6f0d 和 0.3.0 分阶段方案。浏览器内运行 Harness，公网出口全局统一。组网节点有本地状态时默认自动恢复，用户明确停用优先。

## 本轮工作与决策

S0 收录前一轮已完成的升级。先补浏览器预设测试，确认打包后的 Chat 和 Standard 选择器都可见。更新内核导入及预构建，目录选择器使用上游已有注册。

## 当前状态与验证

Node 24.23.0 下 prebuilds:check、清空 dist 重建、typecheck 通过，构建 7acd08444a9f。Chrome 预设和目录测试 2/2。初始化固定的 vendor/tailscale 后 go test ./... 能加载模块，无宿主测试文件。

## 阻塞与限制

使用已编译的 Harness 依赖，未从全新克隆重装全部依赖。本次基线代码早于分阶段要求。

## 后续任务与建议下一步

S1 在 tests/e2e.spec.ts 和 tests/vm-boot.spec.ts 先验证冷启动与第一轮均不取 Linux，再处理预热和两处探测。
