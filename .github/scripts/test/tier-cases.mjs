// 档位与授权上限的读取（2.3a 阶段 4 第 19 项）：readTier、readProdMigrationCap（先数声明再校验）、countNewMigrations（合并前目标到合并结果的两点比较）、
// requiredChecksFromRules（极简档必过检查的口径）、checksForClass（各类别在极简档要的检查）。纯函数用假 io；countNewMigrations 与任意提交读档位用真实的假仓库。
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { allowsDirectMain, checksForClass, countNewMigrations, deliveryBranchFor, gitShowRaw, readProdMigrationCap, readTier, requiredChecksFromRules } from "../tier.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

// 假 io：files 是 { "<ref>:<路径>": 内容 }，没有的键就像 git show 失败。
const fakeGit = (files) => ({
  git: (...args) => {
    const key = args[1];
    if (args[0] !== "show" || !Object.hasOwn(files, key)) throw new Error("fatal: path does not exist " + key);
    return files[key];
  },
});
const tierIo = (text) => fakeGit(text === undefined ? {} : { "origin/main:docs/tier.md": text });
const capIo = (text) => fakeGit(text === undefined ? {} : { "origin/main:docs/ops/authorizations.md": text });

describe("readTier：只认 docs/tier.md 里唯一一行 tier: minimal|standard|high", () => {
  for (const tier of ["minimal", "standard", "high"]) {
    test("正例：" + tier, () => {
      assert.equal(readTier("origin/main", tierIo("# 档位\n\n说明文字\n\ntier: " + tier + "\n\n其余说明\n")), tier);
    });
  }
  test("默认读 origin/main；CRLF 也行", () => assert.equal(readTier(undefined, tierIo("tier: standard\r\n")), "standard"));
  test("文件缺失抛错", () => assert.throws(() => readTier("origin/main", tierIo(undefined)), /Cannot read docs\/tier\.md/));
  test("没有这一行抛错", () => assert.throws(() => readTier("origin/main", tierIo("# 档位\n没有\n")), /exactly one tier: line/));
  test("两行抛错（哪怕相同）", () => {
    assert.throws(() => readTier("origin/main", tierIo("tier: minimal\ntier: minimal\n")), /exactly one tier: line/);
    assert.throws(() => readTier("origin/main", tierIo("tier: minimal\ntier: high\n")), /exactly one tier: line/);
  });
  test("值不认识抛错；合法一行加不认识的一行也是两行，抛错", () => {
    assert.throws(() => readTier("origin/main", tierIo("tier: ultra\n")), /unknown tier value/);
    assert.throws(() => readTier("origin/main", tierIo("tier: minimal \n")), /unknown tier value/);
    assert.throws(() => readTier("origin/main", tierIo("tier: high\ntier: ultra\n")), /exactly one tier: line/);
  });
  test("缩进的 tier: 不算（只认行首）", () => assert.throws(() => readTier("origin/main", tierIo("  tier: high\n")), /exactly one tier: line/));
  test("allowsDirectMain 只对极简档为真；deliveryBranchFor 对应 main / integration", () => {
    assert.equal(allowsDirectMain("minimal"), true);
    assert.equal(allowsDirectMain("standard"), false);
    assert.equal(allowsDirectMain("high"), false);
    assert.equal(allowsDirectMain("whatever"), false);
    assert.equal(deliveryBranchFor("minimal"), "main");
    assert.equal(deliveryBranchFor("standard"), "integration");
    assert.equal(deliveryBranchFor("high"), "integration");
  });
});

