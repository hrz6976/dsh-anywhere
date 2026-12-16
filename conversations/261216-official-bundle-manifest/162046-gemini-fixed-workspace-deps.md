# 交接记录 — 162046 · gemini · fixed-workspace-deps

## 继承上下文

新开任务目录 `conversations/261216-official-bundle-manifest/`，无前置交接记录。

用户在使用部分官方按需插件（如 `@deepseek-ai/dsh-subagent-codex`）时遇到报错：
`Official bundle @deepseek-ai/dsh-subagent-codex: source DSH installation /opt/dsh/node_modules/@deepseek-ai/dsh/package.json requires its complete workspace checkout`。

根因：`vendor/deepseek-harness/packages/boot/plugin-manager/src/official-install-target.ts` 通过检查 `installation.dependencies` 是否含 `workspace:` 前缀来区分「源码检出」与「发布版安装」；而 `scripts/pack-dist.ts` 打包 VFS 镜像时直接把 `vendor/deepseek-harness/apps/cli/package.json` 的 `dependencies`（含 93 个 `workspace:*` / `workspace:~` 项）原样写进了 `/opt/dsh/node_modules/@deepseek-ai/dsh/package.json`。

## 本次完成的工作

- [x] 新增回归测试 `tests/unit/pack-dist.test.ts`，先在旧 `dist/vfs-image.*.tar.gz` 上复现失败（确认包含 93 个 `workspace:` 依赖）。
- [x] 在 `scripts/pack-dist.ts` 中新增 `resolveWorkspaceVersion()`，生成打包版 installation manifest 时将 `workspace:*`、`workspace:~`、`workspace:^` 及显式 `workspace:<range>` 替换为对应 workspace 包的实际版本范围，缺失 workspace 包或版本号时立即报错。
- [x] 重新执行 `npm run build` 打包 `dist/`，并验证 `tests/unit/pack-dist.test.ts` 通过（`@deepseek-ai/dsh-subagent-codex` 和 `@deepseek-ai/dsh-subagent-claude-code` 均通过 `officialBundleInstallTarget` 解析为 `name@version` 注册表目标）。

## 当前状态

| 文件 | 变更 |
| --- | --- |
| `scripts/pack-dist.ts` | 新增 `resolveWorkspaceVersion()`，在构建 VFS installation manifest 的 `filteredDeps` 时将 `workspace:` 依赖解析为具体版本号 |
| `tests/unit/pack-dist.test.ts` | 新增单元测试，检查打包后的 `dist/vfs-image.*.tar.gz` 中 `node_modules/@deepseek-ai/dsh/package.json` 不再含 `workspace:` 依赖，且 `officialBundleInstallTarget` 对两个官方按需插件返回注册表 spec |
| `conversations/261216-official-bundle-manifest/162046-gemini-fixed-workspace-deps.md` | 本次交接记录 |

### 验证结果

- `npx vitest run --config vitest.config.ts tests/unit/pack-dist.test.ts`（修复前）：失败，检出 93 个 `workspace:` 依赖。
- `npm run typecheck`：本次改动的 `scripts/pack-dist.ts` 与 `tests/unit/pack-dist.test.ts` 无类型错误（工作区中另有未跟踪文件 `tests/unit/remote-transport.test.ts` 存在 4 个既有错误，非本次改动引入）。
- `npm run build`：通过，生成 `dist/vfs-image.ef949a4cd4f75c54.tar.gz`。
- `npx vitest run --config vitest.config.ts tests/unit/pack-dist.test.ts tests/unit/edge-plugins.test.ts tests/unit/opfs-vfs.test.ts`：3 个文件 19 个用例全部通过。

### 未验证项

- 未在浏览器端实测实际从 npm 下载并运行 `@deepseek-ai/dsh-subagent-codex` / `@deepseek-ai/dsh-subagent-claude-code`（两者依赖原生 CLI / 外部子进程，且取决于当前版本是否已发布到 npm）。
- 未运行完整 Playwright E2E 套件。

## 关键决策

| 决策 | 原因 |
| --- | --- |
| 在 `scripts/pack-dist.ts` 打包阶段替换 `workspace:`，不修改上游 `vendor/deepseek-harness` | 遵循最小上游补丁原则；打包后的 VFS 镜像语义上等同于已发布安装而非 monorepo 源码目录，`pack-dist.ts` 已在生成临时 `package.json` 且持有完整的 `workspaces` 索引 |
| 对未解析到的 `workspace:` 依赖直接抛错而非保留原值 | 避免未来上游新增依赖漏解析时静默退回 `workspace:` 并再次触发运行期错误 |

## 阻塞项

- 无。

## 建议下一步

如需在浏览器内真正使用或隐藏 `@deepseek-ai/dsh-subagent-codex` / `@deepseek-ai/dsh-subagent-claude-code`，先在本地 `npm run serve` 页面打开插件管理器确认注册表安装目标与实际运行兼容性。
