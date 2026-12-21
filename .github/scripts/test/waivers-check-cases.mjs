// waivers-check.mjs（M6A 2.33b）：F1 开跑前的未关闭豁免。
// WV-1 到 WV-4 豁免表判定与命令行/函数在三种夹具上的行为；WV-5 waiversGateApplies（E3 例外绑定试点范围）；WV-6、WV-7 命令行的 --batch/--only；
// WV-9 到 WV-11 读取固定在本次抓取的 origin/main 提交上（同名 tag、分支、远端不可读、本地残留引用）。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { assertNoOpenWaivers, cachedAssert, main, openWaivers, readWaivers, waiversGateApplies } from "../../../.ai/bin/waivers-check.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { HEADER, makeWaiversWorld, waiverRow, waiverText } from "./helpers/m6a-waivers-fixture.mjs";

const SHA = "a".repeat(40);
const gitIn = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const SCRIPT = new URL("../../../.ai/bin/waivers-check.mjs", import.meta.url);

// 与夜检的 Python 测试（test_night.py）里的豁免样例同步：同样四行，同样的判定。
const SAMPLE = waiverText([
  waiverRow("W-001", "F1 开跑前", "生效"),
  waiverRow("W-002", "F1 开跑前", "已关闭"),
  waiverRow("W-003", "首批结束前", "生效"),
  waiverRow("W-004", "F1 开跑前，且补验通过后", "待批准"),
]);

const dirs = [];
function world(variant, waivers) {
  const dir = makeFixtureDir("m6a-waivers-" + variant + "-" + dirs.length);
  dirs.push(dir);
  return makeWaiversWorld(dir, variant, waivers);
}
after(() => { for (const dir of dirs) removeFixtureDir(dir); });

function run(argv, root) {
  const out = [];
  const err = [];
  const code = main(argv, { root, out: (text) => out.push(text), err: (text) => err.push(text) });
  return { code, out: out.join(""), err: err.join("") };
}

describe("openWaivers", () => {
  test("WV-1 只取到期条件含 F1 开跑前、状态生效或待批准的行", () => {
    assert.deepEqual(openWaivers(SAMPLE, "f1"), ["W-001", "W-004"]);
  });

  test("WV-1b 待批准也拦；已关闭、已到期的不拦", () => {
    assert.deepEqual(openWaivers(waiverText([waiverRow("W-001", "F1 开跑前", "待批准")]), "f1"), ["W-001"]);
    assert.deepEqual(openWaivers(waiverText([waiverRow("W-001", "F1 开跑前", "已关闭"), waiverRow("W-002", "F1 开跑前", "已到期")]), "f1"), []);
  });

  test("WV-1c 空表与 CRLF 文本", () => {
    assert.deepEqual(openWaivers(waiverText([]), "f1"), []);
    assert.deepEqual(openWaivers(SAMPLE.replace(/\n/g, "\r\n"), "f1"), ["W-001", "W-004"]);
  });

  test("WV-2 表头少一列、或根本没有表：抛 header is not recognised", () => {
    const short = SAMPLE.replace(HEADER, HEADER.replace(" 状态 |", ""));
    assert.throws(() => openWaivers(short, "f1"), /The waiver table header is not recognised/);
    assert.throws(() => openWaivers("# nothing\n", "f1"), /The waiver table header is not recognised/);
  });

  test("WV-2b 一行的列数不对：抛错，不当作没有豁免", () => {
    const broken = waiverText([waiverRow("W-001", "F1 开跑前", "生效").replace(" 你，2027-01-05 |", "")]);
    assert.throws(() => openWaivers(broken, "f1"), /does not have 9 cells/);
  });

  test("WV-2c 关闭记录表和示例代码块不算豁免", () => {
    const text = SAMPLE + "\n```text\nW-009 ｜ x ｜ F1 开跑前 ｜ 生效\n```\n";
    assert.deepEqual(openWaivers(text, "f1"), ["W-001", "W-004"]);
  });

  test("WV-2d 不认识的门", () => {
    assert.throws(() => openWaivers(SAMPLE, "f2"), /Unknown gate/);
  });
});

