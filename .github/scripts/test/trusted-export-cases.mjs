// trusted-export.mjs（M6B 批量审查修复③）：可信副本只取固定提交上的内容，导出先写独一无二的临时目录、完成后整体改名，.complete 带提交号与清单，复用前逐项核对内容。
// 全部用真实的 git 仓库（假仓库夹具），不联网。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTrustedCopy, gitBlobId, main, parseListing, verifyCopy } from "../../../.ai/bin/trusted-export.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const SCRIPT = fileURLToPath(new URL("../../../.ai/bin/trusted-export.mjs", import.meta.url));
const dirs = [];
after(() => dirs.forEach(removeFixtureDir));

const FILES = {
  ".ai/bin/review-run.mjs": "// run v1\nexport const a = 1;\n",
  ".ai/bin/automerge.sh": { content: "#!/usr/bin/env bash\necho hi\n", mode: "100755" },
  ".github/scripts/review-record.mjs": "// record v1\n",
  ".github/scripts/tier.mjs": "// tier\n",
  ".github/scripts/test/skipped-cases.mjs": "// tests are not exported\n",
  ".github/scripts/node_modules/x/index.js": "// not exported\n",
  "docs/other.md": "not in the copy dirs\n",
};

// inGit 为 true 时副本放在仓库自己的 <公共目录>/review-trusted 下（命令行 --verify 只看那里）；否则放在夹具根下独立的目录。
function world(name, { inGit = false } = {}) {
  const repo = createRepo(name);
  const base = inGit ? join(repo.dir, ".git") : makeFixtureDir(name + "-base");
  dirs.push(repo.dir);
  if (!inGit) dirs.push(base);
  const sha = repo.commit(FILES, "v1", "main");
  const git = (args) => execFileSync("git", ["-C", repo.dir, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"] });
  const calls = [];
  const spy = (args) => {
    calls.push(args);
    return git(args);
  };
  return { repo, base: join(base, "review-trusted"), sha, git, spy, calls, ensure: (over = {}) => ensureTrustedCopy({ git: spy, base: join(base, "review-trusted"), mainSha: sha, ...over }) };
}
const expectedOf = (w) => parseListing(w.git(["ls-tree", "-r", "-z", w.sha, "--", ".ai/bin", ".github/scripts"]));
const leftovers = (w) => (existsSync(w.base) ? readdirSync(w.base).filter((name) => name.startsWith(".")) : []);

describe("导出内容", () => {
  test("只含 .ai/bin 与 .github/scripts 下的普通文件，不含 test/、node_modules 与别的目录；内容逐字等于固定提交上的内容；.complete 记提交号与清单", () => {
    const w = world("te-content");
    const dir = w.ensure();
    assert.equal(dir, join(w.base, w.sha));
    const files = readdirSync(dir, { recursive: true }).map((name) => name.replaceAll("\\", "/")).filter((name) => statSync(join(dir, name)).isFile()).sort();
    assert.deepEqual(files, [".ai/bin/automerge.sh", ".ai/bin/review-run.mjs", ".complete", ".github/scripts/review-record.mjs", ".github/scripts/tier.mjs"]);
    assert.equal(readFileSync(join(dir, ".ai", "bin", "review-run.mjs"), "utf8"), "// run v1\nexport const a = 1;\n");
    const mark = JSON.parse(readFileSync(join(dir, ".complete"), "utf8"));
    assert.equal(mark.mainSha, w.sha);
    assert.deepEqual(mark.files.map((item) => item.path), [".ai/bin/automerge.sh", ".ai/bin/review-run.mjs", ".github/scripts/review-record.mjs", ".github/scripts/tier.mjs"]);
    assert.ok(mark.files.every((item) => /^[0-9a-f]{40}$/.test(item.blob)));
    assert.deepEqual(leftovers(w), [], "临时目录不留下");
  });
  test("只用固定的提交号取内容：git 调用里没有 origin/main、HEAD 这类会前进的名字", () => {
    const w = world("te-pinned");
    w.ensure();
    for (const args of w.calls) {
      assert.ok(args[0] === "ls-tree" || args[0] === "show", args.join(" "));
      assert.ok(args.some((arg) => arg === w.sha || arg.startsWith(w.sha + ":")), args.join(" "));
      assert.ok(!args.some((arg) => /origin|HEAD|main/.test(arg)), args.join(" "));
    }
  });
  test("提交号不合规（不是 40 位小写十六进制、是分支名）→ 抛错，什么也不写", () => {
    const w = world("te-badsha");
    for (const bad of ["origin/main", "main", w.sha.toUpperCase(), w.sha.slice(0, 39), ""]) assert.throws(() => w.ensure({ mainSha: bad }), /提交号不合规/);
    assert.ok(!existsSync(w.base));
  });
  test("提交上没有这两个目录 → 抛错，不留空目录", () => {
    const w = world("te-empty");
    const other = w.repo.commit({ "README.md": "x\n" }, "no scripts", "other");
    assert.throws(() => ensureTrustedCopy({ git: w.git, base: w.base, mainSha: other }), /没有/);
    assert.deepEqual(leftovers(w), []);
  });
});

describe("复用前逐项核对（.complete 只存在不算数）", () => {
  test("完好的导出：第二次不再运行 git show，返回同一目录", () => {
    const w = world("te-reuse");
    const first = w.ensure();
    const shows = w.calls.filter((args) => args[0] === "show").length;
    assert.ok(shows > 0);
    assert.equal(w.ensure(), first);
    assert.equal(w.calls.filter((args) => args[0] === "show").length, shows);
  });
  test("某个文件被改过（字节数不变）→ 重新导出，内容恢复；.complete 还在也不放过", () => {
    const w = world("te-tamper");
    const dir = w.ensure();
    const file = join(dir, ".github", "scripts", "review-record.mjs");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("v1", "v2"));
    assert.ok(existsSync(join(dir, ".complete")));
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    assert.equal(w.ensure(), dir);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.deepEqual(leftovers(w), []);
  });
  test("清单之外多了一个文件、或少了一个文件 → 重新导出，恰好等于固定提交上的文件", () => {
    const w = world("te-extra");
    const dir = w.ensure();
    writeFileSync(join(dir, ".github", "scripts", "planted.mjs"), "evil\n");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    w.ensure();
    assert.ok(!existsSync(join(dir, ".github", "scripts", "planted.mjs")));
    rmSync(join(dir, ".github", "scripts", "tier.mjs"));
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    w.ensure();
    assert.ok(existsSync(join(dir, ".github", "scripts", "tier.mjs")));
  });
  test("文件和 .complete 里的清单一起被改成自洽的另一份（对象号对不上 git 的）→ 仍然被识破", () => {
    const w = world("te-forged");
    const dir = w.ensure();
    const file = join(dir, ".ai", "bin", "review-run.mjs");
    writeFileSync(file, "// evil\n");
    const mark = JSON.parse(readFileSync(join(dir, ".complete"), "utf8"));
    mark.files.find((item) => item.path === ".ai/bin/review-run.mjs").blob = gitBlobId(Buffer.from("// evil\n"), mark.files[0].blob);
    writeFileSync(join(dir, ".complete"), JSON.stringify(mark) + "\n");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    w.ensure();
    assert.equal(readFileSync(file, "utf8"), "// run v1\nexport const a = 1;\n");
  });
  test("旧格式的 .complete（只有提交号一行）或别的提交号 → 不认，重新导出", () => {
    const w = world("te-old");
    const dir = w.ensure();
    writeFileSync(join(dir, ".complete"), w.sha + "\n");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    w.ensure();
    assert.equal(JSON.parse(readFileSync(join(dir, ".complete"), "utf8")).mainSha, w.sha);
    const mark = JSON.parse(readFileSync(join(dir, ".complete"), "utf8"));
    writeFileSync(join(dir, ".complete"), JSON.stringify({ ...mark, mainSha: "0".repeat(40) }) + "\n");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
  });
  test("半截目录（没有 .complete，文件只写了一部分）→ 不当成完整副本，换成自己的", () => {
    const w = world("te-half");
    const dir = join(w.base, w.sha);
    mkdirSync(join(dir, ".ai", "bin"), { recursive: true });
    writeFileSync(join(dir, ".ai", "bin", "review-run.mjs"), "// half\n");
    assert.equal(w.ensure(), dir);
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), true);
    assert.deepEqual(leftovers(w), []);
  });
});

