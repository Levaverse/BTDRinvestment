// 锁定测试资产的四种入口在 M5 类别表里各归哪一类（M4B 2.12 验收第 6 项；手册附录 B.4"四种入口各怎么走"引用这些类别名）。
// 只调 change-classes.mjs 的 classify，不连库、不联网。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import { classify } from "../change-classes.mjs";

const hex = (n) => String(n).padStart(40, "a");
const T = hex(1);
const H = hex(2);
const C = hex(3);
const modules = verifyModules([
  { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
  { id: "checkout", dependsOn: ["foundation"], writablePaths: ["src/features/checkout/**"] },
]);
const change = (path, status = "M") => ({ path, status, oldMode: status === "A" ? "000000" : "100644", newMode: "100644" });
const facts = (overrides = {}) => ({
  phase: "pr", baseBranch: "integration", deliveryBranch: "integration", headBranch: "module/checkout", sameRepo: true, changes: [], parents: [T], modules,
  delivered: true, mergedBy: "maintainer", mergedByAuthorized: true, prNumber: 7, headSha: H, resultTree: C, existingTimestamps: new Set(["20260101000000"]), ...overrides,
});
const record = (allowedPaths) => ({
  approvalId: "pr7-" + T.slice(0, 12), kind: "foundation-repair", pr: 7, targetSha: T, baseSha: T, headSha: H, mergedTree: C, allowedPaths, migrationMode: "none",
});
const idOf = (result) => (result.ok ? result.classId : null);
const NAMES = ["e2e/support/labels.md", "e2e/support/labels.ts"];

describe("锁定测试资产的入口与类别（M4B 2.12）", () => {
  for (const delivery of ["integration", "main"]) {
    const where = delivery === "main" ? "极简档（交付分支是 main）" : "标准档（交付分支是 integration）";
    const target = { baseBranch: delivery, deliveryBranch: delivery };
    test(`${where}：fix/foundation-3 只改一个 spec → locked-test-erratum`, () => {
      const result = classify(facts({ ...target, headBranch: "fix/foundation-3", changes: [change("e2e/acceptance/checkout.spec.ts")] }));
      assert.equal(idOf(result), "locked-test-erratum");
    });
    test(`${where}：fix/foundation-4 改名称表两个文件，批准记录的 allowedPaths 恰为这两个路径 → foundation-repair`, () => {
      const result = classify(facts({ ...target, headBranch: "fix/foundation-4", changes: NAMES.map((p) => change(p)), approval: [record(NAMES)] }));
      assert.equal(idOf(result), "foundation-repair");
    });
    test(`${where}：fix/foundation-4 改名称表两个文件但没有批准记录 → 不属于任何类别`, () => {
      const result = classify(facts({ ...target, headBranch: "fix/foundation-4", changes: NAMES.map((p) => change(p)) }));
      assert.equal(result.ok, false);
    });
    test(`${where}：名称表勘误不属于 locked-test-erratum（碰 e2e/support/ 即不属此类）`, () => {
      const result = classify(facts({ ...target, headBranch: "fix/foundation-4", changes: NAMES.map((p) => change(p)), approval: [record(NAMES)] }));
      assert.notEqual(idOf(result), "locked-test-erratum");
    });
    test(`${where}：module/checkout 只把本板块开关改成 true → module`, () => {
      const result = classify(facts({ ...target, headBranch: "module/checkout", changes: [change("e2e/acceptance/delivered/checkout.json")] }));
      assert.equal(idOf(result), "module");
      assert.equal(result.owner, "checkout");
    });
  }
  test("docs/plan.md 与 labels.ts 同时改的 fix/foundation PR → 不属于任何类别（名称表勘误不改计划）", () => {
    // 没有批准记录：locked-test-erratum 不收 e2e/support/，foundation-repair 缺记录，别的类别头分支对不上。
    // （批准记录若把 docs/plan.md 也列进 allowedPaths，foundation-repair 现在会放行——那是批准人的责任，不在本任务范围。）
    const paths = ["docs/plan.md", "e2e/support/labels.ts"];
    const result = classify(facts({ headBranch: "fix/foundation-5", changes: paths.map((p) => change(p)) }));
    assert.equal(result.ok, false);
    assert.equal(result.candidates.includes("locked-test-erratum"), true);
  });
});