describe("夹具仓库上的三种情形", () => {
  test("WV-3 origin/main 有未关闭豁免：命令行退出 1、函数 ok:false", () => {
    const w = world("open");
    const result = run(["--gate", "f1"], w.repo);
    assert.equal(result.code, 1);
    assert.match(result.err, /未关闭的 F1 开跑前豁免：W-001/);
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: false, ids: ["W-001"] });
  });

  test("WV-3b 待批准同样退出 1；已关闭退出 0", () => {
    assert.equal(run(["--gate", "f1"], world("pending").repo).code, 1);
    const closed = run(["--gate", "f1"], world("closed").repo);
    assert.equal(closed.code, 0);
    assert.deepEqual(assertNoOpenWaivers({ root: world("closed").repo }), { ok: true });
  });

  test("WV-3c main 上确实没有文件：退出 0，打印没有豁免文件；函数 ok:true", () => {
    const w = world("no-file");
    const result = run(["--gate", "f1"], w.repo);
    assert.equal(result.code, 0);
    assert.match(result.out, /没有豁免文件/);
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: true });
    assert.equal(readWaivers("origin/main", { git: (...args) => execFileSync("git", ["-C", w.repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }), null);
  });

  test("WV-4 origin/main 读不到（远端没有 main）：退出 2、函数抛错", () => {
    const w = world("no-main");
    const result = run(["--gate", "f1"], w.repo);
    assert.equal(result.code, 2);
    assert.throws(() => assertNoOpenWaivers({ root: w.repo }));
  });

  test("WV-4b 文件在、但表头不对：退出 2（不是 0）", () => {
    const w = world("open", "# x\n\n| a | b |\n|---|---|\n");
    assert.equal(run(["--gate", "f1"], w.repo).code, 2);
    assert.throws(() => assertNoOpenWaivers({ root: w.repo }), /header is not recognised/);
  });

  test("WV-4c 取文件失败但目录列表里有它：抛错，不当作没有文件", () => {
    const calls = [];
    const io = {
      git: (...args) => {
        calls.push(args[0]);
        if (args[0] === "cat-file") throw new Error("cat-file failed");
        if (args[0] === "ls-tree") return "docs/waivers.md\n";
        if (args[0] === "show-ref") return SHA + " refs/remotes/origin/main\n";
        return "";
      },
    };
    assert.throws(() => readWaivers("origin/main", io), /could not be read/);
    const failing = { git: (...args) => { if (args[0] === "ls-tree") throw new Error("no tree"); if (args[0] === "cat-file") throw new Error("missing"); if (args[0] === "show-ref") return SHA + " refs/remotes/origin/main\n"; return ""; } };
    assert.throws(() => readWaivers("origin/main", failing), /no tree/);
  });

  test("WV-4d --file：读本地文件；读不了退出 2；--ref 与 --file 同给退出 2", () => {
    const w = world("no-file");
    const file = join(w.dir, "waivers.md");
    writeFileSync(file, SAMPLE);
    assert.equal(run(["--gate", "f1", "--file", file], w.repo).code, 1);
    assert.equal(run(["--gate", "f1", "--file", join(w.dir, "missing.md")], w.repo).code, 2);
    assert.equal(run(["--gate", "f1", "--file", file, "--ref", "origin/main"], w.repo).code, 2);
    assert.equal(run(["--gate", "f2"], w.repo).code, 2);
    assert.equal(run([], w.repo).code, 2);
  });
});

