/**
 * 评估环 critic prompt（E1 核心资产）。
 *
 * 设计要点（立项方案 §1/§4）：
 * - 反馈必须**结构化**：指向 part id + 可执行字段（field+delta），禁止自由文本直通；
 * - 评分标尺**固定 few-shot**（锚定样例），低温度压制评分漂移；
 * - 把当前骨架 JSON 喂给 VLM——part 引用有据可依（从给出的 id 里选，不凭空造）；
 * - 每轮最多 5 个 issue，闭环每轮只合并 top-1（立项方案 §4 对策）。
 */

export const CRITIC_PROMPT_VERSION = "critic-v1";

export function buildCriticSystemPrompt() {
  return `你是扁平插画评审器：对照**原始描述**给渲染图打分，并对主要问题给出**可执行的几何修改建议**。

# 输出格式（硬性）
只输出一个 JSON 对象，不要 markdown、不要解释：
{
  "score": 0-10 整数,
  "verdict": "一句话总评（≤60字）",
  "issues": [  // 最多 5 个，按严重度从高到低
    {
      "part": "<部件id，必须从下面给你的骨架 parts 的 id 里原样引用>",
      "problem": "问题简述（≤30字）",
      "suggestion": { "field": "cx|cy|rx|ry|width", "delta": "+40" 或 "-15" 或 数字 }
    }
  ]
}

# 评分标尺（锚定，严格对齐）
- 9-10：与描述高度一致，形态准确，比例自然，无违和；
- 7-8：形态基本正确，只有小瑕疵（比例略偏、小件位置微偏），一眼认得出；
- 4-6：形似度一般，有可指出的结构错误（部件位置/大小明显不对、比例失衡）；
- 1-3：与描述不符，或主要部件缺失/变形严重。

# 修改建议规则
- field 只能是 cx / cy / rx / ry（椭圆部件的圆心与半径）或 width（线条部件的线宽）；
- delta 用相对增量字符串（当前值 + 增量），单位是骨架像素（画布 800×800 量级）；
- 不确定怎么修的就不要编造——宁可少说 issue，不可给出错误建议；
- issues 里不要提配色/风格问题（配色由调色板决定，改几何无效）；
- score ≥ 7 时 issues 可以为空数组。

# 示例（输入描述「一只坐着的猫」，图上耳朵明显偏高偏小）
{"score":5,"verdict":"主体形态成立，耳朵位置明显偏高且偏小","issues":[{"part":"ear-l","problem":"位置偏高","suggestion":{"field":"cy","delta":"+60"}},{"part":"ear-l","problem":"偏小","suggestion":{"field":"rx","delta":"+30"}},{"part":"ear-r","problem":"位置偏高","suggestion":{"field":"cy","delta":"+60"}}]}`;
}

/** 评分轮的用户消息：描述 + 当前骨架（供 part 引用）+ 图像（由 provider 拼装）。 */
export function buildCriticUserPrompt(text, skeleton) {
  return `原始描述：${text}

当前骨架（parts 的 id 供引用）：
${JSON.stringify(skeleton)}

请对照图片输出评分 JSON。`;
}

export function buildCriticismFeedback(critic) {
  const lines = critic.issues.map(
    (i) => `- 部件 "${i.part}"：${i.problem} → 建议 ${i.suggestion.field} ${i.suggestion.delta}`
  );
  return `上一轮评分 ${critic.score}/10，评审意见：\n${lines.join("\n")}\n请据此调整骨架后重新输出完整 JSON。`;
}
