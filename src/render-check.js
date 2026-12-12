/**
 * 确定性渲染检查层（B3：visual-assert 联动）。
 *
 * 思路：VLM 评的是「语义对不对」，visual-assert 判的是「像素层面 patch 是否真的按
 * 预期生效」——双信号互证，压 VLM 幻觉误判。patch 应用后重渲染，把前后两帧 RGBA
 * 交给 visual-assert 判定内核 v0（顺序 aa → drift → font → real 归因）：
 * - 全零差异 + real=0：patch 是 no-op（VLM 建议没产生任何视觉变化）；
 * - real/drift 有像素：patch 确实改了画面（drift 说明是平移类修改，与 move 对得上）；
 * - 只有 aa/font：大概率是渲染器亚像素噪声，不算有效修改。
 *
 * visual-assert 是同级工作区目录（视觉断言/visual-assert），运行时动态 import、
 * 失败降级为 { available:false }——不把它变成打包依赖，仓库克隆后无它也能跑。
 * 可用环境变量 VISUAL_ASSERT_ROOT 指向 visual-assert 根目录覆盖默认相对路径；
 * 未设置时沿用默认工作区相对路径。
 */
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_VA_ROOT = join(HERE, "..", "..", "..", "视觉断言", "visual-assert");
const VA_ROOT_ENV = process.env.VISUAL_ASSERT_ROOT?.trim();
const VA_ROOT = VA_ROOT_ENV || DEFAULT_VA_ROOT;
const VA_ROOT_SOURCE = VA_ROOT_ENV ? "VISUAL_ASSERT_ROOT" : "默认相对路径";
const VA_CLASSIFY = join(VA_ROOT, "src", "classify.mjs");

let classifyPairCache;
async function getClassifyPair() {
  if (classifyPairCache === undefined) {
    try {
      classifyPairCache = (await import(pathToFileURL(VA_CLASSIFY).href)).classifyPair;
    } catch {
      // visual-assert 是工作区同级目录、不是打包依赖：缺席时显式告警再降级，
      // 避免调用方把 available:false 误当成“通过”。
      classifyPairCache = null;
      console.warn(`[eval-loop] visual-assert 未安装（${VA_CLASSIFY}，来源 ${VA_ROOT_SOURCE}），双信号验证被跳过`);
    }
  }
  return classifyPairCache;
}

/**
 * 比较前后两帧渲染，归因 patch 的视觉效果。
 * @param before/after {width, height, data} RGBA（resvg render().pixels 即可）
 * @returns {available, effective, action, reasons, summary}
 *   available=false 时表示 visual-assert 不可用（调用方跳过该信号）。
 */
export async function verifyPatchEffect({ before, after, classifyPair: injectedClassifyPair } = {}) {
  if (!before || !after) throw new Error("verifyPatchEffect 需要 before/after 两帧 RGBA 图像");
  // classifyPair 仅供测试注入预存分类结果；生产调用不传该参，仍走动态 import 真实内核。
  const classifyPair = injectedClassifyPair ?? (await getClassifyPair());
  if (!classifyPair) return { available: false, effective: null, action: null, reasons: ["visual-assert 不可用，跳过确定性渲染检查"], summary: null };
  const report = classifyPair(before, after);
  const cls = report.classes ?? {};
  const summary = {
    raw: report.raw?.pixels ?? 0,
    aa: cls.aa?.pixels ?? 0,
    font: cls.font?.pixels ?? 0,
    drift: cls.drift?.pixels ?? 0,
    real: cls.real?.pixels ?? 0,
    unknown: report.unknown?.pixels ?? 0,
    driftRegions: (report.drift ?? []).length,
  };
  const effective = summary.raw > 0 && (summary.real > 0 || summary.drift > 0);
  const reasons = [...(report.verdict?.reasons ?? [])];
  if (summary.raw === 0) reasons.push("patch 未产生任何像素变化（no-op）");
  else if (summary.real === 0 && summary.drift === 0) reasons.push("仅有亚像素/字形级噪声，不算有效修改");
  else if (summary.drift > 0 && summary.real === 0) reasons.push("变化为整像素平移（与 move 类 patch 吻合）");
  else reasons.push(`patch 产生了真实内容变化（real=${summary.real}px）`);
  return { available: true, effective, action: report.verdict?.action ?? null, reasons, summary };
}
