# Chrome 126 只开启 JSPI 时运行 PTC

## 继承的上下文

沿用 `231319-gpt-complete-browser-compat.md` 的单开关要求。上次检查了 Wasmer SDK 的 Wasm，仍需单独检查 WebC 内的三个模块。

## 本次完成的工作

- [x] 原始包的 Bash 和 coreutils 可编译，Edge.js 主模块在偏移 2686 因缺少 exnref 失败。只启用 JSPI 时复现 PTC 的 Unknown validation error，再启用 exnref 后通过。
- [x] `scripts/build-edge.sh` 使用原始包内版本标识对应的源码 f3170cc 及其子模块，以 WASIX legacy 异常处理构建。保留经校验的 npm、pnpm、证书、Bash 和 coreutils。
- [x] 替换 `prebuilds/edge.webc.gz`，记录工具链并在预构建中加入禁用 exnref 的编译测试。

## 当前状态

分阶段执行拉取、编译、校验、打包，最终压缩包 SHA-256 为 `da032b50c18e45670436988e00038a78affea5246cd094cc21daa1a835f5de9c`。Node 24.22.3 关闭 exnref 后拒绝旧模块，接受新模块。

隔离副本通过 npm ci、类型检查、预构建检查、构建、177 项单测和 7 项 Cloudflare 测试。仅开启 JSPI 的 Chrome 126 通过 7 项端到端测试。本机 Chrome 159 通过 8 项相关测试。原 4173 端口的旧服务未返回 COOP、COEP，重启后在原地址用 JSPI 实验选项复测 Chrome 126 和 132，均通过 PTC 状态保留、读写与只读权限测试。

## 关键决策

保留完整的 Wasm 异常语义和既有沙箱。使用单一包，无需用户设置第二个开关。

## 待办与阻塞

WebKit 在线运行新模块正常，断网重载子 Worker 时有静态 JS 导入失败。已在独立副本中验证合并子 Worker 依赖可修复。

## 建议下一步

补齐 `dsh-get edge` 的 Wasmer 脚本和 SDK 离线缓存，复测 WebKit。
