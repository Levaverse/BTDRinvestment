// .env.local 的读法（.ai/bin/dotenv.mjs，规则同 dotenv）和只接管道的取值工具（.ai/bin/env-value.mjs）。多行、带引号的值（私钥、证书）
// 要整段取到：按行 grep、cut 只拿到第一行，传上 Vercel 后服务端报配置缺失。secret-paste.mjs 写进去的私钥要能原样读回。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { cleanup, fixtureDir, templateRoot } from "./helpers/shell-fixture.mjs";

const ROOT = templateRoot();
const bin = (name) => path.join(ROOT, ".ai", "bin", name);
const { parseDotenv } = await import(pathToFileURL(bin("dotenv.mjs")).href);
const { run } = await import(pathToFileURL(bin("env-value.mjs")).href);
const { run: paste, PASTE_FILE } = await import(pathToFileURL(bin("secret-paste.mjs")).href);
const { readEnvLocal } = await import(pathToFileURL(bin("real-chain.mjs")).href);

const dirs = [];
after(() => dirs.forEach(cleanup));
const project = () => {
  const dir = fixtureDir("dotenv");
  dirs.push(dir);
  return dir;
};
const PEM = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEexample0\nexample1line2+/=\n-----END PUBLIC KEY-----";

describe("dotenv.mjs：和 dotenv 一样的读法", () => {
  test("跨行的双引号值整段取；双引号里的 \\n 是换行；单引号原样；没引号的到 # 为止；export、CRLF、空值、同名取最后一个", () => {
    const text = "\uFEFF# 注释\r\nA=1\r\nexport B=\"x\\ny\"\nKEY=\"" + PEM + "\"\nC=plain # 说明\nD='q z \\n'\nE=\nA=2\n";
    const m = parseDotenv(text);
    assert.equal(m.get("KEY"), PEM);
    assert.equal(m.get("B"), "x\ny");
    assert.equal(m.get("C"), "plain");
    assert.equal(m.get("D"), "q z \\n");
    assert.equal(m.get("E"), "");
    assert.equal(m.get("A"), "2");
    assert.equal(parseDotenv("K=\"" + PEM.replace(/\n/g, "\\n") + "\"\n").get("K"), PEM, "写成一行的 \\n 也读回多行");
  });
  test("real-chain.mjs 的 readEnvLocal 用同一套读法：多行的值不再只剩第一行", () => {
    const dir = project();
    writeFileSync(path.join(dir, ".env.local"), "REAL_CHAIN_TOKEN=t-1\nPRIVATE_KEY=\"" + PEM + "\"\n");
    const values = readEnvLocal(dir);
    assert.equal(values.get("REAL_CHAIN_TOKEN"), "t-1");
    assert.equal(values.get("PRIVATE_KEY"), PEM);
    assert.equal(readEnvLocal(path.join(dir, "nowhere")).size, 0);
  });
});

describe("env-value.mjs：只把值交给下一条命令", () => {
  const capture = () => {
    const out = [];
    const err = [];
    return { out, err, io: { out: (t) => out.push(t), err: (t) => err.push(t) } };
  };
  test("接管道时原样输出（结尾不加换行）；标准输出是终端时不打印，退出 2；没有这个名字退出 3", () => {
    const dir = project();
    writeFileSync(path.join(dir, ".env.local"), "PRIVATE_KEY=\"" + PEM + "\"\nEMPTY=\n");
    const piped = spawnSync(process.execPath, [bin("env-value.mjs"), "PRIVATE_KEY"], { cwd: dir, encoding: "utf8" });
    assert.equal(piped.status, 0, piped.stderr);
    assert.equal(piped.stdout, PEM);
    const tty = capture();
    assert.equal(run(["PRIVATE_KEY"], { cwd: dir, isTTY: true, ...tty.io }), 2);
    assert.deepEqual(tty.out, []);
    assert.match(tty.err.join(""), /不在屏幕上打印值/);
    for (const name of ["EMPTY", "NOPE"]) {
      const c = capture();
      assert.equal(run([name], { cwd: dir, isTTY: false, ...c.io }), 3, name);
      assert.deepEqual(c.out, []);
    }
    const other = capture();
    writeFileSync(path.join(dir, "other.env"), "X=1\n");
    assert.equal(run(["X", "--file", "other.env"], { cwd: dir, isTTY: false, ...other.io }), 0);
    assert.deepEqual(other.out, ["1"]);
  });
  test("--check 只说有没有值、几行，不给值", () => {
    const dir = project();
    writeFileSync(path.join(dir, ".env.local"), "PRIVATE_KEY=\"" + PEM + "\"\nA=1\n");
    const c = capture();
    assert.equal(run(["--check", "PRIVATE_KEY", "A"], { cwd: dir, isTTY: true, ...c.io }), 0);
    assert.equal(c.out.join(""), "PRIVATE_KEY：有值，4 行\nA：有值，1 行\n");
    const d = capture();
    assert.equal(run(["--check", "A", "B"], { cwd: dir, isTTY: true, ...d.io }), 3);
    assert.match(d.out.join(""), /B：没有值/);
    assert.equal(run([], { cwd: dir, isTTY: false, ...capture().io }), 2);
    assert.equal(run(["A", "B"], { cwd: dir, isTTY: false, ...capture().io }), 2);
  });
});