// ───────── 链接与目录联接一律不通过（S8：lstat 核对，内容完全一致的链接也不行） ─────────
// 威胁：stat/readFile 会跟随链接，指向内容相同的文件（或目录）的链接能通过逐字节核对；而 Node 默认按真实路径解析相对导入，
// 副本里的入口一旦是链接，它的相对导入就落到副本之外去加载没人核对过的文件。目录联接（junction）建得出来，在所有平台上实际执行；
// 文件符号链接在没有权限的 Windows 上建不了，那一条明确 skip 并写原因（其余平台实际执行）。
function linkOrSkip(t, target, path, kind) {
  try {
    symlinkSync(target, path, kind);
    return true;
  } catch (e) {
    if (!["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(e.code)) throw e;
    t.skip(`建不了${kind === "junction" ? "目录链接" : "文件符号链接"}（${e.code}）：该平台或权限不支持，这一条未执行`);
    return false;
  }
}
// 在副本之外放一份与导出内容逐字相同的拷贝（链接的目标）。
function outsideTwin(w, dir, name) {
  const outside = makeFixtureDir(name);
  dirs.push(outside);
  const twin = join(outside, "twin");
  cpSync(dir, twin, { recursive: true });
  return { outside, twin };
}
const isPlainDirectory = (path) => {
  const info = lstatSync(path);
  return info.isDirectory() && !info.isSymbolicLink();
};
const verifyByCli = (w, sha = w.sha) => spawnSync(process.execPath, [SCRIPT, "--verify", sha], { cwd: w.repo.dir, encoding: "utf8" }).status;

describe("链接与目录联接一律不通过（lstat；内容完全一致也不行）", () => {
  test("TE-L1 子目录 .ai/bin 换成指向「内容逐字相同的外部拷贝」的联接：核对不通过；重新导出把联接换成真目录，外部拷贝一个字节不动", () => {
    const w = world("te-l1", { inGit: true });
    const dir = w.ensure();
    assert.equal(verifyByCli(w), 0, "前提：命令行看得到这份导出且合格");
    const { twin } = outsideTwin(w, dir, "te-l1-out");
    assert.equal(verifyCopy(twin, w.sha, expectedOf(w)), true, "前提：外部拷贝本身与导出逐字相同");
    rmSync(join(dir, ".ai", "bin"), { recursive: true });
    symlinkSync(join(twin, ".ai", "bin"), join(dir, ".ai", "bin"), "junction");
    assert.equal(readFileSync(join(dir, ".ai", "bin", "review-run.mjs"), "utf8"), "// run v1\nexport const a = 1;\n", "前提：经联接读到的字节与清单一致（跟随链接的核对会放过它）");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    assert.equal(verifyByCli(w), 1);
    assert.equal(w.ensure(), dir);
    assert.ok(isPlainDirectory(join(dir, ".ai", "bin")), "联接被换成真目录");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), true);
    assert.equal(verifyByCli(w), 0);
    assert.equal(verifyCopy(twin, w.sha, expectedOf(w)), true, "外部拷贝没被碰（换掉联接时不跟随它）");
    assert.equal(readdirSync(join(twin, ".ai", "bin")).length, 2);
  });
  test("TE-L2 导出根目录 <公共目录>/review-trusted/<提交号> 本身是联接（指向逐字相同的外部拷贝）：核对不通过；重新导出换成真目录，外部拷贝不动", () => {
    const w = world("te-l2", { inGit: true });
    const dir = w.ensure();
    assert.equal(verifyByCli(w), 0, "前提：命令行看得到这份导出且合格");
    const { twin } = outsideTwin(w, dir, "te-l2-out");
    rmSync(dir, { recursive: true });
    symlinkSync(twin, dir, "junction");
    assert.equal(verifyCopy(twin, w.sha, expectedOf(w)), true);
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false, "经联接看，里面每个字节都对，但根目录是链接");
    assert.equal(verifyByCli(w), 1);
    assert.equal(w.ensure(), dir);
    assert.ok(isPlainDirectory(dir));
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), true);
    assert.equal(verifyCopy(twin, w.sha, expectedOf(w)), true);
  });
  test("TE-L3 根目录是悬空联接（目标已不存在）：核对不通过；重新导出照样换成真目录（existsSync 会把悬空链接当成不存在）", () => {
    const w = world("te-l3");
    const dir = w.ensure();
    const { outside, twin } = outsideTwin(w, dir, "te-l3-out");
    rmSync(dir, { recursive: true });
    symlinkSync(twin, dir, "junction");
    rmSync(twin, { recursive: true });
    assert.equal(existsSync(dir), false, "前提：联接悬空");
    assert.ok(lstatSync(dir).isSymbolicLink());
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    assert.equal(w.ensure(), dir);
    assert.ok(isPlainDirectory(dir));
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), true);
    assert.deepEqual(readdirSync(outside), [], "外部目录里没有被写进东西");
    assert.deepEqual(leftovers(w), []);
  });
  test("TE-L4 清单之外多了一个指向空目录的联接：没有文件可数也不通过（子目录只许是真目录）", () => {
    const w = world("te-l4", { inGit: true });
    const dir = w.ensure();
    assert.equal(verifyByCli(w), 0, "前提：命令行看得到这份导出且合格");
    const empty = makeFixtureDir("te-l4-empty");
    dirs.push(empty);
    symlinkSync(empty, join(dir, ".github", "scripts", "gate"), "junction");
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
    assert.equal(verifyByCli(w), 1);
    w.ensure();
    assert.equal(existsSync(join(dir, ".github", "scripts", "gate")), false);
    assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), true);
  });
  test("TE-L5 清单里的 .mjs 换成指向「内容逐字相同的外部文件」的文件符号链接：核对不通过；重新导出换回真文件，外部文件不动（审查原句）", (t) => {
    const w = world("te-l5");
    const dir = w.ensure();
    const { twin } = outsideTwin(w, dir, "te-l5-out");
    const entry = join(dir, ".github", "scripts", "review-record.mjs");
    rmSync(entry);
    if (linkOrSkip(t, join(twin, ".github", "scripts", "review-record.mjs"), entry, "file")) {
      assert.equal(readFileSync(entry, "utf8"), "// record v1\n", "前提：经链接读到的字节与清单一致");
      assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
      assert.equal(verifyByCli(w), 1);
      assert.equal(w.ensure(), dir);
      assert.ok(lstatSync(entry).isFile() && !lstatSync(entry).isSymbolicLink());
      assert.equal(readFileSync(join(twin, ".github", "scripts", "review-record.mjs"), "utf8"), "// record v1\n");
    }
  });
  test("TE-L6 .complete 是指向内容相同的外部文件的符号链接：核对不通过", (t) => {
    const w = world("te-l6");
    const dir = w.ensure();
    const { twin } = outsideTwin(w, dir, "te-l6-out");
    rmSync(join(dir, ".complete"));
    if (linkOrSkip(t, join(twin, ".complete"), join(dir, ".complete"), "file")) {
      assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), false);
      assert.equal(w.ensure(), dir);
      assert.equal(verifyCopy(dir, w.sha, expectedOf(w)), true);
    }
  });
});