const doc = (section, extra = "") => "# 授权清单\n\n## 允许什么\n\n- x\n\n" + section + "\n\n## 降级动作\n\n" + extra;
describe("readProdMigrationCap：先数声明，再校验这一条；读不出一律 0", () => {
  test("预授权一节里一行 prodMigrationMaxFiles: 2 返回 2（说明文字里的同名词不算）", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n生产迁移上限（prodMigrationMaxFiles 是给机器读的）：\n\nprodMigrationMaxFiles: 2\n"))), 2);
  });
  test("行尾、冒号后的空白可以", () => assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles:\t 7  \n"))), 7));
  test("0 就是 0", () => assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 0\n"))), 0));
  test("只写在别的节里、零行、文件缺失、两个含预授权的标题都返回 0", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n没有这一行\n", "prodMigrationMaxFiles: 3\n"))), 0);
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n没有这一行\n"))), 0);
    assert.equal(readProdMigrationCap("origin/main", capIo(undefined)), 0);
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 2\n\n## 预授权补充\n\nprodMigrationMaxFiles: 2\n"))), 0);
  });
  test("混写：一条合法加一条非法（abc、-1、2.5、空值），数出两条声明，返回 0", () => {
    for (const bad of ["abc", "-1", "2.5", ""]) {
      assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 2\nprodMigrationMaxFiles: " + bad + "\n"))), 0, bad);
      assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: " + bad + "\nprodMigrationMaxFiles: 2\n"))), 0, bad);
    }
  });
  test("单独一条非法值也是 0", () => {
    for (const bad of ["abc", "-1", "2.5", "", "0x2", "1e3", "２"]) assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: " + bad + "\n"))), 0, bad);
  });
  test("节内两条都合法（2 与 3）返回 0", () => assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 2\nprodMigrationMaxFiles: 3\n"))), 0));
  test("节内一条合法、节外另有一条同名行：返回节内那条", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 2\n", "prodMigrationMaxFiles: 9\n"))), 2);
  });
  test("围栏代码块里的示例行不算声明", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n```\nprodMigrationMaxFiles: 9\n```\n\nprodMigrationMaxFiles: 2\n"))), 2);
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n```\nprodMigrationMaxFiles: 9\n```\n"))), 0);
    // 围栏里的标题也不算标题：下面这份没有真正的预授权标题。
    assert.equal(readProdMigrationCap("origin/main", capIo("# x\n\n```\n## 预授权\n```\n\nprodMigrationMaxFiles: 2\n")), 0);
  });
  test("行首缩进的行不是声明（只数行首以 prodMigrationMaxFiles: 开头的行）", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n  prodMigrationMaxFiles: 9\nprodMigrationMaxFiles: 2\n"))), 2);
  });
  test("该节到下一个同级或更高级标题为止；下级标题属于本节", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\n### 生产迁移\n\nprodMigrationMaxFiles: 4\n"))), 4);
    assert.equal(readProdMigrationCap("origin/main", capIo("# 授权清单\n\n## 预授权\n\n无\n\n# 另一章\n\nprodMigrationMaxFiles: 4\n")), 0);
  });
  test("9007199254740993 返回 0，9007199254740991 返回该数", () => {
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 9007199254740993\n"))), 0);
    assert.equal(readProdMigrationCap("origin/main", capIo(doc("## 预授权\n\nprodMigrationMaxFiles: 9007199254740991\n"))), 9007199254740991);
  });
});

describe("requiredChecksFromRules：极简档必过检查的唯一口径", () => {
  const rule = (checks) => ({ type: "required_status_checks", parameters: { required_status_checks: checks } });
  const check = (context, integration_id = 15368) => ({ context, integration_id });
  test("integration → 固定四项", () => assert.deepEqual(requiredChecksFromRules("integration", []), ["verify", "guard", "e2e", "Vercel"]));
  test("main：乱序给出 e2e、guard、verify、lint → 取交集并按固定顺序，lint 不在内", () => {
    assert.deepEqual(requiredChecksFromRules("main", [rule([check("e2e"), check("guard"), check("verify"), check("lint")])]), ["verify", "guard", "e2e"]);
  });
  test("main：几条规则合并；别的规则类型不看", () => {
    assert.deepEqual(requiredChecksFromRules("main", [{ type: "pull_request", parameters: {} }, rule([check("verify")]), rule([check("guard"), check("Vercel")])]), ["verify", "guard", "Vercel"]);
  });
  test("只有 verify → 抛错；guard 的 integration_id 为 null → 抛错；规则集不是数组 → 抛错", () => {
    assert.throws(() => requiredChecksFromRules("main", [rule([check("verify")])]), /The main rules do not require verify and guard/);
    assert.throws(() => requiredChecksFromRules("main", [rule([check("verify"), check("guard", null)])]), /The main rules do not require verify and guard/);
    assert.throws(() => requiredChecksFromRules("main", [rule([check("verify"), check("guard", 0)])]), /do not require verify and guard/);
    assert.throws(() => requiredChecksFromRules("main", undefined), /do not require verify and guard/);
  });
  test("其他 base 抛错", () => {
    assert.throws(() => requiredChecksFromRules("production", []), /Cannot read the required checks of production/);
    assert.throws(() => requiredChecksFromRules(undefined, []), /Cannot read the required checks/);
  });
});

