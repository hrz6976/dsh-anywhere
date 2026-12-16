# 交接记录 — 161651-gpt-stopped-idle-vm

## 继承背景

上一阶段见 [161647-gpt-selected-office-fonts.md](./161647-gpt-selected-office-fonts.md)。

## 本次完成

- [x] VM 在桌面空闲 10 分钟、iOS App 空闲 5 分钟后探测后台进程，磁盘同步成功后停机。自动重启保留当前 Host 的 TMPDIR。

## 当前状态

涉及 `src/worker/vm/boot.ts`、`tests/unit/vm-lifecycle.test.ts`、`tests/vm-boot.spec.ts`。

原版两条新单测均失败。新 3 项 VM 单测通过。npm run build 后 Chrome 缩短计时的真实停机、后台 sleep 和重启保留临时文件测试通过。类型检查仅基线问题。

## 关键决策

按真实 exec、spawn、PTY 生命周期计数。检查启动后新增的用户进程，覆盖重定向后脱离父命令的任务。内核关闭期间的新请求等待磁盘锁释放，空闲停机不终止独立的 Office 等 Worker。

## 待验证与阻塞

未在真机等待自然的 5 分钟超时。Linux 私有根文件系统中的非持久修改会随 VM 结束。

## 下一步

接入 iOS 重任务前的空闲回收。
