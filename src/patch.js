/**
 * suggestion → 骨架 patch 的合并执行（E2，立项方案 §1 回调环节）。
 *
 * DSL：issue.suggestion = { field, delta }
 * - field 白名单：椭圆 fill 部件 cx/cy/rx/ry；stroke 部件 width——
 *   宁窄勿宽，polygon/path 的逐点编辑不做（VLM 给了也拒）；
 * - delta：数字 = 绝对值；字符串 "+40"/"-15" = 相对增量；
 * - **合并后必须整体过 validateSkeleton**（深校验兜底「修耳朵坏尾巴」），
 *   任一 issue 应用失败即拒绝该条并回退——宁可少修，不出非法 params。
 */
import { validateSkeleton } from "./genart.js";

const FIELD_BY_KIND = {
  ellipse: ["cx", "cy", "rx", "ry"],
  stroke: ["width"],
};

function parseDelta(delta, current) {
  if (typeof delta === "number" && Number.isFinite(delta)) return delta;
  if (typeof delta === "string") {
    const m = delta.match(/^([+-])(\d+(?:\.\d+)?)$/);
    if (!m) throw new Error(`delta "${delta}" 非法（需 "+n"/"-n" 或数字）`);
    return m[1] === "+" ? current + Number(m[2]) : current - Number(m[2]);
  }
  throw new Error(`delta ${JSON.stringify(delta)} 类型非法`);
}

/**
 * 应用单条 issue 到骨架，返回**新骨架**（不修改入参）。
 * 失败抛错（part 不存在 / field 不适用于该部件 / 合并后非法）。
 */
export function applyIssue(skeleton, issue) {
  const { part, suggestion } = issue ?? {};
  if (!part || !suggestion) throw new Error("issue 缺少 part 或 suggestion");
  const idx = skeleton.parts.findIndex((p) => p.id === part);
  if (idx === -1) throw new Error(`部件 "${part}" 不存在`);

  const target = skeleton.parts[idx];
  const { field, delta } = suggestion;
  const kind = target.shape ? (target.shape.type === "ellipse" ? "ellipse" : "unsupported-shape") : target.segments ? "stroke" : "unsupported";
  const allowed = FIELD_BY_KIND[kind];
  if (!allowed || !allowed.includes(field)) {
    throw new Error(`部件 "${part}"（${kind}）不接受字段 "${field}"（允许: ${allowed ? allowed.join("/") : "无"}）`);
  }

  // 深拷贝 + 应用
  const next = JSON.parse(JSON.stringify(skeleton));
  const t = next.parts[idx];
  if (field === "width") {
    t.width = parseDelta(delta, t.width);
  } else {
    t.shape[field] = parseDelta(delta, t.shape[field]);
  }

  // 合并后整体深校验——非法即拒绝（调用方捕获后回退旧骨架）
  validateSkeleton(next);
  return next;
}

/**
 * 从评分的 issues 里选出**可安全执行**的 top-1（跳过不可执行/已用尽的）。
 * @param applied 记录已应用过的 `${part}:${field}:${direction}` 签名集合，防抖动循环。
 * @returns {issue, signature, nextSkeleton} 或 null（无可执行建议）。
 */
export function pickApplicable(skeleton, critic, applied) {
  for (const issue of critic.issues ?? []) {
    const dir = typeof issue.suggestion?.delta === "string" && issue.suggestion.delta.startsWith("-") ? "-" : "+";
    const sig = `${issue.part}:${issue.suggestion?.field}:${dir}`;
    if (applied.has(sig)) continue; // 同方向重复建议 → 已试过，跳过防抖动
    try {
      const next = applyIssue(skeleton, issue);
      return { issue, signature: sig, nextSkeleton: next };
    } catch {
      // 该条不可执行（部件不存在/字段不适用/合并后非法）→ 试下一条
    }
  }
  return null;
}