describe("checksForClass：各类别在极简档要的检查", () => {
  const names = ["verify", "guard", "e2e"];
  test("module、report：整个名单", () => {
    assert.deepEqual(checksForClass("module", names), names);
    assert.deepEqual(checksForClass("report", names), names);
  });
  test("d1-intake 只要 guard；main-maintenance 只要 verify；批准记录与配置不要检查", () => {
    assert.deepEqual(checksForClass("d1-intake", names), ["guard"]);
    assert.deepEqual(checksForClass("main-maintenance", names), ["verify"]);
    assert.deepEqual(checksForClass("approval-record", names), []);
    assert.deepEqual(checksForClass("maintainer-config", names), []);
  });
  test("名单可以是函数（读规则集可能失败）：固定检查的类别（d1-intake、main-maintenance、批准记录、配置）不调它，要名单的类别才调", () => {
    let calls = 0;
    const lazy = () => {
      calls += 1;
      throw new Error("rules unreadable");
    };
    assert.deepEqual(checksForClass("d1-intake", lazy), ["guard"]);
    assert.deepEqual(checksForClass("main-maintenance", lazy), ["verify"]);
    assert.deepEqual(checksForClass("approval-record", lazy), []);
    assert.deepEqual(checksForClass("maintainer-config", lazy), []);
    assert.equal(calls, 0);
    for (const id of ["module", "report", "skin", "foundation-repair"]) assert.throws(() => checksForClass(id, lazy), /rules unreadable/, id);
    assert.deepEqual(checksForClass("module", () => names), names);
    assert.deepEqual(checksForClass("skin", () => names), ["verify", "e2e"]);
  });
  test("守卫必红的维护者类别：名单去掉 guard", () => {
    for (const id of ["skin", "type-sync", "locked-test-erratum", "foundation-migration", "foundation-repair", "destructive-migration"]) {
      assert.deepEqual(checksForClass(id, names), ["verify", "e2e"], id);
    }
  });
});

// 修复 1（审查发现 5）：档位文件读的是原始 blob（io.show），不先 trim：行首、行尾的空白是格式的一部分。
describe("readTier 的格式边界：按原始 blob 判，首尾空白不会被 trim 掩盖", () => {
  const rawIo = (text) => ({ git: () => { throw new Error("readTier 有 io.show 时不该走 io.git"); }, show: (spec) => (spec === "origin/main:docs/tier.md" ? text : (() => { throw new Error("no " + spec); })()) });
  for (const [name, text] of [["行首一个空格", " tier: minimal\n"], ["行尾一个空格", "tier: minimal \n"], ["行尾制表符", "tier: minimal\t\n"], ["文件开头一个空格", " tier: minimal"], ["文件末尾一个空格", "tier: minimal "]]) {
    test("拒绝：" + name, () => assert.throws(() => readTier("origin/main", rawIo(text)), /unknown tier value|exactly one tier: line/));
  }
  for (const [name, text] of [["末尾没有换行", "tier: minimal"], ["CRLF", "tier: minimal\r\n"], ["首尾空行", "\n\ntier: minimal\n\n"], ["夹在说明里", "# 档位\n\ntier: minimal\n\n说明\n"]]) {
    test("接受：" + name, () => assert.equal(readTier("origin/main", rawIo(text)), "minimal"));
  }
  test("对照：只有 io.git（输出已被 trim）的假 io 看不出文件首尾的空白——这正是真实读取必须走原始 blob 的原因", () => {
    assert.equal(readTier("origin/main", tierIo(" tier: minimal\n".trim())), "minimal");
  });
  test("真实 Git 读取：gitShowRaw 返回原始内容；用它读到带空白的档位文件拒绝，用 trim 过的输出读同一份会接受", () => {
    const repo = createRepo("tier-raw-real");
    try {
      repo.commit({ "docs/tier.md": " tier: minimal \n" }, "damaged tier", "main");
      const real = { git: (...args) => repo.git(...args).trim(), show: (spec) => gitShowRaw(spec, repo.dir) };
      assert.throws(() => readTier("main", real), /unknown tier value|exactly one tier: line/);
      assert.equal(readTier("main", { git: real.git }), "minimal", "trim 过的读取把它当成合格的（旧写法）");
    } finally {
      repo.dispose();
    }
  });
});

