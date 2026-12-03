/**
 * 评估环测试（E1 评分器校验 / E2 patch 合并 / E3 闭环编排）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { criticErrors, createCritic } from "../src/critic.js";
import { applyIssue, pickApplicable } from "../src/patch.js";
import { renderSkeleton, runLoop } from "../src/loop.js";
import { verifyPackage } from "../src/genart.js";
import { createProvider } from "../../text2skeleton/src/llm.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const snowman = () => JSON.parse(readFileSync(join(ROOT, "..", "text2skeleton", "fixtures", "snowman.json"), "utf8"));

// ————— E1: 评分输出校验 —————

test("critic: 合法评分通过", () => {
  const out = { score: 6, form: 6, consistency: 6, verdict: "耳朵偏高", issues: [{ part: "eye-l", problem: "偏高", suggestion: { field: "cy", delta: "+40" } }] };
  assert.equal(criticErrors(out), null);
});

test("critic: score 越界 / issues 结构错 / delta 非法 / field 未知 全部拒绝", () => {
  assert.ok(criticErrors({ score: 11, form: 11, consistency: 11, issues: [] }) !== null);
  assert.ok(criticErrors({ score: 5 }) !== null); // 缺 issues
  assert.ok(criticErrors({ score: 5, form: 5, consistency: 5, issues: [{ part: "a", problem: "b" }] }) !== null); // 缺 suggestion
  assert.ok(criticErrors({ score: 5, form: 5, consistency: 5, issues: [{ part: "a", problem: "b", suggestion: { field: "cx", delta: "++5" } }] }) !== null);
  assert.ok(criticErrors({ score: 5, form: 5, consistency: 5, issues: [{ part: "a", problem: "b", suggestion: { field: "color", delta: 1 } }] }) !== null);
  assert.ok(criticErrors({ score: 5, form: 5, consistency: 5, issues: [], extra: 1 }) !== null); // 未知字段
});

// ————— E2: patch 合并（验收：部件级修改 100% 落到合法 params） —————

test("applyIssue: 相对增量生效且不改原骨架", () => {
  const sk = snowman();
  const before = JSON.stringify(sk);
  const eye = sk.parts.find((p) => p.id === "eye-l");
  const next = applyIssue(sk, { part: "eye-l", suggestion: { field: "cy", delta: "+40" } });
  assert.equal(next.parts.find((p) => p.id === "eye-l").shape.cy, eye.shape.cy + 40);
  assert.equal(JSON.stringify(sk), before); // 原骨架不可变
});

test("applyIssue: 绝对值生效", () => {
  const next = applyIssue(snowman(), { part: "eye-l", suggestion: { field: "cy", delta: 300 } });
  assert.equal(next.parts.find((p) => p.id === "eye-l").shape.cy, 300);
});

test("applyIssue: stroke 部件 width 可调", () => {
  const next = applyIssue(snowman(), { part: "hat-band", suggestion: { field: "width", delta: "+6" } });
  assert.equal(next.parts.find((p) => p.id === "hat-band").width, 20);
});

test("applyIssue: 非法 delta / 不存在 part / 字段不适用 全部拒绝", () => {
  const sk = snowman();
  assert.throws(() => applyIssue(sk, { part: "eye-l", suggestion: { field: "cy", delta: "++5" } }), /delta/);
  assert.throws(() => applyIssue(sk, { part: "nope", suggestion: { field: "cy", delta: "+1" } }), /不存在/);
  // hat-top 是 polygon——逐点编辑不支持，field rx 必须拒
  assert.throws(() => applyIssue(sk, { part: "hat-top", suggestion: { field: "rx", delta: "+1" } }), /不接受/);
});

test("applyIssue: 合并后出画布 → 深校验拒绝（不产出非法 params）", () => {
  assert.throws(
    () => applyIssue(snowman(), { part: "eye-l", suggestion: { field: "cy", delta: 800 } }),
    /超出画布/
  );
});

test("pickApplicable: 跳过不可执行项取下一条；签名防抖动", () => {
  const sk = snowman();
  const critic = {
    score: 5, form: 5, consistency: 5,
    issues: [
      { part: "nope", problem: "幽灵部件", suggestion: { field: "cy", delta: "+10" } }, // 不存在 → 跳过
      { part: "hat-top", problem: "polygon 不支持", suggestion: { field: "rx", delta: "+10" } }, // 不适用 → 跳过
      { part: "eye-l", problem: "偏高", suggestion: { field: "cy", delta: "+30" } },
    ],
  };
  const pick = pickApplicable(sk, critic, new Set());
  assert.equal(pick.issue.part, "eye-l");
  // 同签名已应用过 → 跳过防抖动（v2 签名格式 op:part:field:dir）
  const pick2 = pickApplicable(sk, critic, new Set(["move:eye-l:cy:+"]));
  assert.equal(pick2, null);
});

// ————— E3: 闭环编排 —————

test("renderSkeleton: 确定性指纹", () => {
  const a = renderSkeleton(snowman(), { seed: 42 });
  const b = renderSkeleton(snowman(), { seed: 42 });
  assert.equal(a.pack.fingerprint, b.pack.fingerprint);
  assert.ok(Buffer.isBuffer(a.png) && a.png.length > 1000);
});

test("loop: 低分→修改→达标 收敛剧本", async () => {
  const provider = createProvider({ kind: "mock" }); // 「雪人」→ snowman
  const critic = createCritic({
    kind: "scripted",
    responses: [
      { score: 5, form: 5, consistency: 5, verdict: "眼睛偏高", issues: [{ part: "eye-l", problem: "偏高", suggestion: { field: "cy", delta: "+40" } }] },
      { score: 8, form: 8, consistency: 8, verdict: "达标", issues: [] },
    ],
  });
  const r = await runLoop({ text: "戴礼帽的雪人", provider, critic, seed: 42, maxRounds: 3, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.converged, true);
  assert.equal(r.rounds, 2);
  assert.equal(r.best.score, 8);
  assert.equal(r.history[0].appliedIssue.part, "eye-l");
  assert.equal(verifyPackage(r.best.pack).ok, true);
  // 第二轮的骨架确实应用了 +40
  const eyeR1 = r.history[1].skeleton.parts.find((p) => p.id === "eye-l");
  const eyeR0 = r.history[0].skeleton.parts.find((p) => p.id === "eye-l");
  assert.equal(eyeR1.shape.cy, eyeR0.shape.cy + 40);
});

test("loop: 3 轮全低分 → 交最优一轮", async () => {
  const provider = createProvider({ kind: "mock" });
  const critic = createCritic({
    kind: "scripted",
    responses: [
      { score: 5, form: 5, consistency: 5, issues: [{ part: "eye-l", problem: "偏高", suggestion: { field: "cy", delta: "+20" } }] },
      { score: 6, form: 6, consistency: 6, issues: [{ part: "blush-l", problem: "腮红偏高", suggestion: { field: "cy", delta: "+15" } }] },
      { score: 6, form: 6, consistency: 6, issues: [] },
    ],
  });
  const r = await runLoop({ text: "雪人", provider, critic, seed: 42, maxRounds: 3, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.converged, false);
  assert.equal(r.rounds, 3);
  assert.equal(r.best.score, 6);
});

test("loop: 评分输出非法 → 终止并交已评轮", async () => {
  const provider = createProvider({ kind: "mock" });
  const critic = createCritic({
    kind: "scripted",
    responses: [
      { score: 9, form: 9, consistency: 9, issues: [] },
      { score: 42, form: 42, consistency: 42, issues: [] }, // 非法 score
    ],
  });
  const r = await runLoop({ text: "雪人", provider, critic, seed: 42, maxRounds: 3, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 1); // 第 1 轮达标即停，非法评分未触达
  assert.equal(r.best.score, 9);
});

test("loop: 首轮评分失败 → 未评分轮显式 score=null（不产生 undefined 分数）", async () => {
  const provider = createProvider({ kind: "mock" });
  // 首轮即返回非法评分：全程没有任何成功评分的轮次
  const critic = createCritic({ kind: "scripted", responses: [{ score: 99, form: 99, consistency: 99, issues: [] }] });
  const r = await runLoop({ text: "雪人", provider, critic, seed: 42, maxRounds: 3, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 1);
  assert.equal(r.best.score, null); // 显式 null，CLI/报告不会出现 undefined/10
  assert.ok(r.best.error);
});

test("loop: maxRounds 非法（0/-1/小数）直接拒绝，不产出 best=undefined", async () => {
  const provider = createProvider({ kind: "mock" });
  const critic = createCritic({ kind: "mock" });
  for (const bad of [0, -1, 1.5]) {
    await assert.rejects(
      () => runLoop({ text: "雪人", provider, critic, maxRounds: bad }),
      /maxRounds 必须是 ≥1 的整数/
    );
  }
});

test("loop: 建议全不可执行 → 单轮交付", async () => {
  const provider = createProvider({ kind: "mock" });
  const critic = createCritic({
    kind: "scripted",
    responses: [
      { score: 4, form: 4, consistency: 4, issues: [{ part: "ghost", problem: "不存在", suggestion: { field: "cy", delta: "+10" } }] },
    ],
  });
  const r = await runLoop({ text: "雪人", provider, critic, seed: 42, maxRounds: 3, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.rounds, 1);
  assert.equal(r.best.score, 4);
});

test("loop: mock critic 演示编排（5 分→8 分）收敛", async () => {
  const provider = createProvider({ kind: "mock" });
  const critic = createCritic({ kind: "mock" });
  const r = await runLoop({ text: "雪人", provider, critic, seed: 7, maxRounds: 3, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.converged, true);
  assert.equal(r.rounds, 2);
});
