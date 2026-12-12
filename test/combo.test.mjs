/**
 * 多主体闭环测试（combo）：renderSubjects / pickApplicableMulti 主体路由 /
 * critic schema subject 字段 / mock critic 多主体 / runLoop combo 全链路 / render-check 双信号。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { criticErrors, createCritic } from "../src/critic.js";
import { pickApplicableMulti } from "../src/patch.js";
import { renderSkeleton, renderSubjects, runLoop } from "../src/loop.js";
import { verifyPatchEffect } from "../src/render-check.js";
import { createProvider } from "../../text2skeleton/src/llm.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const T2S = join(HERE, "..", "..", "text2skeleton");
const snowman = () => JSON.parse(readFileSync(join(T2S, "fixtures", "snowman.json"), "utf8"));
const cat = () => JSON.parse(readFileSync(join(T2S, "..", "genart-runtime", "examples", "skeletons", "cat.json"), "utf8"));

// ————— renderSubjects —————

test("renderSubjects: 骨架数组 → combo 包 + RGBA 帧", () => {
  const r = renderSubjects([cat(), snowman()], { seed: 7 });
  assert.equal(r.pack.algorithm.id, "skeleton-combo");
  assert.ok(r.svg.includes("<svg"));
  assert.ok(r.png.length > 0);
  assert.equal(r.image.width, 800);
  assert.equal(r.image.data.length, 800 * 800 * 4);
});

test("renderSubjects: 1 个 / 5 个骨架直接拒绝", () => {
  assert.throws(() => renderSubjects([cat()]), /2–4/);
  assert.throws(() => renderSubjects([cat(), snowman(), cat(), snowman(), cat()]), /2–4/);
});

test("renderSubjects: column 布局可用，指纹随 layout 变化", () => {
  const row = renderSubjects([cat(), snowman()], { seed: 7, layout: "row" });
  const col = renderSubjects([cat(), snowman()], { seed: 7, layout: "column" });
  assert.notEqual(row.pack.fingerprint, col.pack.fingerprint);
});

// ————— pickApplicableMulti —————

test("pickApplicableMulti: subject 路由——只改目标主体，其余原样", () => {
  const a = snowman(), b = snowman();
  const issue = { part: "ball-bottom", subject: 1, problem: "偏高", suggestion: { field: "cy", delta: "+20" } };
  const pick = pickApplicableMulti([a, b], { issues: [issue] }, new Set());
  assert.ok(pick);
  assert.equal(pick.subject, 1);
  assert.equal(pick.signature.startsWith("s1:"), true);
  assert.equal(pick.nextSkeletons[0], a); // 主体 0 原引用未动
  const before = a.parts.find((p) => p.id === "ball-bottom").shape.cy;
  const after = pick.nextSkeletons[1].parts.find((p) => p.id === "ball-bottom").shape.cy;
  assert.equal(after, before + 20);
});

test("pickApplicableMulti: subject 缺省按 0；越界跳过后试下一条", () => {
  const s = snowman();
  const issue0 = { part: "ball-bottom", problem: "偏高", suggestion: { field: "cy", delta: "+20" } };
  const p1 = pickApplicableMulti([s], { issues: [issue0] }, new Set());
  assert.equal(p1.subject, 0);
  const issues = [
    { part: "x", subject: 9, problem: "越界", suggestion: { field: "cy", delta: "+10" } },
    { part: "ball-bottom", subject: 0, problem: "偏高", suggestion: { field: "cy", delta: "+15" } },
  ];
  const p2 = pickApplicableMulti([snowman()], { issues }, new Set());
  assert.equal(p2.subject, 0);
  assert.equal(p2.issue.part, "ball-bottom");
});

test("pickApplicableMulti: 全部不可执行返回 null", () => {
  const p = pickApplicableMulti([snowman()], { issues: [{ part: "no-such", problem: "x", suggestion: { field: "cy", delta: "+5" } }] }, new Set());
  assert.equal(p, null);
});

test("pickApplicableMulti: subject 缺省且主体 0 无此 part → 跨主体恢复路由到主体 1", () => {
  // VLM 漏写 subject 时的恢复路径：part id 在哪个主体存在就路由到哪个
  const a = snowman(), b = snowman();
  const issue = { part: "ball-bottom", problem: "偏高", suggestion: { field: "cy", delta: "+20" } }; // 无 subject
  const applied = new Set(["s0:move:ball-bottom:cy:+"]); // 主体 0 已试过该签名
  const pick = pickApplicableMulti([a, b], { issues: [issue] }, applied);
  assert.ok(pick, "应路由到主体 1 而非整体放弃");
  assert.equal(pick.subject, 1);
  assert.equal(pick.signature.startsWith("s1:"), true);
  const before = b.parts.find((p) => p.id === "ball-bottom").shape.cy;
  assert.equal(pick.nextSkeletons[1].parts.find((p) => p.id === "ball-bottom").shape.cy, before + 20);
});

// ————— critic schema v4：subject 字段 —————

test("critic schema: issue.subject 合法整数通过，字符串/越界拒绝", () => {
  const base = { score: 6, form: 6, consistency: 6, issues: [] };
  assert.equal(criticErrors({ ...base, issues: [{ part: "a", subject: 1, problem: "b", suggestion: { field: "cy", delta: "+10" } }] }), null);
  assert.ok(criticErrors({ ...base, issues: [{ part: "a", subject: "1", problem: "b", suggestion: { field: "cy", delta: "+10" } }] }) !== null);
  assert.ok(criticErrors({ ...base, issues: [{ part: "a", subject: 7, problem: "b", suggestion: { field: "cy", delta: "+10" } }] }) !== null);
});

// ————— mock critic 多主体 —————

test("mock critic: 骨架数组上下文 → 首轮 issue 带 subject:0", async () => {
  const critic = createCritic({ kind: "mock" });
  critic.setUserContext({ text: "猫和雪人", skeleton: [cat(), snowman()] });
  const out = await critic.review({ png: Buffer.alloc(0) });
  assert.equal(out.score, 5);
  assert.equal(out.issues[0].subject, 0);
  const again = await critic.review({ png: Buffer.alloc(0) });
  assert.equal(again.score, 8);
});

// ————— runLoop combo 全链路 —————

test("runLoop combo: 规划 → 双主体 → 主体 1 收 patch → 第二轮收敛", async () => {
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', JSON.stringify(cat()), JSON.stringify(snowman())],
  });
  const critic = createCritic({
    kind: "scripted",
    responses: [
      { score: 5, form: 5, consistency: 5, verdict: "雪人位置偏高", issues: [{ part: "ball-bottom", subject: 1, problem: "偏高", suggestion: { field: "cy", delta: "+20" } }] },
      { score: 8, form: 8, consistency: 8, verdict: "收敛", issues: [] },
    ],
  });
  const r = await runLoop({ text: "画一只猫和一个雪人", provider, critic, seed: 7, combo: true, threshold: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.converged, true);
  assert.equal(r.history.length, 2);
  // 主体路由正确：patch 打在 subject 1
  assert.equal(r.history[0].appliedIssue.subject, 1);
  const sk1 = r.history[1].skeleton[1];
  const cyAfter = sk1.parts.find((p) => p.id === "ball-bottom").shape.cy;
  const cyBefore = r.history[0].skeleton[1].parts.find((p) => p.id === "ball-bottom").shape.cy;
  assert.equal(cyAfter, cyBefore + 20);
  // B3 双信号：patchEffect 已生成；visual-assert 存在时必须判有效修改（CI 无该仓库时降级 available:false）
  assert.ok(r.history[0].patchEffect);
  if (r.history[0].patchEffect.available) assert.equal(r.history[0].patchEffect.effective, true);
});

test("runLoop combo: 规划器耗尽 → stage=plan", async () => {
  const provider = createProvider({ kind: "scripted", responses: ["不会", "还是不会"] });
  const critic = createCritic({ kind: "scripted", responses: [] });
  const r = await runLoop({ text: "画只猫", provider, critic, combo: true });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "plan");
});

test("runLoop combo: combo 阶段失败 → 保留 error 且 attempts 恒为数组", async () => {
  // 两个主体各自合法，但 layout 非法 → 打包失败（stage:"combo"）。此路径原先返回
  // attempts:undefined 且丢掉 error：调用方按契约遍历 attempts 会抛 TypeError，
  // 用户又看不到真正原因（layout 非法）。
  const provider = createProvider({
    kind: "scripted",
    responses: ['{"layout":"row","subjects":["一只猫","一个雪人"]}', JSON.stringify(cat()), JSON.stringify(snowman())],
  });
  const critic = createCritic({ kind: "scripted", responses: [] });
  const r = await runLoop({ text: "画一只猫和一个雪人", provider, critic, combo: true, layout: "diagonal" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "combo");
  assert.match(r.error, /layout/);
  assert.ok(Array.isArray(r.attempts), "attempts 必须是数组，调用方可安全遍历");
  assert.equal(r.attempts.length, 0);
  assert.ok(Array.isArray(r.perSubject) && r.perSubject.length === 2);
});

// ————— render-check（visual-assert 双信号） —————

const BLUE = [40, 90, 200, 255];
function solid(w, h, rgb = BLUE) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(rgb, i * 4);
  return { width: w, height: h, data };
}
function withRect(img, x0, y0, x1, y1, rgb = [220, 60, 60, 255]) {
  const data = Buffer.from(img.data);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) data.set(rgb, (y * img.width + x) * 4);
  return { width: img.width, height: img.height, data };
}

// fixture：把 visual-assert 的「分类结果」当数据预存，测试用 DI 注入，从而在无
// visual-assert 的环境里也真跑 render-check 的判定/归因/异常传播逻辑。
const FIXTURE = JSON.parse(readFileSync(join(HERE, "__fixtures__", "visual-assert-cases.json"), "utf8"));
const CASES = FIXTURE.cases;
const CASE_BY_ID = new Map(CASES.map((c) => [c.id, c]));

function buildImage(spec) {
  const [w, h] = spec.solid;
  const base = solid(w, h);
  return spec.rect ? withRect(base, ...spec.rect) : base;
}
function buildPair(id) {
  const c = CASE_BY_ID.get(id);
  if (!c) throw new Error(`fixture 缺少用例 ${id}`);
  return { before: buildImage(c.before), after: buildImage(c.after) };
}
function classifyFromFixture(id) {
  const c = CASE_BY_ID.get(id);
  if (!c) throw new Error(`fixture 缺少用例 ${id}`);
  if (c.expect.throws) {
    return () => { throw new Error(`尺寸不一致：${c.before.solid.join("x")} vs ${c.after.solid.join("x")}`); };
  }
  return () => structuredClone(c.expect);
}

test("verifyPatchEffect: 全同帧 → no-op（effective=false）", async () => {
  const { before, after } = buildPair("noop");
  const r = await verifyPatchEffect({ before, after, classifyPair: classifyFromFixture("noop") });
  assert.equal(r.available, true);
  assert.equal(r.effective, false);
  assert.equal(r.summary.raw, 0);
});

test("verifyPatchEffect: 新增色块 → real 变化（effective=true）", async () => {
  const { before, after } = buildPair("add-block");
  const r = await verifyPatchEffect({ before, after, classifyPair: classifyFromFixture("add-block") });
  assert.equal(r.available, true);
  assert.equal(r.effective, true);
  assert.ok(r.summary.real > 0);
  assert.ok(r.reasons.some((s) => s.includes("真实内容变化")));
});

test("verifyPatchEffect: ±2px 内平移 → drift 归因（v0 漂移搜索窗）", async () => {
  const { before, after } = buildPair("shift-2px");
  const r = await verifyPatchEffect({ before, after, classifyPair: classifyFromFixture("shift-2px") });
  assert.equal(r.available, true);
  assert.equal(r.effective, true);
  assert.ok(r.summary.drift > 0, `应识别为整像素平移，实际 ${JSON.stringify(r.summary)}`);
});

test("verifyPatchEffect: 大位移（>2px）按设计归 real——仍是有效修改", async () => {
  const { before, after } = buildPair("shift-large");
  const r = await verifyPatchEffect({ before, after, classifyPair: classifyFromFixture("shift-large") });
  assert.equal(r.available, true);
  assert.equal(r.effective, true);
  assert.ok(r.summary.real > 0);
});

test("verifyPatchEffect: 尺寸不一致抛错（v0 不做跨尺寸比对）", async () => {
  const { before, after } = buildPair("size-mismatch");
  await assert.rejects(
    () => verifyPatchEffect({ before, after, classifyPair: classifyFromFixture("size-mismatch") }),
    /尺寸不一致/,
  );
});

test("verifyPatchEffect: fixture 语义与真实 visual-assert 一致（无 visual-assert 时 skip）", async (t) => {
  // 守护：装上 visual-assert 后，同一批图像过真实内核，核对 fixture 是否漂移。
  const probe = await verifyPatchEffect({ before: solid(8, 8), after: solid(8, 8) });
  if (!probe.available) return t.skip("visual-assert 未安装，守护项跳过（仅此项依赖真实内核）");
  for (const c of CASES) {
    const { before, after } = buildPair(c.id);
    if (c.expect.throws) {
      await assert.rejects(() => verifyPatchEffect({ before, after }), new RegExp(c.expect.throws));
      continue;
    }
    const r = await verifyPatchEffect({ before, after });
    assert.equal(r.available, true);
    const f = c.expect;
    assert.equal(r.summary.raw === 0, f.raw.pixels === 0, `${c.id}: raw 是否为零与 fixture 不一致`);
    assert.equal(r.summary.real === 0, f.classes.real.pixels === 0, `${c.id}: real 是否为零与 fixture 不一致`);
    assert.equal(r.summary.drift === 0, f.classes.drift.pixels === 0, `${c.id}: drift 是否为零与 fixture 不一致`);
    const expectedEffective = f.raw.pixels > 0 && (f.classes.real.pixels > 0 || f.classes.drift.pixels > 0);
    assert.equal(r.effective, expectedEffective, `${c.id}: effective 与 fixture 不一致`);
  }
});