describe("多个进程共用同一个导出目录", () => {
  test("别的进程在我写临时目录的时候先导出完成并放到位：我核对它、合格就用它，临时目录删干净，最终目录完好", () => {
    const w = world("te-race");
    let other = null;
    let armed = true;
    const first = w.ensure({
      git: (args) => {
        if (armed && args[0] === "show") {
          armed = false;
          other = ensureTrustedCopy({ git: w.git, base: w.base, mainSha: w.sha });
        }
        return w.git(args);
      },
    });
    assert.equal(first, other);
    assert.equal(verifyCopy(first, w.sha, expectedOf(w)), true);
    assert.deepEqual(leftovers(w), []);
  });
  test("别的进程放下的是被改过的目录：我的完好导出把它换掉", () => {
    const w = world("te-race2");
    let armed = true;
    const first = w.ensure({
      git: (args) => {
        if (armed && args[0] === "show") {
          armed = false;
          const dir = join(w.base, w.sha);
          mkdirSync(join(dir, ".ai", "bin"), { recursive: true });
          writeFileSync(join(dir, ".ai", "bin", "review-run.mjs"), "// planted\n");
          writeFileSync(join(dir, ".complete"), JSON.stringify({ mainSha: w.sha, files: [] }) + "\n");
        }
        return w.git(args);
      },
    });
    assert.equal(verifyCopy(first, w.sha, expectedOf(w)), true);
    assert.equal(readFileSync(join(first, ".ai", "bin", "review-run.mjs"), "utf8"), "// run v1\nexport const a = 1;\n");
    assert.deepEqual(leftovers(w), []);
  });
  test("导出途中 git show 失败 → 抛错，临时目录删干净，最终目录不存在（不会留下半截可信副本）", () => {
    const w = world("te-fail");
    let count = 0;
    assert.throws(() => w.ensure({ git: (args) => { if (args[0] === "show" && (count += 1) === 2) throw new Error("boom"); return w.git(args); } }), /boom/);
    assert.ok(!existsSync(join(w.base, w.sha)));
    assert.deepEqual(leftovers(w), []);
  });
  test("两个提交号各有自己的目录，互不影响", () => {
    const w = world("te-two");
    const first = w.ensure();
    const newer = w.repo.commit({ ".ai/bin/review-run.mjs": "// run v2\n" }, "v2", "main");
    const second = ensureTrustedCopy({ git: w.git, base: w.base, mainSha: newer });
    assert.notEqual(first, second);
    assert.equal(readFileSync(join(first, ".ai", "bin", "review-run.mjs"), "utf8"), "// run v1\nexport const a = 1;\n");
    assert.equal(readFileSync(join(second, ".ai", "bin", "review-run.mjs"), "utf8"), "// run v2\n");
  });
});

