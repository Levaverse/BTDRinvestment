// 密钥粘贴文件 .ai/bin/secret-paste.mjs 的测试：new 建或补全粘贴文件并打开；import 把值写进 .env.local（就地替换、去重、保留其余行），
// 输出里不出现值，填完删掉粘贴文件、没填完只留空着的；值粘到下一行、看不懂的行、带引号的值；确认不了不会被提交时什么都不写。
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { cleanup, fixtureDir, git, templateRoot } from "./helpers/shell-fixture.mjs";

const ROOT = templateRoot();
const { PASTE_FILE, run } = await import(pathToFileURL(path.join(ROOT, ".ai", "bin", "secret-paste.mjs")).href);

const dirs = [];
after(() => dirs.forEach(cleanup));

function project() {
  const dir = fixtureDir("secret");
  dirs.push(dir);
  return dir;
}
function spies() {
  const calls = { open: [], lock: [] };
  return {
    calls,
    open: (f) => { calls.open.push(f); return { code: 0, message: "已打开" }; },
    lock: (f) => { calls.lock.push(f); return { ok: true, code: 0, message: "ok" }; },
    isIgnored: () => true,
  };
}
const paste = (dir) => path.join(dir, ...PASTE_FILE.split("/"));
const envFile = (dir) => path.join(dir, ".env.local");
const read = (f) => readFileSync(f, "utf8");
function writePaste(dir, text) {
  mkdirSync(path.dirname(paste(dir)), { recursive: true });
  writeFileSync(paste(dir), text);
}

