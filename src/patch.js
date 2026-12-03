/**
 * suggestion → 骨架 patch 的合并执行（E2，立项方案 §1 回调环节）。
 *
 * DSL：issue.suggestion = { op?, field?, delta?, value? }
 * 六类 op（op 缺省时按 field 推断，向后兼容 v1 的 {field, delta}）：
 * - move   ：field cx/cy（椭圆部件平移）；delta 相对增量或绝对值
 * - resize ：field rx/ry（椭圆半径）或 width（线条线宽）
 * - recolor：field "role"，value = 新 role（须属该部件类型的 role 枚举）
 * - add    ：part = 锚点部件 id，value = 新部件 {id?, role, shape}（MVP 仅 ellipse）；
 *            几何守则：新部件包围盒必须与锚点部件包围盒重叠（悬空碎块直接拒）
 * - remove ：删除 issue.part 指向的部件
 * - replace：value = {role?, shape?} 部分替换目标部件
 *
 * 安全原则不变：
 * - 合并后**整体过 validateSkeleton**（深校验兜底），任一 issue 应用失败即拒绝该条；
 * - 防抖动签名 op:part:field:dir（几何）/ op:part[:valueHash]（结构），同签名只执行一次；
 * - 宁窄勿宽：polygon 逐点编辑不做（VLM 给了也拒）。
 */
import { validateSkeleton, FILL_ROLES, STROKE_ROLES } from "./genart.js";

const FIELD_BY_KIND = {
  ellipse: ["cx", "cy", "rx", "ry"],
  stroke: ["width"],
};

function partKind(p) {
  return p.shape ? (p.shape.type === "ellipse" ? "ellipse" : "fill-shape") : p.segments || p.shape?.type === "path" ? "stroke" : "unsupported";
}

