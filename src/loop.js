/**
 * 评估环闭环（E3）：语义层 → 渲染 → VLM 评分 → 回调骨架 patch → 重渲染，
 * score ≥ 阈值交付，N=3 轮不收敛则交最优一轮并附全程评分报告（立项方案 §1）。
 *
 * 消费 ①genart-runtime（渲染/指纹）与 ②text2skeleton（语义层），本体只有：
 * 评分器（src/critic.js）+ patch 合并（src/patch.js）+ 本文件编排。
 */
import { Resvg } from "@resvg/resvg-js";
import { textToSkeleton, textToSkeletons } from "../../text2skeleton/src/pipeline.js";
import { validateSkeleton, buildPackage, verifyPackage, generateIR, renderSVG, generateComboIR } from "./genart.js";
import { pickApplicable, pickApplicableMulti } from "./patch.js";
import { criticErrors } from "./critic.js";
import { verifyPatchEffect } from "./render-check.js";

/** 骨架 → 作品包 + SVG + PNG + RGBA 帧（每轮迭代都是毫秒级确定性重渲染）。
 *  image（RGBA）供 render-check 的确定性像素归因使用。 */
export function renderSkeleton(skeleton, { seed = 42, palette = "dorian", width = 800, height = 800 } = {}) {
  const clean = validateSkeleton(skeleton); // 非法即抛——闭环不出非法 params
  return renderPack({
    seed, palette, width, height,
    algorithm: "skeleton-flat",
    params: { skeleton: clean, palette },
  });
}

/** 骨架数组 → skeleton-combo 作品包 + 渲染（多主体闭环）。 */
export function renderSubjects(skeletons, { seed = 42, palette = "dorian", layout = "row", width = 800, height = 800 } = {}) {
  if (!Array.isArray(skeletons) || skeletons.length < 2 || skeletons.length > 4) {
    throw new Error("renderSubjects 需要 2–4 个骨架的数组");
  }
  return renderPack({
    seed, palette, width, height,
    algorithm: "skeleton-combo",
    params: { skeletons, palette, layout },
  });
}

function renderPack({ seed, palette, width, height, algorithm, params }) {
  const pack = buildPackage({
    seed,
    algorithm,
    params,
    render: { target: "svg", width, height },
  });
  const ir = algorithm === "skeleton-combo" ? generateComboIR(pack, pack.render) : generateIR(pack, pack.render);
  const svg = renderSVG(ir, pack.render);
  const res = new Resvg(svg, { fitTo: { mode: "width", value: width } }).render();
  const png = res.asPng();
  const image = { width: res.width, height: res.height, data: res.pixels };
  return { pack, svg, png, image };
}

/**
 * 质量迭代闭环（combo=true 时走多主体：textToSkeletons → 骨架数组 → skeleton-combo）。
 * @returns 成功 { ok:true, best, history, rounds, threshold, converged }
 *          失败 { ok:false, stage:"semantic"|"plan"|"combo", attempts, error? }
 *          （combo 失败另附 perSubject；attempts 恒为数组，调用方可安全遍历）
 */
