#!/usr/bin/env node
/**
 * 评估环 CLI（「可验证文生图」S4）：
 *
 *   node cli.mjs "画一只坐着的橘猫"
 *   node cli.mjs "一只戴圣诞帽的雪人" --seed 2026 --threshold 8 --max-rounds 3
 *   T2S_PROVIDER=openai T2S_CRITIC=openai T2S_BASE_URL=... T2S_API_KEY=... \
 *     T2S_MODEL=... T2S_VLM_MODEL=... node cli.mjs "一只圆滚滚的企鹅"
 *
 * 产出（<out>/<slug>/）：round-N/（每轮 skeleton.json + art.json + render.png）+ report.json。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createProvider } from "../text2skeleton/src/llm.js";
import { createCritic } from "./src/critic.js";
import { runLoop } from "./src/loop.js";
import { PALETTES } from "./src/genart.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 取一个数字型选项值（对照 text2skeleton/cli.mjs 的严格化做法）。
 * 之前直接 `Number(argv[++i])`：缺值或非数字得到 NaN，再被默认值静默回退，
 * 用户看到的运行时参数与命令行输入不一致。
 */
function numValue(argv, i, flag) {
  const raw = argv[i + 1];
  if (raw === undefined) return { error: `${flag} 需要一个数值参数` };
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return { error: raw.startsWith("-") ? `${flag} 需要一个数值参数` : `${flag} 的值不是数字: ${JSON.stringify(raw)}` };
  }
  return { value: n };
}

function parseArgs(argv) {
  const args = { positional: [] };
  const fail = (error) => {
    args.error = error;
    return args;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seed" || a === "--max-rounds" || a === "--threshold") {
      const { value, error } = numValue(argv, i, a);
      if (error) return fail(error);
      i++;
      if (a === "--seed") args.seed = value;
      else if (a === "--max-rounds") args.maxRounds = value;
      else args.threshold = value;
    } else if (a === "--palette" || a === "--out" || a === "--provider" || a === "--critic") {
      const v = argv[i + 1];
      if (v === undefined || v === "" || v.startsWith("--")) return fail(`${a} 需要一个${v === "" ? "非空" : ""}参数值`);
      i++;
      if (a === "--palette") args.palette = v;
      else if (a === "--out") args.out = v;
      else if (a === "--provider") args.provider = v;
      else args.critic = v;
    } else if (a === "--help" || a === "-h") args.help = true;
    else args.positional.push(a);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.error) {
  console.error(`[eval-loop] ${args.error}`);
  process.exit(1);
}
if (args.help || args.positional.length === 0) {
  console.log(`用法: node cli.mjs "<绘画描述>" [选项]
选项:
  --seed <n>          随机种子（默认 42；非负整数）
  --palette <name>    dorian|nocturne|aubade|rhapsody|reverie（默认 dorian）
  --max-rounds <n>    闭环轮数上限 1..20（默认 3）
  --threshold <n>     通过阈值 1..10（默认 7）
  --provider <kind>   mock|openai（语义层，默认 mock）
  --critic <kind>     mock|openai（评估环，默认 mock）
  --out <dir>         输出目录（默认 output/loop）`);
  process.exit(args.help ? 0 : 1);
}