/** 部件包围盒 [minX, minY, maxX, maxY]（重叠检测用）。 */
function bbox(p) {
  if (p.shape?.type === "ellipse") {
    const r = Math.max(p.shape.rx, p.shape.ry);
    return [p.shape.cx - r, p.shape.cy - r, p.shape.cx + r, p.shape.cy + r];
  }
  if (p.shape?.type === "rect") {
    return [p.shape.x, p.shape.y, p.shape.x + p.shape.w, p.shape.y + p.shape.h];
  }
  if (p.shape?.type === "polygon") {
    const xs = p.shape.points.map((q) => q.x);
    const ys = p.shape.points.map((q) => q.y);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  const segs = p.segments ?? p.shape?.segments;
  if (segs) {
    const xs = [], ys = [];
    for (const s of segs) {
      for (const k of ["x", "y", "cx", "cy"]) {
        if (typeof s[k] === "number") (k.endsWith("y") ? ys : xs).push(s[k]);
      }
    }
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  return null;
}

function overlaps(a, b) {
  if (!a || !b) return false;
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

/** 短哈希（replace/add 的 value 签名用）。 */
function hash8(obj) {
  const s = JSON.stringify(obj);
  // 缺 value 的 replace/recolor 也必须有稳定签名：返回固定标记而非读 undefined.length
  // 抛 TypeError；value 具体是否合法由 applyIssue 以明确错误拒绝。
  if (s === undefined) return "#missing"; // '#' 不在 base36 字符集内，与真实哈希值不会撞
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(0, 8);
}

function parseDelta(delta, current) {
  if (typeof delta === "number" && Number.isFinite(delta)) return delta;
  if (typeof delta === "string") {
    const m = delta.match(/^([+-])(\d+(?:\.\d+)?)$/);
    if (!m) throw new Error(`delta "${delta}" 非法（需 "+n"/"-n" 或数字）`);
    return m[1] === "+" ? current + Number(m[2]) : current - Number(m[2]);
  }
  throw new Error(`delta ${JSON.stringify(delta)} 类型非法`);
}

/** issue 签名（防抖动）：同签名建议只执行一次。 */
export function issueSignature(issue) {
  const { part, suggestion } = issue ?? {};
  const op = suggestion?.op ?? (["cx", "cy"].includes(suggestion?.field) ? "move" : "resize");
  if (op === "add") return `add:${suggestion?.value?.id ?? `${part}-new`}`;
  if (op === "remove") return `remove:${part}`;
  if (op === "replace" || op === "recolor") return `${op}:${part}:${hash8(suggestion?.value)}`;
  // 数值 delta 是「绝对目标值」而不是方向：必须把值本身写进签名。
  // 只按方向记会把 cy:=300 与 cy:=340 判成同一条已应用建议，第二轮被当成重复
  // 静默跳过，闭环在没有产生任何修改的情况下提前收工。
  if (typeof suggestion?.delta === "number" && Number.isFinite(suggestion.delta)) {
    return `${op}:${part}:${suggestion?.field}:=${suggestion.delta}`;
  }
  const dir = typeof suggestion?.delta === "string" && suggestion.delta.startsWith("-") ? "-" : "+";
  return `${op}:${part}:${suggestion?.field}:${dir}`;
}

function applyGeometric(skeleton, idx, suggestion) {
  const { field, delta } = suggestion;
  const kind = partKind(skeleton.parts[idx]);
  const allowed = FIELD_BY_KIND[kind];
  if (!allowed || !allowed.includes(field)) {
    throw new Error(`部件 "${skeleton.parts[idx].id}"（${kind}）不接受字段 "${field}"（允许: ${allowed ? allowed.join("/") : "无"}）`);
  }
  const t = skeleton.parts[idx];
  if (field === "width") t.width = parseDelta(delta, t.width);
  else t.shape[field] = parseDelta(delta, t.shape[field]);
}

function applyRecolor(skeleton, idx, suggestion) {
  if (suggestion.field !== "role") throw new Error(`recolor 的 field 必须是 "role"`);
  const t = skeleton.parts[idx];
  const legal = t.shape ? FILL_ROLES : STROKE_ROLES;
  if (!legal.includes(suggestion.value)) {
    throw new Error(`部件 "${t.id}" 的新 role "${suggestion.value}" 非法（允许: ${legal.join("/")}）`);
  }
  t.role = suggestion.value;
}

function applyAdd(skeleton, idx, suggestion) {
  const anchor = skeleton.parts[idx];
  const v = suggestion.value;
  if (!v || typeof v !== "object") throw new Error("add 的 value 必须是新部件对象 {role, shape}");
  if (!FILL_ROLES.includes(v.role)) throw new Error(`add 部件 role "${v.role}" 非法（MVP 仅 fill 部件: ${FILL_ROLES.join("/")}）`);
  if (v.shape?.type !== "ellipse") throw new Error("add 部件 MVP 仅支持 ellipse shape");
  const id = v.id ?? `${anchor.id}-new`;
  if (skeleton.parts.some((p) => p.id === id)) throw new Error(`add 部件 id "${id}" 与现有部件冲突`);
  const part = { id, role: v.role, shape: { type: "ellipse", cx: v.shape.cx, cy: v.shape.cy, rx: v.shape.rx, ry: v.shape.ry } };
  if (!overlaps(bbox(part), bbox(anchor))) {
    throw new Error(`add 部件 "${id}" 与锚点 "${anchor.id}" 无重叠（悬空碎块）`);
  }
  skeleton.parts.push(part);
}

function applyRemove(skeleton, idx) {
  skeleton.parts.splice(idx, 1);
}

function applyReplace(skeleton, idx, suggestion) {
  const v = suggestion.value;
  if (!v || typeof v !== "object") throw new Error("replace 的 value 必须是 {role?, shape?}");
  const t = skeleton.parts[idx];
  if (v.role !== undefined) {
    const legal = t.shape ? FILL_ROLES : STROKE_ROLES;
    if (!legal.includes(v.role)) throw new Error(`replace 的新 role "${v.role}" 非法（允许: ${legal.join("/")}）`);
    t.role = v.role;
  }
  if (v.shape !== undefined) {
    if (!v.shape || !["ellipse", "polygon", "rect"].includes(v.shape.type)) throw new Error("replace 的 shape.type 仅支持 ellipse/polygon/rect");
    t.shape = JSON.parse(JSON.stringify(v.shape));
  }
  if (v.role === undefined && v.shape === undefined) throw new Error("replace 的 value 至少含 role 或 shape 之一");
}

/**
 * 应用单条 issue 到骨架，返回**新骨架**（不修改入参）。
 * 失败抛错（part 不存在 / op 或 field 不适用 / 合并后非法）。
 */
export function applyIssue(skeleton, issue) {
  const { part, suggestion } = issue ?? {};
  if (!part || !suggestion) throw new Error("issue 缺少 part 或 suggestion");
  const op = suggestion.op ?? (["cx", "cy"].includes(suggestion.field) ? "move" : "resize");
  const idx = skeleton.parts.findIndex((p) => p.id === part);
  if (idx === -1 && op !== "add") throw new Error(`部件 "${part}" 不存在`);
  // add 的 part 是锚点 id：锚点缺失要在进入 applyAdd 前明确拒绝，否则会在
  // parts[-1] 上取 undefined.shape 抛 TypeError，掩盖真实原因。
  if (op === "add" && idx === -1) throw new Error(`add 的锚点部件 "${part}" 不存在`);

  const next = JSON.parse(JSON.stringify(skeleton));
  switch (op) {
    case "move":
    case "resize":
      applyGeometric(next, idx, suggestion);
      break;
    case "recolor":
      applyRecolor(next, idx, suggestion);
      break;
    case "add":
      applyAdd(next, idx, suggestion);
      break;
    case "remove":
      applyRemove(next, idx);
      break;
    case "replace":
      applyReplace(next, idx, suggestion);
      break;
    default:
      throw new Error(`未知 op "${op}"（允许: move/resize/recolor/add/remove/replace）`);
  }

  // 合并后整体深校验——非法即拒绝（调用方捕获后回退旧骨架）
  validateSkeleton(next);
  return next;
}

/**
 * 多主体路由：从评分的 issues 里选出**可安全执行**的 top-1，应用到 subjects[target]。
 * issue.subject 指定主体序号；缺省时按 0,1,2,… 顺序逐主体尝试（VLM 漏写 subject 的
 * 恢复路径——part id 在哪个主体存在就路由到哪个）；越界直接跳过。
 * @param applied 签名集合（含 subject 前缀），防抖动循环。
 * @returns {issue, subject, signature, nextSkeletons} 或 null（无可执行建议）。
 */
export function pickApplicableMulti(subjects, critic, applied) {
  for (const issue of critic.issues ?? []) {
    const explicit = Number.isInteger(issue?.subject) ? issue.subject : null;
    if (explicit !== null && (explicit < 0 || explicit >= subjects.length)) continue;
    const order = explicit !== null ? [explicit] : [...subjects.keys()];
    for (const subject of order) {
      try {
        const sig = issueSignature(issue);
        const multiSig = `s${subject}:${sig}`;
        if (applied.has(multiSig)) continue;
        const next = applyIssue(subjects[subject], issue);
        const nextSkeletons = subjects.map((sk, i) => (i === subject ? next : sk));
        return { issue, subject, signature: multiSig, nextSkeletons };
      } catch {
        // 该主体上不可执行 → 显式 subject 直接结束；缺省则试下一个主体
        if (explicit !== null) break;
      }
    }
  }
  return null;
}

/**
 * 从评分的 issues 里选出**可安全执行**的 top-1（跳过不可执行/已用尽的）。
 * @param applied issueSignature 集合，防抖动循环。
 * @returns {issue, signature, nextSkeleton} 或 null（无可执行建议）。
 */
export function pickApplicable(skeleton, critic, applied) {
  for (const issue of critic.issues ?? []) {
    try {
      const sig = issueSignature(issue);
      if (applied.has(sig)) continue; // 同签名重复建议 → 已试过，跳过防抖动
      const next = applyIssue(skeleton, issue);
      return { issue, signature: sig, nextSkeleton: next };
    } catch {
      // 该条不可执行（部件不存在/op 不适用/合并后非法）→ 试下一条
    }
  }
  return null;
}
