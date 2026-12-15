# 交接记录 — 152016 · GPT · Linux 临时文件

## 问题与决策

iPhone 上聊天 bash 执行 pip 下载时报连接中断，但 curl 访问相同索引返回 200。CacheControl 在读写句柄上请求只读共享映射，512 字节本地文件即可在 9P 的 /tmp 复现 EINVAL。系统 DNS 和原有私网访问策略保持不变。

## 改动

- [x] src/shared/linux-env.ts 和 src/worker/vm/boot.ts 将 Linux 临时目录放在 ext4 的 /data/dsh-tmp，XDG 缓存位于其 cache 子目录。启动时清空并重建两者。
- [x] plugins/linux-runtime、execa 和 kwbox 区分 Linux 与宿主目录。工作区可写模式只添加一个 Linux 目录挂载，只读模式无新的写入权限。Node、Office 等继续通过 /tmp 和工作区交换文件。
- [x] tests/e2e.spec.ts 覆盖共享句柄映射、强制下载预装包、只读权限、重启清理及 Node 文件互通。

## 验证和后续

旧构建的 Chrome 沙箱检查拿到 /tmp 和空的 XDG 路径。更新后 Chrome 的权限、共享文件和重启清理检查通过。真机上两个新目录均能映射，Linux 与 Node 互读文件成功。整组改动通过类型检查、Web 构建和 134 项单测。Mac 的系统 DNS 将外部站点解析到保留网段，联网部分在真机和 CI 验证。

仍需显式共享的输出应写到 /tmp 或工作区。硬编码 9P 路径的程序仍有映射限制。下一步单独设置 pip 的缓存默认值，保留手动启用能力。
