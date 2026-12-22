- 状态:已归档（2026-12-18 封存）
- 创建日期:2026-12-12
- 最后更新:2026-12-22（B 类小缺口收口复核）
- 一句话说明:可验证文生图的评估环——VLM 结构化评分 → 骨架 patch 回调 → 确定性重渲染，闭环把「大概像」修到「像」。
- 归档原因:repro-opt 专项 11/11 收尾，v1.0.0（封存点 `de7ae71`）；桥接导出补齐、5 项 fixture 化已交付；真实 VLM 端点复验需 API key，作为解封条件保留。

## 状态

- **版本**:1.0.0（package.json）
- **当前里程碑**:E1 评分器、E2 回调执行、E3 闭环联调，全部完成（评分→回调→重渲染闭环）
- **测试命令与数量**:`npm test`（`node --test "test/*.test.mjs"`），**56 项**；无 visual-assert 时 55 pass / 1 skip（唯一 skip 为 VA 守护项），设 `VISUAL_ASSERT_ROOT` 指向真实 visual-assert 时为 **56 pass / 0 skip**
- **最近验证**:2026-12-22（真实 visual-assert 内核下 56/56 全过，fixture 语义无漂移）

## 已知缺口

- P1-1 genart 桥接导出对齐：已补齐 `COMBO_ALGORITHM` / `validateComboParams`（见 `repro-opt/backlog.md` P1-1）
- P1-2 visual-assert 可选依赖 skip：已 fixture 化，仅余 1 项 VA 守护 skip（见 `repro-opt/backlog.md` P1-2）
- P1-3 真实端点复验口径：VLM 评分环节默认 scripted/mock，真实端点复验见 `repro-opt/backlog.md` P1-3

## 仓库边界

- 只负责「评分→patch→重渲染」的闭环编排与留痕；语义翻译在 text2skeleton、渲染/指纹在 genart-runtime，本仓不重造骨架生成与渲染内核。

## 封存遗留项（2026-12-18 复核）

> 本节为封存时的真实遗留记录，供日后单独重启使用；封存仓不因这些项继续维护，也不设自动排期。

- **A 外部条件解封**：VLM 评分默认 scripted/mock，真实端点复验需 API key。
- **B 低优先小缺口（2026-12-22 已验证收口）**：visual-assert 可选依赖已 fixture 化；唯一 VA 守护 skip 属环境依赖（CI 无同级 visual-assert 目录，按设计降级）。设 `VISUAL_ASSERT_ROOT` 指向真实 visual-assert 内核后实测 **56/56 全过、0 skip**，fixture 语义与真实内核一致，无代码缺口；源码不改，保持封存。
