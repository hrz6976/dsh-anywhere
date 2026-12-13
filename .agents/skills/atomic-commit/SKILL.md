---
name: atomic-commit
description: 用户要求原子提交、分阶段提交或按惯例提交时使用。每个可独立验证的改动连同测试和 Markdown 交接记录一起提交。
---

# 原子提交

按可独立验证和回退的行为拆分任务。每完成一个阶段就提交，再开始下一阶段。

1. 改变行为时，先写或更新测试，确认旧实现未满足预期。再实现改动，跑通相关测试和必要的构建检查。
2. 按 `handoff` 约定，在 `conversations/YYMMDD-主题/` 下为本阶段新建 `DDhhmm-模型-动作-对象.md`。记录改动、关键决策、验证结果、未验证项和下一步。
3. 只暂存本阶段的实现、测试、相关文档和这份交接记录。用 `git diff --cached` 核对范围，确保交接记录和代码在同一个提交里。
4. 用英文写提交标题，例如 `feat(workspace): select SSH hosts independently of the agent preset`。汇报提交哈希、验证结果和交接路径。仅在用户要求时推送。
