/**
 * P2 patch DSL 六类操作测试：
 * 旧 DSL 向后兼容 + recolor/add/remove/replace 合法路径 + 非法拒绝 + 防抖动签名。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { applyIssue, pickApplicable, issueSignature } from "../src/patch.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const snowman = () => JSON.parse(readFileSync(join(HERE, "..", "..", "text2skeleton", "fixtures", "snowman.json"), "utf8"));

const firstEllipse = (sk) => sk.parts.find((p) => p.shape?.type === "ellipse");

test("旧 DSL 向后兼容：无 op 的 {field, delta} 按 field 推断（cy→move）", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const next = applyIssue(sk, { part: head.id, suggestion: { field: "cy", delta: "+20" } });
  assert.equal(next.parts.find((p) => p.id === head.id).shape.cy, head.shape.cy + 20);
  assert.equal(issueSignature({ part: head.id, suggestion: { field: "cy", delta: "+20" } }), `move:${head.id}:cy:+`);
});

test("resize：rx 相对增量", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const next = applyIssue(sk, { part: head.id, suggestion: { op: "resize", field: "rx", delta: "+15" } });
  assert.equal(next.parts.find((p) => p.id === head.id).shape.rx, head.shape.rx + 15);
});

test("recolor：合法 role（fill 部件 → blush）", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const next = applyIssue(sk, { part: head.id, suggestion: { op: "recolor", field: "role", value: "blush" } });
  assert.equal(next.parts.find((p) => p.id === head.id).role, "blush");
});

test("recolor：非法 role 拒绝", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  assert.throws(
    () => applyIssue(sk, { part: head.id, suggestion: { op: "recolor", field: "role", value: "not-a-role" } }),
    /role "not-a-role" 非法/
  );
});

test("add：合法（与锚点重叠）→ parts+1 且整体合法", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const value = { id: "hat", role: "accent", shape: { type: "ellipse", cx: head.shape.cx, cy: head.shape.cy - head.shape.ry - 10, rx: 100, ry: 30 } };
  const next = applyIssue(sk, { part: head.id, suggestion: { op: "add", value } });
  assert.equal(next.parts.length, sk.parts.length + 1);
  assert.ok(next.parts.find((p) => p.id === "hat"));
});

test("add：悬空碎块（与锚点无重叠）拒绝", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const value = { id: "hat", role: "accent", shape: { type: "ellipse", cx: 20, cy: 20, rx: 10, ry: 10 } };
  assert.throws(() => applyIssue(sk, { part: head.id, suggestion: { op: "add", value } }), /悬空碎块/);
});

test("add：id 与现有部件冲突拒绝", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const value = { id: sk.parts[0].id, role: "accent", shape: { type: "ellipse", cx: head.shape.cx, cy: head.shape.cy, rx: 20, ry: 20 } };
  assert.throws(() => applyIssue(sk, { part: head.id, suggestion: { op: "add", value } }), /冲突/);
});

test("add：锚点部件不存在 → 明确报错而非 TypeError", () => {
  const value = { id: "hat", role: "accent", shape: { type: "ellipse", cx: 400, cy: 200, rx: 60, ry: 20 } };
  assert.throws(
    () => applyIssue(snowman(), { part: "ghost", suggestion: { op: "add", value } }),
    /锚点部件 "ghost" 不存在/
  );
});

test("remove：合法删除", () => {
  const sk = snowman();
  const target = sk.parts.find((p) => p.role === "whisker") ?? sk.parts.at(-1);
  const next = applyIssue(sk, { part: target.id, suggestion: { op: "remove" } });
  assert.equal(next.parts.length, sk.parts.length - 1);
  assert.ok(!next.parts.find((p) => p.id === target.id));
});

test("remove：幽灵部件拒绝", () => {
  assert.throws(() => applyIssue(snowman(), { part: "ghost", suggestion: { op: "remove" } }), /不存在/);
});

test("replace：合法（换 role + ellipse shape）", () => {
  const sk = snowman();
  const target = firstEllipse(sk);
  const next = applyIssue(sk, {
    part: target.id,
    suggestion: { op: "replace", value: { role: "accent", shape: { type: "ellipse", cx: target.shape.cx, cy: target.shape.cy, rx: 60, ry: 40 } } },
  });
  const t = next.parts.find((p) => p.id === target.id);
  assert.equal(t.role, "accent");
  assert.equal(t.shape.rx, 60);
});

test("replace：合并后出界拒绝（深校验兜底）", () => {
  const sk = snowman();
  const target = firstEllipse(sk);
  assert.throws(
    () => applyIssue(sk, { part: target.id, suggestion: { op: "replace", value: { shape: { type: "ellipse", cx: 5000, cy: 400, rx: 50, ry: 50 } } } }),
    /画布|超出/
  );
});

test("未知 op 拒绝", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  assert.throws(() => applyIssue(sk, { part: head.id, suggestion: { op: "teleport" } }), /未知 op/);
});

test("防抖动签名：add 同 id 稳定、remove/replace 可区分", () => {
  const s1 = issueSignature({ part: "head", suggestion: { op: "add", value: { id: "hat", role: "accent", shape: { type: "ellipse", cx: 1, cy: 2, rx: 3, ry: 4 } } } });
  const s2 = issueSignature({ part: "head", suggestion: { op: "add", value: { id: "hat", role: "accent", shape: { type: "ellipse", cx: 9, cy: 9, rx: 9, ry: 9 } } } });
  assert.equal(s1, s2); // 同 id 的 add 签名一致（不看 value 几何）
  assert.equal(issueSignature({ part: "tail", suggestion: { op: "remove" } }), "remove:tail");
  const r1 = issueSignature({ part: "head", suggestion: { op: "replace", value: { role: "accent" } } });
  const r2 = issueSignature({ part: "head", suggestion: { op: "replace", value: { role: "blush" } } });
  assert.notEqual(r1, r2); // 不同 value 的 replace 签名不同
});

test("防抖动签名：数值 delta 是绝对目标值，不同值不可判成同一签名", () => {
  // 数值 delta 表示「把字段设成这个绝对值」——300 与 340 是两次不同的修改，
  // 若签名只记方向（+），第二轮会被当成已应用建议跳过，闭环静默提前结束。
  const a = issueSignature({ part: "eye-l", suggestion: { field: "cy", delta: 300 } });
  const b = issueSignature({ part: "eye-l", suggestion: { field: "cy", delta: 340 } });
  assert.notEqual(a, b);
  // 相对增量语义不同：同方向重复仍应同签名（真正的防抖动）
  assert.equal(
    issueSignature({ part: "eye-l", suggestion: { field: "cy", delta: "+20" } }),
    issueSignature({ part: "eye-l", suggestion: { field: "cy", delta: "+20" } })
  );
  assert.equal(
    issueSignature({ part: "eye-l", suggestion: { field: "cy", delta: "+20" } }),
    issueSignature({ part: "eye-l", suggestion: { field: "cy", delta: "+99" } })
  ); // 相对增量同方向视为同一类建议，保持原有防抖动
});

test("防抖动签名：缺 value 的 recolor/replace 不再抛 TypeError", () => {
  // 签名是对外函数：残缺建议（schema 允许省略 value）必须能算出签名，
  // 是否可执行由 applyIssue 明确拒绝；不能在这里读 undefined.length 抛 TypeError。
  assert.equal(typeof issueSignature({ part: "head", suggestion: { op: "recolor", field: "role" } }), "string");
  assert.equal(typeof issueSignature({ part: "head", suggestion: { op: "replace" } }), "string");
});

test("pickApplicable：跳过非法 issue 选下一条可执行项", () => {
  const sk = snowman();
  const head = firstEllipse(sk);
  const critic = {
    issues: [
      { part: "ghost", problem: "x", suggestion: { op: "remove" } },
      { part: head.id, problem: "y", suggestion: { op: "recolor", field: "role", value: "bad" } },
      { part: head.id, problem: "z", suggestion: { field: "cy", delta: "+10" } },
    ],
  };
  const picked = pickApplicable(sk, critic, new Set());
  assert.ok(picked);
  assert.match(picked.signature, /^move:/);
});

test("闭环衔接：remove 建议执行 + 同签名防抖动", () => {
  const sk = snowman();
  const victim = sk.parts.find((p) => p.role === "whisker") ?? sk.parts.at(-1);
  const critic = { issues: [{ part: victim.id, problem: "多余部件", suggestion: { op: "remove" } }] };
  const picked = pickApplicable(sk, critic, new Set());
  assert.ok(picked);
  assert.equal(picked.nextSkeleton.parts.length, sk.parts.length - 1);
  assert.equal(pickApplicable(picked.nextSkeleton, critic, new Set([picked.signature])), null);
});
