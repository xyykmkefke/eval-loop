# eval-loop · 可验证文生图的评估环

> **已封存（2026-12-18）**：本仓库不再维护、不接受功能改动；内容保留供查阅与复用。封存原因与复用提示见 [STATUS.md](STATUS.md)；解封须先在工作区 `TODO.md` 封存登记表登记原因。

> 一句话：**视觉模型看图打分 → 结构化反馈 → 回调骨架参数 → 毫秒级确定性重渲染，闭环把"大概像"修到"像"**。
> 上游：[genart-runtime](https://github.com/xyykmkefke/genart-runtime)（渲染/指纹）+ [text2skeleton](https://github.com/xyykmkefke/text2skeleton)（语义层）。
> 「可验证文生图」方向子项③（质量放大器）：没有它管线靠一次命中出图，有了它同样的文本收敛到更高形似度。

## 为什么这个环特别便宜

每轮迭代是**改参数重渲染**（毫秒级、确定性、逐字节可复现），不是重新扩散采样（秒级、随机）。骨架 JSON 是天然的"可编辑表示"——VLM 的建议有明确落点（part id + 字段），且合并后必须整体过 `validateSkeleton` 深校验，**闭环不出非法 params**。

## 闭环

```
渲染图 PNG ── VLM 评分（critic-v3 双维度：form 形态完整 + consistency 描述一致，score 为均值）
   │   输出 { score 0..10, issues: [{ part, problem, suggestion:{field, delta} }] }
   │   校验：ajv（critic-schema.json draft-07）
   ├─ score ≥ 阈值(默认7) → 交付（图 + 指纹 + 全程评分报告）
   └─ 否则 → pickApplicable 挑第一条可执行 issue → patch 合并（深校验兜底）
        → 重渲染重评分 → 最多 N=3 轮，不收敛交最优一轮
```

结构化硬约束：feedback 必须指向 part + 可执行字段，禁止自由文本直通；field 白名单
（椭圆部件 cx/cy/rx/ry、线条部件 width）；delta 支持 `"+40"/"-15"` 相对增量与绝对值；
同签名建议只执行一次（防抖动循环）；每轮只合并一条 issue（立项方案 §4 对策）。

## 用法

```bash
npm install

# mock 全链路演示（无密钥：mock 语义层 + mock critic 编排 5分→修→8分）
node cli.mjs "画一只坐着的橘猫" --seed 42

# 真实闭环：语义层 + VLM 都走 OpenAI 兼容端点（vision 用 T2S_VLM_MODEL）
T2S_PROVIDER=openai T2S_CRITIC=openai \
T2S_BASE_URL=... T2S_API_KEY=... T2S_MODEL=... T2S_VLM_MODEL=... \
  node cli.mjs "一只戴圣诞帽的雪人" --threshold 8 --max-rounds 3

npm test   # 55 项测试（未安装 visual-assert 时，双信号相关的 5 项显式 skip，不冒充 PASS）
```

产物（`output/loop/<slug>/`）：`round-N/`（每轮 skeleton.json + art.json + render.png，
**全过程留痕**，每轮指纹唯一）+ `report.json`（各轮评分/已应用修改/最优轮）。

## 目录

```
src/prompt-critic.js   critic-v3 模板（双维度标尺 + 六类 op + few-shot）
src/critic-schema.json 评分输出 draft-07 schema（score/form/consistency/issues/suggestion）
src/critic.js          VLM provider：scripted(测试) / mock(演示编排) / openai vision
src/patch.js           suggestion → 骨架 patch 合并（E2：100% 落到合法 params）
src/loop.js            闭环编排（E3：评分→回调→重渲染，留痕与最优轮选择）
src/genart.js          genart-runtime 桥接
examples/critic-labels.json   E1 人工标尺基线（9 张图人工分，供真实 VLM 对照）
```

## 里程碑与验收

| 里程碑 | 结果 |
|---|---|
| E1 评分器 | ✅ critic-v3 双维度；**真实 VLM form 维 ±1 一致率 9/9 达标**（对齐人工形态口径，见 text2skeleton/docs/real-endpoint-verification.md） |
| E2 回调执行 | ✅ 部件级修改 100% 落到合法 params：非法 delta/幽灵部件/字段不适用/合并出界全部拒绝回退（15 项测试，含 combo 多主体 subject 路由） |
| E3 闭环联调 | ✅ 闭环剧本测试全过（收敛/不收敛交最优/防抖动/评分失败兜底）；mock 全链路 CLI 实测 2 轮达标、每轮留痕、看图核验 patch 生效 |

验收口径（如实记录）：闭环逻辑（patch 合并 + 重渲染 + 指纹 + 留痕）全部真实管线验证；
**VLM 评分环节由 scripted/mock 剧本代替**——openai vision provider 已实现，提供
`T2S_BASE_URL / T2S_API_KEY / T2S_VLM_MODEL` 后可直接复跑真实闭环与一致率验收。

## 已知边界

- VLM 评分漂移：critic-v1 固定标尺 few-shot + 温度 0.2，真实端点接入后需按 E1 复验
- field 白名单暂不含 polygon 逐点/path 编辑——表达力升级走 schema 扩展，不动闭环骨架
- 依赖同级目录的 `genart-runtime` 与 `text2skeleton` 克隆（MVP 口径；后续可改 npm 包）
- `visual-assert` 未安装（不在默认工作区相对路径）时，5 项双信号用例显式 skip；设置环境变量 `VISUAL_ASSERT_ROOT` 指向 visual-assert 根目录即可启用
