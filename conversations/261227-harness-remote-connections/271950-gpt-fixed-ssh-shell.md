# 交接记录 — 271950 · gpt · fixed-ssh-shell

## 已有背景

真实 OpenSSH 使用 fish 登录时，目录枚举脚本未得到预期结果。

## 本阶段工作

- [x] 为远程命令与终端启动脚本加入 `/bin/sh` 包装，覆盖引号、反斜杠和通配符。

## 当前状态

`src/shared/ssh-workspace.ts` 负责转义，`src/page/ssh.ts` 统一调用。Go 测试服务器仅解析脚本，不执行输入。

`tests/unit/ssh-workspace.test.ts` 在 sh 和 fish 上通过。使用独立密钥和本地 OpenSSH 验证了带单引号的目录、文件权限、Git 与交互终端。Go 竞态检测通过。

## 待验证项

未通过真实公网或私网节点验证。

## 关键决策

目录与命令依赖 POSIX 语法，交互终端继续启动账号自己的 shell。

## 阻碍

远端需提供 `/bin/sh`，终端需要 PTY。

## 建议下一步

需要扩展 shell 覆盖时，先用真实登录 shell 运行 `tests/unit/ssh-workspace.test.ts` 中的脚本。
