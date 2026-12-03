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

const HERE = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seed") args.seed = Number(argv[++i]);
    else if (a === "--palette") args.palette = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--provider") args.provider = argv[++i];
    else if (a === "--critic") args.critic = argv[++i];
    else if (a === "--max-rounds") args.maxRounds = Number(argv[++i]);
    else if (a === "--threshold") args.threshold = Number(argv[++i]);
    else if (a === "--help" || a === "-h") args.help = true;
    else args.positional.push(a);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || args.positional.length === 0) {
  console.log(`用法: node cli.mjs "<绘画描述>" [选项]
选项:
  --seed <n>          随机种子（默认 42）
  --palette <name>    dorian|nocturne|aubade|rhapsody|reverie（默认 dorian）
  --max-rounds <n>    闭环轮数上限（默认 3）
  --threshold <n>     通过阈值 0..10（默认 7）
  --provider <kind>   mock|openai（语义层，默认 mock）
  --critic <kind>     mock|openai（评估环，默认 mock）
  --out <dir>         输出目录（默认 output/loop）`);
  process.exit(args.help ? 0 : 1);
}

const text = args.positional.join(" ");
const seed = Number.isInteger(args.seed) && args.seed >= 0 ? args.seed : 42;
const palette = args.palette ?? "dorian";
const maxRounds = Number.isInteger(args.maxRounds) && args.maxRounds > 0 ? args.maxRounds : 3;
const threshold = Number.isInteger(args.threshold) && args.threshold >= 0 && args.threshold <= 10 ? args.threshold : 7;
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
