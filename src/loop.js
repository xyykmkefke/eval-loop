/**
 * 评估环闭环（E3）：语义层 → 渲染 → VLM 评分 → 回调骨架 patch → 重渲染，
 * score ≥ 阈值交付，N=3 轮不收敛则交最优一轮并附全程评分报告（立项方案 §1）。
 *
 * 消费 ①genart-runtime（渲染/指纹）与 ②text2skeleton（语义层），本体只有：
 * 评分器（src/critic.js）+ patch 合并（src/patch.js）+ 本文件编排。
 */
import { Resvg } from "@resvg/resvg-js";
import { textToSkeleton } from "../../text2skeleton/src/pipeline.js";
import { validateSkeleton, buildPackage, verifyPackage, generateIR, renderSVG } from "./genart.js";
import { pickApplicable } from "./patch.js";
import { criticErrors } from "./critic.js";

/** 骨架 → 作品包 + SVG + PNG（每轮迭代都是毫秒级确定性重渲染）。 */
export function renderSkeleton(skeleton, { seed = 42, palette = "dorian", width = 800, height = 800 } = {}) {
  const clean = validateSkeleton(skeleton); // 非法即抛——闭环不出非法 params
  const pack = buildPackage({
    seed,
    algorithm: "skeleton-flat",
    params: { skeleton: clean, palette },
    render: { target: "svg", width, height },
  });
  const ir = generateIR(pack, pack.render);
  const svg = renderSVG(ir, pack.render);
  const png = new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng();
  return { pack, svg, png };
}

/**
 * 质量迭代闭环。
 * @returns 成功 { ok:true, best, history, rounds, threshold, converged }
 *          语义层失败 { ok:false, stage:"semantic", attempts }
 */
export async function runLoop({
  text,
  provider,
  critic,
  seed = 42,
  palette = "dorian",
  width = 800,
  height = 800,
  maxRounds = 3,
  threshold = 7,
} = {}) {
  if (!provider || !critic) throw new Error("必须提供 provider（语义层）与 critic（评估环）");
  const base = { seed, palette, width, height };

  const r0 = await textToSkeleton({ text, provider, seed, palette, width, height });
  if (!r0.ok) return { ok: false, stage: "semantic", attempts: r0.attempts, meta: r0.meta };
  let current = r0.skeleton;
  let rendered = renderSkeleton(current, base);

  const history = [];
  const applied = new Set(); // 已应用签名（防抖动循环）
  let converged = false;

  for (let round = 0; round < maxRounds; round++) {
    critic.setUserContext?.({ text, skeleton: current });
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

    const pick = pickApplicable(current, criticOut, applied);
    if (!pick) break; // 无可执行建议，交当前最优
    applied.add(pick.signature);
    entry.appliedIssue = { part: pick.issue.part, ...pick.issue.suggestion, problem: pick.issue.problem };
    current = pick.nextSkeleton;
    rendered = renderSkeleton(current, base);
  }

  const scored = history.filter((h) => typeof h.score === "number");
  const best = scored.length > 0 ? scored.reduce((a, b) => (b.score > a.score ? b : a)) : history[history.length - 1];
  return { ok: true, best, history, rounds: history.length, threshold, converged };
}