describe("secret-paste.mjs：粘进来的私钥整段写进 .env.local", () => {
  const spies = { open: () => ({ code: 0, message: "" }), lock: () => ({ ok: true, code: 0, message: "ok" }), isIgnored: () => true };
  const writePaste = (dir, text) => {
    mkdirSync(path.join(dir, "local"), { recursive: true });
    writeFileSync(path.join(dir, ...PASTE_FILE.split("/")), text);
  };
  test("从 BEGIN 粘到 END：写成一行（\\n 转义），读回来和原来一样；旧的跨行值整段换掉，别的行不动", () => {
    const dir = project();
    writeFileSync(path.join(dir, ".env.local"), "OTHER=1\nPRIVATE_KEY=\"-----BEGIN OLD-----\nold\n-----END OLD-----\"\nLAST=2\n");
    writePaste(dir, "PRIVATE_KEY=" + PEM.split("\n")[0] + "\n" + PEM.split("\n").slice(1).join("\n") + "\nTOKEN=abc\n");
    const r = paste(["import"], { root: dir, ...spies });
    assert.equal(r.code, 0, r.message);
    const values = parseDotenv(spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('.env.local','utf8'))"], { cwd: dir, encoding: "utf8" }).stdout);
    assert.equal(values.get("PRIVATE_KEY"), PEM);
    assert.equal(values.get("OTHER"), "1");
    assert.equal(values.get("LAST"), "2");
    assert.equal(values.get("TOKEN"), "abc");
    assert.ok(!r.message.includes("MFkw"), "输出里没有值");
  });
  test("值粘到下一行也认；只有 BEGIN 没有 END：不写，粘贴文件里清空并说明", () => {
    const dir = project();
    writePaste(dir, "PRIVATE_KEY=\n" + PEM + "\n");
    assert.equal(paste(["import"], { root: dir, ...spies }).code, 0);
    assert.equal(parseDotenv(spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('.env.local','utf8'))"], { cwd: dir, encoding: "utf8" }).stdout).get("PRIVATE_KEY"), PEM);
    const broken = project();
    writePaste(broken, "PRIVATE_KEY=" + PEM.split("\n").slice(0, 2).join("\n") + "\nA=1\n");
    const r = paste(["import"], { root: broken, ...spies });
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /PRIVATE_KEY 的私钥或证书没粘完整/);
    const values = parseDotenv(spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('.env.local','utf8'))"], { cwd: broken, encoding: "utf8" }).stdout);
    assert.equal(values.has("PRIVATE_KEY"), false, "不完整的不写");
    assert.equal(values.get("A"), "1");
  });
  const envOf = (dir) => parseDotenv(spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('.env.local','utf8'))"], { cwd: dir, encoding: "utf8" }).stdout);
  test("旧值开了引号没收尾（dotenv 当它是一行）：只换那一行，后面的行不删", () => {
    const dir = project();
    writeFileSync(path.join(dir, ".env.local"), "A=\"abc\nDB=1\nC=2\n");
    writePaste(dir, "A=new\n");
    assert.equal(paste(["import"], { root: dir, ...spies }).code, 0);
    const values = envOf(dir);
    assert.equal(values.get("A"), "new");
    assert.equal(values.get("DB"), "1");
    assert.equal(values.get("C"), "2");
  });
  test("整段在一行里、用字面 \\n 分行的私钥（服务账号 JSON 里抄的）：照样写进去，读回是多行", () => {
    const dir = project();
    writePaste(dir, "KEY=" + PEM.replace(/\n/g, "\\n") + "\\n\n");
    const r = paste(["import"], { root: dir, ...spies });
    assert.equal(r.code, 0, r.message);
    assert.equal(envOf(dir).get("KEY"), PEM);
  });
  test("证书链（两段 BEGIN…END）整串收下；老式加密私钥头后面的空行留着", () => {
    const dir = project();
    const second = "-----BEGIN CERTIFICATE-----\nMIIBsecond0\n-----END CERTIFICATE-----";
    const chain = PEM + "\n" + second;
    const legacy = "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABCDEF\n\nMIIEowIBAAKC0\n-----END RSA PRIVATE KEY-----";
    writePaste(dir, "CHAIN=" + PEM + "\n\n" + second + "\nLEGACY=" + legacy + "\nZ=9\n");
    const r = paste(["import"], { root: dir, ...spies });
    assert.equal(r.code, 0, r.message);
    const values = envOf(dir);
    assert.equal(values.get("CHAIN"), chain);
    assert.equal(values.get("LEGACY"), legacy);
    assert.equal(values.get("Z"), "9");
  });
});
