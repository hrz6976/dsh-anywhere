# 交接记录 — 152017 · GPT · pip 下载缓存

## 背景和改动

接续 [Linux 临时文件](152016-gpt-fixed-linux-scratch.md)。本地工作区通常只下载一次依赖，因此减少默认磁盘写入。保留 ext4 临时文件映射能力。

- [x] src/shared/linux-env.ts 设定 PIP_NO_CACHE_DIR=1。当前 shell 执行 unset PIP_NO_CACHE_DIR 即可允许缓存，不改写用户的 pip 配置文件。
- [x] src/worker/modules/edge/commands.ts 在进入 Node 时去掉这项 Linux 默认值。npm 与 pnpm 延续各自的缓存策略。
- [x] README.md 和 tests/e2e.spec.ts 覆盖默认关闭、显式启用以及安装后无 pip 缓存目录。

## 验证和后续

iPhone Air 的隔离聊天会话通过预设模型响应调用真实 bash。pip 和 python3 -m pip 两次下载 tabulate 都未写入缓存。取消环境变量后第二次下载 six 命中缓存，重启虚拟机后临时缓存消失。npm 在另一个空目录离线安装成功。pnpm 安装的依赖重启后仍能加载。

Chrome 的虚拟环境和本地 wheel 安装通过。Mac 上的 Python 联网测试通过了 mmap 和两项缓存策略断言，但系统 DNS 将 PyPI 解析到保留地址，连接被拒绝，缺少 tab-ok。推送后在 GitHub Actions 的 Chrome 分片复核真实下载。没有为此放宽网络限制。