const text = args.positional.join(" ");
// 语义上不合法的参数不再静默改写：以前 --seed abc 被悄悄换成 42、
// --threshold 99 被换成 7、--max-rounds 0 被换成 3，用户以为参数生效了。
if (args.seed !== undefined && (!Number.isInteger(args.seed) || args.seed < 0)) {
  console.error(`[eval-loop] --seed 必须是 >=0 的整数，收到 ${args.seed}`);
  process.exit(1);
}
if (args.threshold !== undefined && (!Number.isInteger(args.threshold) || args.threshold < 1 || args.threshold > 10)) {
  console.error(`[eval-loop] --threshold 必须是 1..10 的整数，收到 ${args.threshold}`);
  process.exit(1);
}
if (args.maxRounds !== undefined && (!Number.isInteger(args.maxRounds) || args.maxRounds < 1 || args.maxRounds > 20)) {
  console.error(`[eval-loop] --max-rounds 必须是 1..20 的整数，收到 ${args.maxRounds}`);
  process.exit(1);
}
const seed = args.seed ?? 42;
const palette = args.palette ?? "dorian";
// 非法调色板名会一路走到 pipeline 抛整段栈（指向 text2skeleton 内部），
// 用户看不出是自己参数写错。在入口按 genart 的合法表挡住。
if (!Object.hasOwn(PALETTES, palette)) {
  console.error(`[eval-loop] 未知调色板 ${JSON.stringify(palette)}，可选: ${Object.keys(PALETTES).join("|")}`);
  process.exit(1);
}
const maxRounds = args.maxRounds ?? 3;
const threshold = args.threshold ?? 7;
const provider = createProvider(args.provider ? { kind: args.provider } : {});
const critic = createCritic(args.critic ? { kind: args.critic } : {});

console.log(`[eval-loop] provider=${provider.kind} critic=${critic.kind} seed=${seed} palette=${palette} maxRounds=${maxRounds} threshold=${threshold}`);
console.log(`[eval-loop] 描述: ${text}`);

const result = await runLoop({ text, provider, critic, seed, palette, maxRounds, threshold });

if (!result.ok) {
  console.error(`[eval-loop] 语义层 ${result.attempts.length} 轮未产出合法骨架，闭环未开始`);
  for (const a of result.attempts) console.error(`  第 ${a.round + 1} 轮: ${a.errors.slice(0, 3).join(" | ")}`);
  process.exit(2);
}

const slug = `loop-${Date.now()}-${seed}`;
// --out 支持绝对路径：绝对路径直接作根，否则相对仓库目录（join 会把绝对段当子目录拼错）
const outRoot = args.out && isAbsolute(args.out) ? args.out : join(HERE, args.out ?? "output");
const runDir = join(outRoot, "loop", slug);
const report = {
  text,
  seed,
  palette,
  threshold,
  converged: result.converged,
  rounds: result.rounds,
  best: { round: result.best.round, score: result.best.score, fingerprint: result.best.fingerprint, applied: result.best.appliedIssue },
  history: result.history.map((h) => ({
    round: h.round,
    score: h.score ?? null,
    verdict: h.verdict ?? "",
    error: h.error ?? null,
    appliedIssue: h.appliedIssue,
    issues: h.issues,
    fingerprint: h.fingerprint,
  })),
};
mkdirSync(runDir, { recursive: true });

for (const h of result.history) {
  const dir = join(runDir, `round-${h.round}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "skeleton.json"), JSON.stringify(h.skeleton, null, 2));
  writeFileSync(join(dir, "art.json"), JSON.stringify(h.pack, null, 2));
  if (h.png) writeFileSync(join(dir, "render.png"), h.png);
}
writeFileSync(join(runDir, "report.json"), JSON.stringify(report, null, 2));

console.log("");
for (const h of result.history) {
  const line = h.error
    ? `  第 ${h.round + 1} 轮: 评分失败（${h.error.slice(0, 50)}…）`
    : `  第 ${h.round + 1} 轮: ${h.score}/10 ${h.appliedIssue ? `（已修: ${h.appliedIssue.part}.${h.appliedIssue.field} ${h.appliedIssue.delta}）` : ""}`;
  console.log(line);
}
const bestScore = typeof result.best.score === "number" ? `${result.best.score}/10` : "未评分";
console.log(`[eval-loop] ${result.converged ? `第 ${result.best.round + 1} 轮达标（≥${threshold}）` : `${result.rounds} 轮未达标，交付最优一轮（${bestScore}）`}`);
console.log(`[eval-loop] 最佳指纹: ${result.best.fingerprint}`);
console.log(`[eval-loop] 产物: ${runDir}`);