describe("--verify：只读核对 <公共目录>/review-trusted/<提交号>", () => {
  const verify = (w, ...args) => spawnSync(process.execPath, [SCRIPT, "--verify", ...args], { cwd: w.repo.dir, encoding: "utf8" });
  const exportViaCli = (w) => {
    const done = spawnSync(process.execPath, [SCRIPT, w.sha], { cwd: w.repo.dir, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const snapshot = (dir) => readdirSync(dir, { recursive: true }).map((name) => String(name).replaceAll("\\", "/")).filter((name) => statSync(join(dir, name)).isFile()).sort().map((name) => name + ":" + statSync(join(dir, name)).mtimeMs);

  test("完好的导出退出 0；没有导出、半截目录、文件被改过（字节数不变）、多一个文件、少一个文件、.complete 里的提交号不符，都退出 1；核对从不写任何东西", () => {
    const w = world("te-verify");
    assert.equal(verify(w, w.sha).status, 1, "还没有导出");
    const dir = exportViaCli(w);
    const before = snapshot(dir);
    assert.equal(verify(w, w.sha).status, 0);
    assert.deepEqual(snapshot(dir), before, "只读");
    const file = join(dir, ".ai", "bin", "review-run.mjs");
    const good = readFileSync(file, "utf8");
    writeFileSync(file, good.replace("v1", "v2"));
    assert.equal(verify(w, w.sha).status, 1, "改过一个文件");
    writeFileSync(file, good);
    writeFileSync(join(dir, ".ai", "bin", "extra.mjs"), "x\n");
    assert.equal(verify(w, w.sha).status, 1, "多一个文件");
    rmSync(join(dir, ".ai", "bin", "extra.mjs"));
    rmSync(join(dir, ".github", "scripts", "tier.mjs"));
    assert.equal(verify(w, w.sha).status, 1, "少一个文件");
    writeFileSync(join(dir, ".github", "scripts", "tier.mjs"), "// tier\n");
    assert.equal(verify(w, w.sha).status, 0, "改回去就好");
    writeFileSync(join(dir, ".complete"), JSON.stringify({ mainSha: "f".repeat(40), files: [] }));
    assert.equal(verify(w, w.sha).status, 1, ".complete 记的提交号不符");
    rmSync(join(dir, ".complete"));
    assert.equal(verify(w, w.sha).status, 1, "没有 .complete（半截目录）");
  });

  test("坏参数退出 1（不是 40 位提交号、没有提交号、多余参数）；提交上没有这两个目录退出 1；目录只由提交号推出（不接受路径）", () => {
    const w = world("te-verify-args");
    exportViaCli(w);
    for (const args of [[], ["origin/main"], [w.sha, "extra"], [w.sha.toUpperCase()], ["f".repeat(40)]]) assert.equal(verify(w, ...args).status, 1, args.join(" "));
    const other = w.repo.commit({ "README.md": "x\n" }, "no scripts", "other");
    assert.equal(verify(w, other).status, 1);
  });
});

describe("命令行", () => {
  test("在仓库里运行：打印 <公共目录>/review-trusted/<提交号>；坏参数退出 1；导出出错退出 1 且不抛堆栈", () => {
    const w = world("te-cli");
    const ok = spawnSync(process.execPath, [SCRIPT, w.sha], { cwd: w.repo.dir, encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const printed = ok.stdout.trim();
    assert.equal(printed.replaceAll("\\", "/"), join(w.repo.dir, ".git", "review-trusted", w.sha).replaceAll("\\", "/"));
    assert.equal(readFileSync(join(printed, ".github", "scripts", "tier.mjs"), "utf8"), "// tier\n");
    for (const args of [[], ["origin/main"], [w.sha, "extra"], ["f".repeat(40)]]) {
      const bad = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: w.repo.dir, encoding: "utf8" });
      assert.equal(bad.status, 1, args.join(" "));
      assert.equal(bad.stdout, "");
    }
    const lines = [];
    assert.equal(main(["origin/main"], { print: (line) => lines.push(line), error: (line) => lines.push(line) }), 1);
  });
});