describe("countNewMigrations 与按提交号读档位（真实的假仓库）", () => {
  const repos = [];
  after(() => repos.forEach((repo) => repo.dispose()));
  const mig = (name) => "db/migrations/" + name;
  function world(name) {
    const repo = createRepo(name);
    repos.push(repo);
    const t = repo.commit({ "docs/tier.md": "tier: standard\n", [mig("20260101000000_foundation_schema.sql")]: "create table t (id int);\n" }, "base");
    return { repo, t };
  }
  test("两份新增迁移返回 2，修改已有迁移不计", () => {
    const { repo, t } = world("tier-count-a");
    const head = repo.squashOnto(t, {
      [mig("20260102000000_shop_a.sql")]: "create table a (id int);\n", [mig("20260103000000_shop_b.sql")]: "create table b (id int);\n",
      [mig("20260101000000_foundation_schema.sql")]: "create table t (id int, x int);\n",
    }, "head");
    const io = { git: (...args) => repo.git(...args).trim() };
    assert.equal(countNewMigrations(t, head, io), 2);
    assert.equal(countNewMigrations(t, t, io), 0);
  });
  test("用合并后的提交作 resultRef、合并前的目标作 targetSha 仍返回 2；旧的三点写法在同一夹具上返回 0", () => {
    const { repo, t } = world("tier-count-b");
    repo.branch("main", t);
    const files = { [mig("20260102000000_shop_a.sql")]: "create table a (id int);\n", [mig("20260103000000_shop_b.sql")]: "create table b (id int);\n" };
    const head = repo.squashOnto(t, files, "head");
    repo.branch("feature", head);
    // 合并：main 前进到合并提交（两父，树含这两份迁移），head 成了 main 的祖先。
    const merged = repo.mergeCommit("main", "feature", "merge", files);
    const io = { git: (...args) => repo.git(...args).trim() };
    assert.equal(countNewMigrations(t, merged, io), 2);
    // 旧写法 origin/main...<head>：合并之后 head 是 main 的祖先，三点差异（merge-base 到 head）恒为空。
    assert.equal(io.git("diff", "--name-only", "--diff-filter=A", "main..." + head, "--", "db/migrations/").split("\n").filter(Boolean).length, 0);
  });
  test("名字里带空格或中文的迁移文件也按个数算", () => {
    const { repo, t } = world("tier-count-c");
    const head = repo.squashOnto(t, { [mig("20260102000000_shop_a b.sql")]: "x\n", [mig("20260103000000_商店_c.sql")]: "y\n" }, "head");
    assert.equal(countNewMigrations(t, head, { git: (...args) => repo.git(...args).trim() }), 2);
  });
  test("readTier 读任意提交上的 docs/tier.md（不只是 origin/main）", () => {
    const { repo, t } = world("tier-at-commit");
    const later = repo.squashOnto(t, { "docs/tier.md": "tier: minimal\n" }, "switch");
    const io = { git: (...args) => repo.git(...args).trim() };
    assert.equal(readTier(t, io), "standard");
    assert.equal(readTier(later, io), "minimal");
    assert.throws(() => readTier("0".repeat(40), io), /Cannot read docs\/tier\.md/);
  });
});
