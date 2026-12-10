/**
 * CLI 参数严格化测试（cli.mjs）。
 *
 * 非法 seed / threshold / max-rounds / palette 必须在入口以非零码退出，
 * 不能静默回退默认值：--seed abc 曾回退 42、--threshold 99 曾回退 7、
 * --max-rounds 0 曾回退 3、--palette bogus 曾一路走到 pipeline 抛整段栈。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");

function run(args, extraEnv = {}) {
  // 隔离环境：避免 T2S_* 把测试打到真实端点。
  const { T2S_PROVIDER, T2S_BASE_URL, T2S_API_KEY, T2S_MODEL, T2S_VLM_MODEL, T2S_CRITIC, T2S_HEADERS, ...rest } =
    process.env;
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...rest, T2S_PROVIDER: "mock", T2S_CRITIC: "mock", ...extraEnv },
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const DESC = "画一只坐着的橘猫";
// 合法参数时 cli.mjs 会先打印 provider/critic 行；非法参数应在它之前退出。
const ENTERED_PIPELINE = /\[eval-loop\] provider=/;

test("CLI: --seed 非整数 → 报错退出，不回退 42", () => {
  const r = run([DESC, "--seed", "abc"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--seed 的值不是数字: "abc"/);
  assert.doesNotMatch(r.out, ENTERED_PIPELINE);
});

test("CLI: --threshold 越界（99）→ 报错退出，不回退 7", () => {
  const r = run([DESC, "--threshold", "99"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--threshold 必须是 1\.\.10 的整数/);
  assert.doesNotMatch(r.out, ENTERED_PIPELINE);
});

test("CLI: --max-rounds <1 → 报错退出，不回退 3", () => {
  const r = run([DESC, "--max-rounds", "0"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--max-rounds 必须是 1\.\.20 的整数/);
  assert.doesNotMatch(r.out, ENTERED_PIPELINE);
});

test("CLI: --palette 非 genart 五种 → 报错退出，不进入管线", () => {
  const r = run([DESC, "--palette", "bogus"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /未知调色板 "bogus"/);
  assert.doesNotMatch(r.out, ENTERED_PIPELINE);
});