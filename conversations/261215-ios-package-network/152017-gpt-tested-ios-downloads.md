# 交接记录 — 152017 · GPT · iOS 软件源自检

## 背景

接续 [Alpine 安装提示](152017-gpt-guided-alpine-installs.md)。访问首页成功不能验证包管理器会走完索引查询、文件下载和落盘步骤。已预装的软件包还可能令普通安装命令跳过下载。

## 改动

- [x] ios/DSHApp.swift 的 Debug 启动检查新增 --check-packages。与 --check-runtime 一起使用，分别记录 apk fetch sysbench 和 pip download six 的输出以及退出码。
- [x] apk 将包输出到空设备，pip 使用临时目录并在退出时清理。两者都不安装目标包。README.md 记录检查步骤。

## 验证和后续

签名 Debug Build 15 在 iPhone Air 上执行 --check-runtime --check-network --check-packages，HTTP 返回 200，apk 和 pip 均退出 0，pip 实际下载 six 1.17.0。已清理隔离测试会话并正常启动应用。iOS 构建、签名和权限检查通过。测试日志只保留在本地 ios/build/iphone-packages-15.json。

未在其他型号上重复本次真机检查。后续更新镜像时可用相同参数回归，分别检查日志里的 apk、pip 及 network 字段。