describe("new：建粘贴文件", () => {
  test("建好、加说明、锁权限、打开；.env.local 里已有值的写留空就不改", () => {
    const dir = project();
    writeFileSync(envFile(dir), "OLD_KEY=x1\nEMPTY_KEY=\n");
    const s = spies();
    const r = run(["new", "TEST_API_KEY=测试用的大模型密钥，在这里拿：https://example.com/keys", "OLD_KEY", "EMPTY_KEY"], { root: dir, ...s });
    assert.equal(r.code, 0, r.message);
    const text = read(paste(dir));
    assert.match(text, /^# 把每个值粘在等号后面/);
    assert.match(text, /# 测试用的大模型密钥，在这里拿：https:\/\/example\.com\/keys\nTEST_API_KEY=\n/);
    assert.match(text, /# \.env\.local 里已经有了，留空就不改\nOLD_KEY=\n/);
    assert.match(text, /# EMPTY_KEY\nEMPTY_KEY=\n/);
    assert.deepEqual(s.calls.open, [paste(dir)]);
    assert.deepEqual(s.calls.lock, [paste(dir)]);
    assert.match(r.message, /要填 3 个：TEST_API_KEY、OLD_KEY、EMPTY_KEY。/);
    assert.match(r.message, /secret-paste\.mjs import/);
    assert.ok(!r.message.includes("x1"));
  });

  test("粘贴文件已经在：不动已有内容，只补新名字", () => {
    const dir = project();
    writePaste(dir, "# 我自己的说明\nA_KEY=已经粘了的值\n");
    const r = run(["new", "A_KEY", "B_KEY", "--no-open"], { root: dir, ...spies() });
    assert.equal(r.code, 0, r.message);
    assert.equal(read(paste(dir)), "# 我自己的说明\nA_KEY=已经粘了的值\n\n# B_KEY\nB_KEY=\n");
    assert.match(r.message, /要填 1 个：B_KEY。/);
  });

  test("名字不对、没给名字、打不开", () => {
    const dir = project();
    assert.equal(run(["new", "lower_case"], { root: dir, ...spies() }).code, 2);
    assert.equal(run(["new"], { root: dir, ...spies() }).code, 2);
    assert.equal(run(["what"], { root: dir, ...spies() }).code, 2);
    const s = spies();
    const r = run(["new", "A_KEY"], { root: dir, ...s, open: () => ({ code: 3, message: "没有图形界面" }) });
    assert.equal(r.code, 3);
    assert.equal(r.file, paste(dir));
  });
});

describe("import：写进 .env.local", () => {
  test("全部填完：写进去、锁权限、删粘贴文件，输出里没有值", () => {
    const dir = project();
    writePaste(dir, "\uFEFF# 说明\nA_KEY=sk-test-aaa111\nB_KEY= 'quoted value' \nC_KEY=has#hash\n");
    const s = spies();
    const r = run(["import"], { root: dir, ...s });
    assert.equal(r.code, 0, r.message);
    assert.equal(read(envFile(dir)), "A_KEY=sk-test-aaa111\nB_KEY='quoted value'\nC_KEY='has#hash'\n");
    assert.ok(!existsSync(paste(dir)));
    assert.deepEqual(s.calls.lock, [envFile(dir)]);
    assert.match(r.message, /^已写进 \.env\.local：A_KEY、B_KEY、C_KEY（3 个）。粘贴文件已删。$/);
    for (const v of ["sk-test-aaa111", "quoted value", "has#hash"]) assert.ok(!r.message.includes(v), v);
  });

  test("已有 .env.local：同名就地替换、重复的删掉、其余原样，保留 CRLF", () => {
    const dir = project();
    writeFileSync(envFile(dir), "# 本机\r\nKEEP_ME=1\r\nA_KEY=old\r\nexport A_KEY=old2\r\nZ=2\r\n");
    writePaste(dir, "A_KEY=new-value\nB_KEY=b-value\n");
    const r = run(["import"], { root: dir, ...spies() });
    assert.equal(r.code, 0, r.message);
    assert.equal(read(envFile(dir)), "# 本机\r\nKEEP_ME=1\r\nA_KEY=new-value\r\nZ=2\r\nB_KEY=b-value\r\n");
  });

  test("没填完：只写填了的，粘贴文件只留空着的那几项和它们的说明", () => {
    const dir = project();
    writePaste(dir, "# 头\n\n# A 的说明\nA_KEY=aaa\n\n# B 的说明 https://example.com/b\nB_KEY=\n");
    const r = run(["import"], { root: dir, ...spies() });
    assert.equal(r.code, 0, r.message);
    assert.equal(read(envFile(dir)), "A_KEY=aaa\n");
    const left = read(paste(dir));
    assert.match(left, /^# 把每个值粘在等号后面/);
    assert.match(left, /\n# B 的说明 https:\/\/example\.com\/b\nB_KEY=\n$/);
    assert.ok(!left.includes("A_KEY"));
    assert.match(r.message, /还空着：B_KEY。/);
    assert.match(r.message, /再运行一次 import/);
  });

  test("值粘到了下一行：当作上一项的值", () => {
    const dir = project();
    writePaste(dir, "A_KEY=\nsk-next-line-123\n");
    const r = run(["import"], { root: dir, ...spies() });
    assert.equal(r.code, 0, r.message);
    assert.equal(read(envFile(dir)), "A_KEY=sk-next-line-123\n");
    assert.match(r.message, /A_KEY 的值粘到了下一行/);
    assert.ok(!r.message.includes("sk-next-line-123"));
    assert.ok(!existsSync(paste(dir)));
  });

  test("看不懂的行只报行号、留在文件里；同时有两种引号的值不写、清空等重粘", () => {
    const dir = project();
    writePaste(dir, "A_KEY=ok-1\nthis is not right secret-xyz\nB_KEY=it's \"odd\" value\n");
    const r = run(["import"], { root: dir, ...spies() });
    assert.equal(r.code, 0, r.message);
    assert.equal(read(envFile(dir)), "A_KEY=ok-1\n");
    assert.match(r.message, /第 2 行看不懂/);
    assert.match(r.message, /B_KEY 的值里同时有单引号和别的特殊字符，没写/);
    assert.ok(!r.message.includes("secret-xyz") && !r.message.includes("odd"));
    const left = read(paste(dir));
    assert.match(left, /this is not right secret-xyz/);
    assert.match(left, /请重新粘\nB_KEY=\n$/);
  });

  test("一个值都没填：不写 .env.local", () => {
    const dir = project();
    writePaste(dir, "# 说明\nA_KEY=\n");
    const r = run(["import"], { root: dir, ...spies() });
    assert.equal(r.code, 1);
    assert.match(r.message, /是不是还没保存/);
    assert.ok(!existsSync(envFile(dir)));
    assert.ok(existsSync(paste(dir)));
  });

  test("确认不了不会被提交：什么都不写", () => {
    for (const ignored of [false, null]) {
      const dir = project();
      writePaste(dir, "A_KEY=v\n");
      const r = run(["import"], { root: dir, ...spies(), isIgnored: () => ignored });
      assert.equal(r.code, 1);
      assert.match(r.message, ignored === null ? /确认不了/ : /没被 \.gitignore 忽略/);
      assert.ok(!existsSync(envFile(dir)));
      assert.equal(read(paste(dir)), "A_KEY=v\n");
    }
    const dir = project();
    assert.equal(run(["import"], { root: dir, ...spies() }).code, 1); // 没有粘贴文件
  });

  test("真实 git：模板的 .gitignore 忽略这两个文件；已被跟踪的 .env.local 不算忽略", () => {
    const { isIgnored, ...s } = spies();
    const dir = project();
    copyFileSync(path.join(ROOT, ".gitignore"), path.join(dir, ".gitignore"));
    git(dir, "init", "-q", "-b", "main");
    writePaste(dir, "A_KEY=v1\n");
    const r = run(["import"], { root: dir, ...s });
    assert.equal(r.code, 0, r.message);
    const bare = project();
    git(bare, "init", "-q", "-b", "main");
    writePaste(bare, "A_KEY=v1\n");
    const r2 = run(["import"], { root: bare, ...s });
    assert.equal(r2.code, 1);
    assert.match(r2.message, /没被 \.gitignore 忽略/);
    const tracked = project();
    copyFileSync(path.join(ROOT, ".gitignore"), path.join(tracked, ".gitignore"));
    git(tracked, "init", "-q", "-b", "main");
    writeFileSync(envFile(tracked), "X=1\n");
    git(tracked, "add", "-f", ".env.local");
    writePaste(tracked, "A_KEY=v1\n");
    const r3 = run(["import"], { root: tracked, ...s });
    assert.equal(r3.code, 1);
    assert.equal(read(envFile(tracked)), "X=1\n");
  });
});
