# 交接记录 — 152017 · GPT · Alpine 安装提示

## 背景和决策

真机上 apk install sysbench 在解析参数时失败。apk add sysbench 在工作区写入模式下需要修改只读的系统目录。沿用原有单次审批，不放宽沙箱权限。pip 缓存策略见 [pip 下载缓存](152017-gpt-disabled-pip-cache.md)。

## 改动

- [x] plugins/browser-workspace/src/index.ts 仅给本地有 bash 工具的 Agent 说明 Alpine 的 apk add、受限时针对原命令的单次申请，以及 Python 用户级安装。
- [x] README.md 说明包管理器和权限要求。tests/e2e.spec.ts 在本地和 SSH 两种工作区检查模型请求中的安装提示。

## 验证和后续

原 Web 构建缺少该提示。重建后，本地和 SSH 两项 Chrome 用例均通过。iPhone Air 上 apk fetch sysbench 成功，授权一次后可安装 sysbench，下一条命令仍受工作区写入限制。测试用本地预设回复调用真实工具，未测试在线模型是否每次都会按提示选择重试。若再遇到类似问题，先查看实际命令、退出码和权限模式。
