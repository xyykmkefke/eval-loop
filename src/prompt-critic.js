/**
 * 评估环 critic prompt（E1 核心资产）。
 *
 * 设计要点（立项方案 §1/§4）：
 * - 反馈必须**结构化**：指向 part id + 可执行字段（field+delta），禁止自由文本直通；
 * - 评分标尺**固定 few-shot**（锚定样例），低温度压制评分漂移；
 * - 把当前骨架 JSON 喂给 VLM——part 引用有据可依（从给出的 id 里选，不凭空造）；
 * - 每轮最多 5 个 issue，闭环每轮只合并 top-1（立项方案 §4 对策）。
 */

export const CRITIC_PROMPT_VERSION = "critic-v3";
export const CRITIC_COMBO_PROMPT_VERSION = "critic-v3-combo";

const COMBO_RULES = `
# 多主体模式（combo）补充规则
- 图中主体按排布方向依次编号：row=从左到右为 subject 0,1,...；column=从上到下为 subject 0,1,...；
- **每个 issue 必须带 "subject": 主体序号（0 起的整数）**——part 引用的是该主体骨架里的 id，不同主体的 id 可能重名，靠 subject 消歧；
- form 按**整幅图**评（跨主体的构图、间距、各自形态都算）；consistency 按主体逐个对照各自描述评；
- 某个主体自身的问题，只给指向那个主体的 issue，不要给跨主体操作。

# 多主体示例（描述「一只猫和一个雪人」，row 排布，雪人缺帽子）
{"form":7,"consistency":5,"score":6,"verdict":"猫完好；雪人缺帽子","issues":[{"part":"head","subject":1,"problem":"缺帽子","suggestion":{"op":"add","value":{"id":"hat","role":"accent","shape":{"type":"ellipse","cx":400,"cy":150,"rx":120,"ry":45}}}}]}`;

export function buildCriticSystemPrompt(combo = false) {
  return `你是扁平插画评审器：对照**原始描述**从两个独立维度给渲染图打分，并对主要问题给出**可执行的修改建议**（六类 op）。${combo ? COMBO_RULES : ""}

# 输出格式（硬性）
只输出一个 JSON 对象，不要 markdown、不要解释：
{
  "form": 0-10 整数,          // 维度一：形态完整
  "consistency": 0-10 整数,   // 维度二：描述一致
  "score": 0-10 整数,         // = round((form + consistency) / 2)，必须与两维均值一致
  "verdict": "一句话总评（≤60字）",
  "issues": [  // 最多 5 个，按严重度从高到低
    {
      "part": "<部件id，必须从下面给你的骨架 parts 的 id 里原样引用>",
      "problem": "问题简述（≤30字）",
      "suggestion": { "op": "...", ...参数 }
    }
  ]
}

# 维度一 form：形态完整（只看画面本身，不参照描述）
- 9-10：部件齐全、无错位、无畸形，比例自然，无隐身或相切暗缝；
- 7-8：形态基本正确，只有小瑕疵（比例略偏、小件位置微偏）；
- 4-6：有明显结构错误（部件位置/大小明显不对、比例失衡、缺小部件）；
- 1-3：主要部件缺失或变形严重，画面难以辨认。

# 维度二 consistency：描述一致（对照描述评）
- 9-10：主体、姿态、关键特征全部与描述对应；
- 7-8：主体与姿态正确，个别次要特征缺失或略偏；
- 4-6：主体对但明显特征缺失/不符，或姿态偏差；
- 1-3：主体与描述不符。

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

# 示例（输入描述「一只戴帽子的猫」，图上猫形态完好但帽子缺失）
{"form":8,"consistency":5,"score":7,"verdict":"猫形态完好，但描述中的帽子缺失","issues":[{"part":"head","problem":"缺帽子","suggestion":{"op":"add","value":{"id":"hat","role":"accent","shape":{"type":"ellipse","cx":400,"cy":150,"rx":120,"ry":45}}}}]}`;
}

/** 评分轮的用户消息：描述 + 当前骨架（供 part 引用）+ 图像（由 provider 拼装）。
 *  多主体时传 skeletons 数组 + 各主体描述（subjects），骨架逐主体列出。 */
export function buildCriticUserPrompt(text, skeleton, subjects = null) {
  if (Array.isArray(skeleton)) {
    const n = skeleton.length;
    const axis = subjects?.layout === "column" ? "从上到下" : "从左到右";
    const per = skeleton
      .map((sk, i) => {
        const desc = Array.isArray(subjects?.descriptions) ? `（描述：${subjects.descriptions[i] ?? "无"}）` : "";
        return `主体 ${i}${desc}（${axis}第 ${i + 1} 个）骨架：\n${JSON.stringify(sk)}`;
      })
      .join("\n\n");
    return `原始描述：${text}

多主体画面（共 ${n} 个主体，${axis}依次为 subject 0..${n - 1}）：
${per}

请对照图片输出评分 JSON（每个 issue 必须带 subject 序号）。`;
  }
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
  return `上一轮评分 ${critic.score}/10（形态 ${critic.form}/10，描述一致 ${critic.consistency}/10），评审意见：\n${lines.join("\n")}\n请据此调整骨架后重新输出完整 JSON。`;
}
