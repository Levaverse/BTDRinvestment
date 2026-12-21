// batch-io.mjs 的交付分支判断（2.5，M6A-RD-21）：真实的临时 Git 仓库，origin 是只有 main、没有 integration 的裸仓库。BI-1 到 BI-4。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { openForge } from "../../../.ai/bin/batch-io.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const flags = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
const git = (cwd, ...args) => execFileSync("git", [...flags, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let dir;
let work;
let mainSha;
let sideSha;
before(() => {
  dir = makeFixtureDir("m6a-batch-io");
  const origin = join(dir, "origin.git");
  work = join(dir, "work");
  git(dir, "init", "--bare", "-b", "main", origin);
  git(dir, "clone", origin, work);
  git(work, "checkout", "-b", "main");
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", "a.txt");
  git(work, "commit", "-m", "main commit");
  git(work, "push", "origin", "main");
  mainSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-b", "module/side");
  writeFileSync(join(work, "b.txt"), "b\n");
  git(work, "add", "b.txt");
  git(work, "commit", "-m", "side commit");
  git(work, "push", "origin", "module/side");
  sideSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "main");
});
after(() => removeFixtureDir(dir));

describe("isOnDelivery：只有 main 的 origin", () => {
  test("BI-1 main 上的提交为真，没合进 main 的分支提交为假", () => {
    const forge = openForge(work);
    assert.equal(forge.isOnDelivery(mainSha, "main"), true);
    assert.equal(forge.isOnDelivery(sideSha, "main"), false);
  });

  test("BI-2 不给第二个参数（或给了别的名字）→ 抛 isOnDelivery needs the delivery branch", () => {
    const forge = openForge(work);
    assert.throws(() => forge.isOnDelivery(mainSha), /isOnDelivery needs the delivery branch/);
    assert.throws(() => forge.isOnDelivery(mainSha, "dev"), /isOnDelivery needs the delivery branch/);
  });

  test("BI-3 integration 不在这个 origin 上 → 抛 The delivery branch integration is not on origin（不回 false）", () => {
    const forge = openForge(work);
    assert.throws(() => forge.isOnDelivery(mainSha, "integration"), /The delivery branch integration is not on origin/);
  });

  test("BI-4 补建 integration 之后 isOnDelivery(sha, 'integration') 正常（回归）", () => {
    git(work, "push", "origin", "main:refs/heads/integration");
    const forge = openForge(work);
    assert.equal(forge.isOnDelivery(mainSha, "integration"), true);
    assert.equal(forge.isOnDelivery(sideSha, "integration"), false);
  });
});

describe("远端与本地分支读取、带旧值的删除", () => {
  test("remoteBranchHead、localBranchHead、worktreeHolding", () => {
    const forge = openForge(work);
    assert.equal(forge.remoteBranchHead("module/side"), sideSha);
    assert.equal(forge.remoteBranchHead("module/none"), null);
    assert.equal(forge.localBranchHead("module/side"), sideSha);
    assert.equal(forge.localBranchHead("module/none"), null);
    assert.equal(forge.worktreeHolding("module/side"), null);
    const wt = join(dir, "wt");
    git(work, "worktree", "add", wt, "module/side");
    assert.ok(forge.worktreeHolding("module/side")?.replaceAll("\\", "/").endsWith("/wt"), "分支被另一个工作树检出");
    git(work, "worktree", "remove", "--force", wt);
    assert.equal(forge.worktreeHolding("module/side"), null);
  });

  test("deleteRemoteBranchAt：旧值对得上才删；对不上不删。deleteLocalBranchAt 同理", () => {
    const forge = openForge(work);
    assert.throws(() => forge.deleteRemoteBranchAt("module/side", mainSha));
    assert.equal(forge.remoteBranchHead("module/side"), sideSha);
    forge.deleteRemoteBranchAt("module/side", sideSha);
    assert.equal(forge.remoteBranchHead("module/side"), null);
    assert.throws(() => forge.deleteLocalBranchAt("module/side", mainSha));
    forge.deleteLocalBranchAt("module/side", sideSha);
    assert.equal(forge.localBranchHead("module/side"), null);
  });

  test("参数不合法时直接抛错", () => {
    const forge = openForge(work);
    assert.throws(() => forge.remoteBranchHead("main"), /Invalid task branch/);
    assert.throws(() => forge.createTag("archive/x", mainSha), /Invalid archive tag name/);
    assert.throws(() => forge.pushTag("archive/b/shop/attempt-1", "abc"), /Invalid commit SHA/);
    forge.pushTag("archive/b/shop/attempt-1", mainSha);
    assert.equal(forge.remoteTag("archive/b/shop/attempt-1"), mainSha);
  });
});

// ───────── 阶段 4（M6A 2.6）：交付分支的规则集与返修序号 ─────────

describe("verifyDeliveryRules", () => {
  const rule = (...checks) => ({ type: "required_status_checks", parameters: { required_status_checks: checks.map(([context, integration_id]) => ({ context, integration_id })) } });
  const kinds = ["pull_request", "non_fast_forward", "deletion"].map((type) => ({ type }));
  const four = [["verify", 1], ["guard", 1], ["e2e", 1], ["Vercel", 1]];
  // 假的 gh 与 git：rules 是 gh api .../rules/branches/<分支> 的返回，tier 是 origin/main 上 docs/tier.md 的内容（null 表示读不出）
  const forgeWith = ({ rules, tier = "tier: standard\n" }) => {
    const calls = [];
    const invoke = (file, args) => {
      calls.push([file, ...args]);
      if (file === "gh") return JSON.stringify(rules);
      if (args[0] === "show" && args[1] === "origin/main:docs/tier.md") {
        if (tier === null) throw new Error("no such path");
        return tier;
      }
      throw new Error("unexpected " + file + " " + args.join(" "));
    };
    return { forge: openForge(work, invoke), calls };
  };

  test("BI-5 integration：三类规则加 verify、guard、e2e、Vercel 在，通过；缺任何一项、检查没有集成号都抛 Required integration rules are missing", () => {
    assert.doesNotThrow(() => forgeWith({ rules: [...kinds, rule(...four)] }).forge.verifyDeliveryRules("integration"));
    for (const missing of ["verify", "guard", "e2e", "Vercel"]) {
      const { forge } = forgeWith({ rules: [...kinds, rule(...four.filter(([name]) => name !== missing))] });
      assert.throws(() => forge.verifyDeliveryRules("integration"), /^Error: Required integration rules are missing$/, missing);
    }
    assert.throws(() => forgeWith({ rules: [...kinds, rule(...four.map(([name]) => [name, null]))] }).forge.verifyDeliveryRules("integration"), /Required integration rules are missing/);
    assert.throws(() => forgeWith({ rules: [...kinds.slice(0, 2), rule(...four)] }).forge.verifyDeliveryRules("integration"), /Required integration rules are missing/);
  });

  test("BI-6 高保障档的 integration 规则集还要登记 independent-review；标准档不要求；读不出档位（缺文件、多行、值不认识）抛 Cannot read docs/tier.md from origin/main", () => {
    const withReview = [...kinds, rule(...four, ["independent-review", 1])];
    assert.doesNotThrow(() => forgeWith({ rules: withReview, tier: "tier: high\n" }).forge.verifyDeliveryRules("integration"));
    assert.throws(() => forgeWith({ rules: [...kinds, rule(...four)], tier: "tier: high\n" }).forge.verifyDeliveryRules("integration"), /Required integration rules are missing/);
    assert.doesNotThrow(() => forgeWith({ rules: [...kinds, rule(...four)], tier: "tier: standard\n" }).forge.verifyDeliveryRules("integration"));
    for (const tier of [null, "tier: standard\ntier: high\n", "tier: custom\n", "当前档位：未选定\n"]) {
      assert.throws(() => forgeWith({ rules: withReview, tier }).forge.verifyDeliveryRules("integration"), /^Error: Cannot read docs\/tier\.md from origin\/main$/, String(tier));
    }
  });

  test("BI-7 main（极简档）：三类规则加 requiredChecks('main') 不抛错，通过，且不读档位；缺 deletion 抛 Required main rules are missing；没有 verify 与 guard 抛 The main rules do not require verify and guard", () => {
    const ok = forgeWith({ rules: [...kinds, rule(["verify", 1], ["guard", 1])], tier: null });
    assert.doesNotThrow(() => ok.forge.verifyDeliveryRules("main"));
    assert.equal(ok.calls.some((call) => call[0] === "git"), false, "main 分支不读档位");
    assert.deepEqual(ok.calls[0].slice(0, 3), ["gh", "api", "repos/{owner}/{repo}/rules/branches/main"]);
    assert.throws(() => forgeWith({ rules: [...kinds.slice(0, 2), rule(["verify", 1], ["guard", 1])] }).forge.verifyDeliveryRules("main"), /^Error: Required main rules are missing$/);
    assert.throws(() => forgeWith({ rules: [...kinds, rule(["verify", 1])] }).forge.verifyDeliveryRules("main"), /The main rules do not require verify and guard/);
    assert.throws(() => forgeWith({ rules: [...kinds, rule(["verify", 1], ["guard", null])] }).forge.verifyDeliveryRules("main"), /The main rules do not require verify and guard/);
  });

  test("BI-8 不给分支或给了别的名字：抛 verifyDeliveryRules needs the delivery branch；旧名 verifyIntegrationRules 已经没有", () => {
    const { forge } = forgeWith({ rules: [] });
    assert.throws(() => forge.verifyDeliveryRules(), /verifyDeliveryRules needs the delivery branch/);
    assert.throws(() => forge.verifyDeliveryRules("dev"), /verifyDeliveryRules needs the delivery branch/);
    assert.equal(forge.verifyIntegrationRules, undefined);
  });
});

describe("remoteFixNumbers", () => {
  test("BI-9 读 origin 上 fix/<板块>-<数字> 的数字：别的板块、非数字后缀、更长的名字不算；时间戳序号原样返回（认领看板自己忽略它）", () => {
    for (const name of ["fix/shop-2", "fix/shop-10", "fix/shop-2612131530", "fix/shop-a", "fix/shop-3-extra", "fix/other-3", "fix/shopx-4"]) {
      git(work, "push", "origin", "main:refs/heads/" + name);
    }
    const forge = openForge(work);
    assert.deepEqual(forge.remoteFixNumbers("shop").sort((a, b) => a - b), [2, 10, 2612131530]);
    assert.deepEqual(forge.remoteFixNumbers("other"), [3]);
    assert.deepEqual(forge.remoteFixNumbers("cart"), []);
    assert.throws(() => forge.remoteFixNumbers("Shop"), /Invalid module ID/);
    assert.throws(() => forge.remoteFixNumbers("a b"), /Invalid module ID/);
  });
});
