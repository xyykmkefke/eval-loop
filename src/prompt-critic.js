/**
 * 评估环 critic prompt（E1 核心资产）。
 *
 * 设计要点（立项方案 §1/§4）：
 * - 反馈必须**结构化**：指向 part id + 可执行字段（field+delta），禁止自由文本直通；
 * - 评分标尺**固定 few-shot**（锚定样例），低温度压制评分漂移；
 * - 把当前骨架 JSON 喂给 VLM——part 引用有据可依（从给出的 id 里选，不凭空造）；
 * - 每轮最多 5 个 issue，闭环每轮只合并 top-1（立项方案 §4 对策）。
 */

export const CRITIC_PROMPT_VERSION = "critic-v2";

export function buildCriticSystemPrompt() {
  return `你是扁平插画评审器：对照**原始描述**给渲染图打分，并对主要问题给出**可执行的修改建议**（六类 op）。

# 输出格式（硬性）
只输出一个 JSON 对象，不要 markdown、不要解释：
{
  "score": 0-10 整数,
  "verdict": "一句话总评（≤60字）",
  "issues": [  // 最多 5 个，按严重度从高到低
    {
      "part": "<部件id，必须从下面给你的骨架 parts 的 id 里原样引用>",
      "problem": "问题简述（≤30字）",
      "suggestion": { "op": "...", ...参数 }
    }
  ]
}

# 评分标尺（锚定，严格对齐）
- 9-10：与描述高度一致，形态准确，比例自然，无违和；
- 7-8：形态基本正确，只有小瑕疵（比例略偏、小件位置微偏），一眼认得出；
- 4-6：形似度一般，有可指出的结构错误（部件位置/大小明显不对、比例失衡）；
- 1-3：与描述不符，或主要部件缺失/变形严重。

# 六类修改建议（op）
- move   平移椭圆部件：suggestion = { "op":"move", "field":"cx"|"cy", "delta":"+40" 或 "-15" 或 数字 }
- resize 缩放椭圆半径/线宽：suggestion = { "op":"resize", "field":"rx"|"ry"|"width", "delta":"..." }
- recolor 改部件风格槽位：suggestion = { "op":"recolor", "field":"role", "value":"新role" }
- add    新增椭圆部件（挂在你引用的锚点部件上，必须与它有重叠）：suggestion = { "op":"add", "part":"<锚点id>", "value":{ "id":"新部件id", "role":"fill角色", "shape":{ "type":"ellipse", "cx":数字, "cy":数字, "rx":数字, "ry":数字 } } }
- remove 删除多余部件：suggestion = { "op":"remove" }（part 即目标 id）
- replace 替换部件的 role 或 shape：suggestion = { "op":"replace", "value":{ "role":"...", "shape":{...} } }（二者至少其一）
- delta 单位是骨架像素（画布 800×800 量级）；
- 不确定怎么修的就不要编造——宁可少说 issue，不可给出错误建议；
- issues 里不要提配色色调问题（配色由调色板决定）；部件缺失/多余优先用 add/remove；
- score ≥ 7 时 issues 可以为空数组。

# 示例（输入描述「一只戴帽子的猫」，图上帽子缺失、耳朵偏高）
{"score":5,"verdict":"猫形态成立，但描述中的帽子缺失，耳朵偏高","issues":[{"part":"head","problem":"缺帽子","suggestion":{"op":"add","value":{"id":"hat","role":"accent","shape":{"type":"ellipse","cx":400,"cy":150,"rx":120,"ry":45}}}},{"part":"ear-l","problem":"位置偏高","suggestion":{"op":"move","field":"cy","delta":"+60"}}]}`;
}

/** 评分轮的用户消息：描述 + 当前骨架（供 part 引用）+ 图像（由 provider 拼装）。 */
export function buildCriticUserPrompt(text, skeleton) {
  return `原始描述：${text}

当前骨架（parts 的 id 供引用）：
${JSON.stringify(skeleton)}

请对照图片输出评分 JSON。`;
}

export function buildCriticismFeedback(critic) {
  const lines = critic.issues.map((i) => {
    const s = i.suggestion ?? {};
    const detail = s.op === "add" || s.op === "replace"
      ? `value=${JSON.stringify(s.value)}`
      : s.op === "remove"
        ? "删除该部件"
        : `${s.field ?? ""} ${s.delta ?? ""}`;
    return `- 部件 "${i.part}"：${i.problem} → ${s.op ?? "move"} ${detail}`;
  });
  return `上一轮评分 ${critic.score}/10，评审意见：\n${lines.join("\n")}\n请据此调整骨架后重新输出完整 JSON。`;
}