export async function runLoop({
  text,
  provider,
  critic,
  seed = 42,
  palette = "dorian",
  layout,
  width = 800,
  height = 800,
  maxRounds = 3,
  threshold = 7,
  combo = false,
} = {}) {
  if (!provider || !critic) throw new Error("必须提供 provider（语义层）与 critic（评估环）");
  // 非法轮数会让循环一次都不执行，返回 ok:true 但 best 为 undefined，调用方取
  // best.round 直接崩——在入口明确拒绝。
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new Error(`maxRounds 必须是 ≥1 的整数，收到 ${JSON.stringify(maxRounds)}`);
  }
  const base = { seed, palette, width, height };

  let current, subjects, layoutUsed, rendered;
  // 运行时判定闭环形态：combo 请求但规划器拆出单主体（mode:"single"）时退化为单主体闭环
  let isCombo = combo;
  if (isCombo) {
    const r0 = await textToSkeletons({ text, provider, seed, palette, layout, width, height });
    if (!r0.ok) {
      // 失败契约：调用方按 attempts 逐条报告错误，但 combo 阶段（layout/palette 非法）
      // 与 semantic 阶段（某主体重试耗尽）都拿不到顶层 attempts——归一成 [] 并保留
      // error，否则调用方遍历 attempts 会抛 TypeError，真实原因也被吞掉。
      return {
        ok: false,
        stage: r0.stage ?? "semantic",
        error: r0.error,
        attempts: r0.attempts ?? [],
        perSubject: r0.perSubject,
        meta: r0.meta,
      };
    }
    if (r0.mode === "single") {
      isCombo = false;
      current = r0.skeleton;
      rendered = renderSkeleton(current, base);
    } else {
      current = r0.skeletons;
      subjects = r0.subjects;
      layoutUsed = r0.layout;
      rendered = renderSubjects(current, { ...base, layout: layoutUsed });
    }
  } else {
    const r0 = await textToSkeleton({ text, provider, seed, palette, width, height });
    if (!r0.ok) return { ok: false, stage: "semantic", attempts: r0.attempts, meta: r0.meta };
    current = r0.skeleton;
    rendered = renderSkeleton(current, base);
  }

  const history = [];
  const applied = new Set(); // 已应用签名（防抖动循环）
  let converged = false;

  for (let round = 0; round < maxRounds; round++) {
    critic.setUserContext?.(
      isCombo
        ? { text, skeleton: current, subjects: { descriptions: subjects, layout: layoutUsed } }
        : { text, skeleton: current }
    );
    let criticOut;
    try {
      criticOut = await critic.review({ png: rendered.png, text, skeleton: current });
      const errs = criticErrors(criticOut);
      if (errs) throw new Error(`评分输出非法: ${errs.join("; ")}`);
    } catch (e) {
      // 评分失败不阻断交付：终止并交当前最优（history 已有此前各轮）
      history.push({ round, error: e.message, fingerprint: rendered.pack.fingerprint, skeleton: current, pack: rendered.pack });
      break;
    }

    const entry = {
      round,
      score: criticOut.score,
      verdict: criticOut.verdict ?? "",
      issues: criticOut.issues ?? [],
      appliedIssue: null,
      fingerprint: rendered.pack.fingerprint,
      skeleton: current,
      pack: rendered.pack,
      svg: rendered.svg,
      png: rendered.png,
    };
    history.push(entry);
    if (criticOut.score >= threshold) {
      converged = true;
      break;
    }
    if (round + 1 >= maxRounds) break;

    const pick = isCombo ? pickApplicableMulti(current, criticOut, applied) : pickApplicable(current, criticOut, applied);
    if (!pick) break; // 无可执行建议，交当前最优
    applied.add(pick.signature);
    entry.appliedIssue = {
      ...(isCombo ? { subject: pick.subject } : {}),
      part: pick.issue.part,
      ...pick.issue.suggestion,
      problem: pick.issue.problem,
    };
    const beforeImage = rendered.image;
    current = isCombo ? pick.nextSkeletons : pick.nextSkeleton;
    rendered = isCombo
      ? renderSubjects(current, { ...base, layout: layoutUsed })
      : renderSkeleton(current, base);
    // B3 双信号：确定性渲染检查——该 patch 是否真的在像素层面产生了有效变化
    entry.patchEffect = await verifyPatchEffect({ before: beforeImage, after: rendered.image }).catch((e) => ({
      available: false,
      effective: null,
      action: null,
      reasons: [`渲染检查失败: ${e.message}`],
      summary: null,
    }));
  }

  const scored = history.filter((h) => typeof h.score === "number");
  const best = scored.length > 0 ? scored.reduce((a, b) => (b.score > a.score ? b : a)) : history[history.length - 1];
  // 全部轮次都评分失败时 best 是错误轮（无 score）。显式置 null，避免调用方把
  // undefined 当分数——CLI 曾因此打印「交付最优一轮（undefined/10）」。
  if (best && best.score === undefined) best.score = null;
  return { ok: true, best, history, rounds: history.length, threshold, converged, mode: isCombo ? "combo" : "single" };
}