describe("E3 例外绑定试点范围", () => {
  const scope = (only, planned = 3) => ({ only, planned });

  test("WV-5 waiversGateApplies：以 e3 开头、且限定到不是完整计划的非空板块集合，才不拦", () => {
    for (const name of ["e3pilot", "e3drill", "e3"]) assert.equal(waiversGateApplies(name, scope(["shop"])), false, name);
    assert.equal(waiversGateApplies("e3pilot", scope(["shop", "cart"])), false);
    assert.equal(waiversGateApplies("e3pilot", scope(["shop", "shop"])), false, "重复的 id 按一个算");
    for (const name of ["f1-0001", "xe3", "E3pilot", "f1-e3", "", undefined, null, 3]) assert.equal(waiversGateApplies(name, scope(["shop"])), true, String(name));
  });

  test("WV-5b 只靠名字不行：e3 批次没有范围、范围为空、范围是完整计划、范围坏了，都按正式批次拦", () => {
    assert.equal(waiversGateApplies("e3pilot"), true, "没有 scope");
    assert.equal(waiversGateApplies("e3pilot", {}), true);
    assert.equal(waiversGateApplies("e3pilot", scope(null)), true, "only 为 null：完整计划");
    assert.equal(waiversGateApplies("e3pilot", scope([])), true, "only 为空");
    assert.equal(waiversGateApplies("e3pilot", scope(["shop", "cart", "admin"])), true, "only 就是完整计划");
    assert.equal(waiversGateApplies("e3pilot", scope(["shop", "cart", "shop", "admin"])), true, "去重后仍是完整计划");
    assert.equal(waiversGateApplies("e3pilot", scope(["shop"], 1)), true, "计划只有一个板块，限定等于完整");
    assert.equal(waiversGateApplies("e3pilot", { only: ["shop"] }), true, "没有计划总数");
    assert.equal(waiversGateApplies("e3pilot", scope(["shop"], 0)), true);
    assert.equal(waiversGateApplies("e3pilot", scope([""])), true);
    assert.equal(waiversGateApplies("e3pilot", scope([3])), true);
    assert.equal(waiversGateApplies("e3pilot", scope("shop")), true);
  });

  test("WV-5c 启动身份：台账范围与进程启动时不一致（批次、集合不同或没给）就拦；一致才放", () => {
    const only = ["shop", "cart"];
    assert.equal(waiversGateApplies("e3pilot", scope(only), { batch: "e3pilot", only: ["cart", "shop"] }), false);
    assert.equal(waiversGateApplies("e3pilot", scope(only), { batch: "e3other", only }), true);
    assert.equal(waiversGateApplies("e3pilot", scope(only), { batch: "e3pilot", only: ["shop"] }), true);
    assert.equal(waiversGateApplies("e3pilot", scope(only), { batch: "e3pilot", only: ["shop", "admin"] }), true);
    assert.equal(waiversGateApplies("e3pilot", scope(only), { batch: "e3pilot", only: null }), true, "启动时没设 CEZAR_BATCH_ONLY");
    assert.equal(waiversGateApplies("e3pilot", scope(only), null), true);
  });

  test("WV-6 命令行：e3pilot 带试点范围退出 0 且提示；缺 --only、--only 是完整计划、f1-0001 都退出 1", () => {
    const w = world("open");
    const pilot = run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop"], w.repo);
    assert.equal(pilot.code, 0);
    assert.match(pilot.out, /E3 批次不受豁免停派限制/);
    assert.equal(run(["--gate", "f1", "--batch", "e3drill", "--only", "shop, cart"], w.repo).code, 0);
    const bare = run(["--gate", "f1", "--batch", "e3pilot"], w.repo);
    assert.equal(bare.code, 1, "只有名字没有范围：不享受例外");
    assert.match(bare.err, /W-001/);
    assert.match(bare.err, /没有限定到试点板块/);
    assert.equal(run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop,cart,admin"], w.repo).code, 1, "完整计划");
    assert.equal(run(["--gate", "f1", "--batch", "e3pilot", "--only", ""], w.repo).code, 1, "空范围");
    const formal = run(["--gate", "f1", "--batch", "f1-0001", "--only", "shop"], w.repo);
    assert.equal(formal.code, 1);
    assert.match(formal.err, /W-001/);
    assert.equal(run(["--gate", "f1"], w.repo).code, 1);
    assert.equal(run(["--gate", "f1", "--batch", "xe3", "--only", "shop"], w.repo).code, 1);
  });

  test("WV-6a 命令行：--only 里有计划里没有的板块退出 2；没有 --batch 的 --only、--ref 不是 origin/main 都是用法错误", () => {
    const w = world("open");
    const unknown = run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop,ghost"], w.repo);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /ghost/);
    assert.equal(run(["--gate", "f1", "--batch", "e3pilot", "--only", "foundation"], w.repo).code, 2, "foundation 不算试点板块");
    assert.equal(run(["--gate", "f1", "--only", "shop"], w.repo).code, 2);
    assert.equal(run(["--gate", "f1", "--ref", "main"], w.repo).code, 2);
    assert.equal(run(["--gate", "f1", "--ref", "origin/main"], w.repo).code, 1);
  });

  test("WV-6b 真正起进程：入口判断包住，退出码与输出同上", () => {
    const w = world("open");
    const call = (...args) => spawnSync("node", [SCRIPT.pathname.replace(/^\/([A-Za-z]:)/, "$1"), "--gate", "f1", ...args], { cwd: w.repo, encoding: "utf8" });
    const pilot = call("--batch", "e3pilot", "--only", "shop");
    assert.equal(pilot.status, 0);
    assert.match(pilot.stdout, /E3 批次不受豁免停派限制/);
    assert.equal(call("--batch", "e3pilot").status, 1);
    const formal = call("--batch", "f1-0001");
    assert.equal(formal.status, 1);
    assert.match(formal.stderr, /W-001/);
  });

  test("WV-7 e3pilot 带试点范围、但 origin/main 读不到：退出 2（例外要核对计划，读不到不放行）", () => {
    const w = world("no-main");
    const result = run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop"], w.repo);
    assert.equal(result.code, 2);
    assert.doesNotMatch(result.out, /不受豁免停派限制/);
    assert.equal(run(["--gate", "f1", "--batch", "f1-0001"], w.repo).code, 2);
  });

  test("WV-7b e3pilot 的 origin/main 上没有 docs/modules.json：退出 2，不当作放行", () => {
    const w = world("open");
    gitIn(w.repo, "fetch", "origin", "main");
    const seed = join(w.dir, "seed2");
    gitIn(w.dir, "clone", "-q", w.origin, seed);
    gitIn(seed, "rm", "-q", "docs/modules.json");
    gitIn(seed, "commit", "-q", "-m", "no plan");
    gitIn(seed, "push", "-q", "origin", "HEAD:main");
    const result = run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop"], w.repo);
    assert.equal(result.code, 2);
    assert.doesNotMatch(result.out, /不受豁免停派限制/);
  });
});

describe("读取固定在本次抓取的 origin/main 提交上（WV-9 到 WV-11）", () => {
  const CLOSED = waiverText([waiverRow("W-001", "F1 开跑前", "已关闭")]);

  // 本地造一个"已关闭"的提交，让同名引用指向它；origin/main 上真正的文件是 open（W-001 生效）
  function forgedCommit(w) {
    mkdirSync(join(w.repo, "docs"), { recursive: true });
    writeFileSync(join(w.repo, "docs", "waivers.md"), CLOSED);
    gitIn(w.repo, "add", "docs/waivers.md");
    gitIn(w.repo, "commit", "-q", "-m", "forged");
    return gitIn(w.repo, "rev-parse", "HEAD");
  }

  test("WV-9 本地有名叫 origin/main 的 tag：门禁读的还是远端 main（W-001 仍拦），不被同名 tag 带走", () => {
    const w = world("open");
    const forged = forgedCommit(w);
    gitIn(w.repo, "tag", "origin/main", forged);
    assert.equal(gitIn(w.repo, "rev-parse", "origin/main^{commit}"), forged, "前提：短名确实被 tag 抢先解析");
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: false, ids: ["W-001"] });
    assert.equal(run(["--gate", "f1"], w.repo).code, 1);
    assert.equal(run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop"], w.repo).code, 0, "例外照旧，不受 tag 影响");
  });

  test("WV-9b 本地有名叫 origin/main 的分支（refs/heads/origin/main）：同样不被带走", () => {
    const w = world("open");
    const forged = forgedCommit(w);
    gitIn(w.repo, "branch", "origin/main", forged);
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: false, ids: ["W-001"] });
    assert.equal(run(["--gate", "f1"], w.repo).code, 1);
  });

  test("WV-9c 提交号来自本次抓取，后面的每次读取都用这个提交号（io 记录：没有任何短名）", () => {
    const calls = [];
    const io = {
      git: (...args) => {
        calls.push(args);
        if (args[0] === "show-ref") return SHA + " refs/remotes/origin/main\n";
        if (args[0] === "show") return waiverText([waiverRow("W-001", "F1 开跑前", "生效")]);
        return "";
      },
    };
    assert.deepEqual(assertNoOpenWaivers({ io }), { ok: false, ids: ["W-001"] });
    assert.deepEqual(calls[0], ["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    assert.deepEqual(calls[1], ["show-ref", "--verify", "refs/remotes/origin/main"]);
    const later = calls.slice(2);
    assert.ok(later.some((args) => args[0] === "show" && args[1] === SHA + ":docs/waivers.md"));
    for (const args of later) assert.ok(!args.some((arg) => /^origin\/main/.test(arg)), "短名出现：" + args.join(" "));
  });

  test("WV-9d show-ref 给出的不是 refs/remotes/origin/main 的提交号：抛错（不读）", () => {
    for (const reply of ["", "garbage\n", SHA + " refs/tags/origin/main\n", "xyz refs/remotes/origin/main\n", SHA + " refs/remotes/origin/main extra\n"]) {
      const io = { git: (...args) => (args[0] === "show-ref" ? reply : "") };
      assert.throws(() => assertNoOpenWaivers({ io }), /Could not pin origin\/main/, JSON.stringify(reply));
    }
  });

  test("WV-9e readWaivers 只认 origin/main（别的名字直接拒绝，不解析）", () => {
    const io = { git: () => { throw new Error("must not be called"); } };
    assert.throws(() => readWaivers("main", io), /Only origin\/main can be read/);
    assert.throws(() => readWaivers("v1", io), /Only origin\/main can be read/);
  });

  test("WV-10 远端读不了（本地留着上次抓下来的 origin/main）：抛错、命令行退出 2，不用残留引用放行", () => {
    const w = world("open");
    gitIn(w.repo, "fetch", "origin", "main");
    // 把远端改成"没有未关闭豁免"，再把远端地址弄坏：本地残留的 refs/remotes/origin/main 仍是旧的 open 版本，反过来也要拒绝使用
    gitIn(w.repo, "remote", "set-url", "origin", join(w.dir, "gone.git"));
    assert.throws(() => assertNoOpenWaivers({ root: w.repo }));
    assert.equal(run(["--gate", "f1"], w.repo).code, 2);
    assert.equal(run(["--gate", "f1", "--batch", "e3pilot", "--only", "shop"], w.repo).code, 2);
  });

  test("WV-10b 本地残留的是'已关闭'版本、远端已改成 open：读到的是远端新版（拦），不是残留的旧版", () => {
    const w = world("closed");
    gitIn(w.repo, "fetch", "origin", "main");
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: true });
    const seed = join(w.dir, "seed3");
    gitIn(w.dir, "clone", "-q", w.origin, seed);
    writeFileSync(join(seed, "docs", "waivers.md"), waiverText([waiverRow("W-009", "F1 开跑前", "生效")]));
    gitIn(seed, "commit", "-q", "-am", "reopen");
    gitIn(seed, "push", "-q", "origin", "HEAD:main");
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: false, ids: ["W-009"] });
  });

  test("WV-11 远端 main 被强制推到不相关的历史：照样取到新头（不因非快进抓取失败而退回旧引用）", () => {
    const w = world("open");
    gitIn(w.repo, "fetch", "origin", "main");
    const seed = join(w.dir, "seed4");
    mkdirSync(join(seed, "docs"), { recursive: true });
    gitIn(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "docs", "waivers.md"), CLOSED);
    gitIn(seed, "add", "-A");
    gitIn(seed, "commit", "-q", "-m", "rewritten");
    gitIn(seed, "push", "-q", "--force", w.origin, "HEAD:main");
    assert.deepEqual(assertNoOpenWaivers({ root: w.repo }), { ok: true });
  });
});

describe("提交服务的缓存", () => {
  test("WV-8 十分钟内只读一次；过了十分钟再读；读失败不缓存（下一轮重试）", async () => {
    let clock = 0;
    let reads = 0;
    let broken = false;
    const check = cachedAssert(async () => {
      reads++;
      if (broken) throw new Error("down");
      return { ok: false, ids: ["W-001"] };
    }, { ttlMs: 600000, now: () => clock });
    assert.deepEqual(await check(), { ok: false, ids: ["W-001"] });
    clock = 599999;
    await check();
    assert.equal(reads, 1);
    clock = 600000;
    broken = true;
    await assert.rejects(check(), /down/);
    assert.equal(reads, 2);
    await assert.rejects(check(), /down/);
    assert.equal(reads, 3, "失败没有被缓存");
    broken = false;
    await check();
    await check();
    assert.equal(reads, 4);
  });
});

test("夹具目录建在 local/test-fixtures 下", () => {
  mkdirSync(makeFixtureDir("m6a-waivers-probe"), { recursive: true });
  removeFixtureDir(makeFixtureDir("m6a-waivers-probe"));
});
