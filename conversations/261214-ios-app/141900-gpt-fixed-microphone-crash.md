# 交接记录 — 141900 · gpt · fixed-microphone-crash

## 继承的上下文

见 conversations/261214-ios-app/141858-gpt-added-native-interactions.md。用户在 Build 6 打开语音输入时连续闪退。设备上四份 DSH 崩溃报告都标明 TCC 因缺少 `NSMicrophoneUsageDescription` 终止进程。

## 本阶段完成

- [x] 先用新的包检查脚本验证旧签名包失败，确认缺失项与真机日志一致。
- [x] 补齐默认和中英文麦克风用途说明，将构建号升至 7。没有增加主动授权或后台录音。
- [x] 覆盖安装至原 iPhone，用户确认触发语音输入后出现麦克风弹窗且没有闪退。核对进程未重启，系统无新增 DSH 崩溃记录。

## 当前状态

| 文件 | 改动 |
|---|---|
| `ios/Info.plist`、`ios/InfoPlist.xcstrings` | 说明语音输入、麦克风测试与转写服务的用途 |
| `ios/check-permissions.sh` | 检查最终 App 内的默认及本地化相机、麦克风说明 |
| `ios/App.xcconfig`、`ios/NativeCapabilities.md` | 更新构建号和复测步骤 |

`bash ios/check-permissions.sh ios/build/DSH.app` 在 Build 6 失败，在 Build 7 真机包和模拟器包通过。签名通过 `codesign --verify --deep --strict`。模拟器运行检查通过，OPFS、Linux aarch64 和本机 Wisp 可用。沿用仓库锁定的依赖，在独立构建目录复测。未将签名、日志或构建产物加入仓库。

## 下一阶段任务

1. 在单独的测试环境复测拒绝授权后继续打字和允许后取消录音。
2. 若需要验证完整转写，使用获准的测试语音和配置好的服务。此次没有录制用户语音或发送内容。

## 关键决策

| 决策 | 理由 |
|---|---|
| 保留 WebKit 的按需授权 | 现有录音使用 `getUserMedia`，故障由应用缺少隐私用途声明引起 |
| 对打包结果做回归检查 | 可同时发现源文件漏写与构建后本地化资源缺失 |

## 阻碍

闪退修复已通过真机验证。拒绝授权与完整转写链路未实测。

## 建议下一步

后续发布前对最终 App 包执行权限检查。
