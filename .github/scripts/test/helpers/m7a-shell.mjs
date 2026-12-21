// M7A 3.1 的 bash 夹具。M7 B 卷 8.1 的 shell-fixture.mjs 已合入，但它的 fakeGh 只应答 `pr list`，而这里要应答 pr view、api、run list、
// run view、run rerun，还要在 node 子进程里接管 gh（见 m7a-gh.mjs），所以另放一份；templateRoot、binPath、世界的建法与 shell-fixture 同一思路。
// 世界 = 一个假仓库（分支 module/shop，HEAD 是一个真提交）+ 一个状态目录（假 gh 读它，见 m7a-gh.mjs）+ 一个放 gh 小脚本的 PATH 目录。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRepo } from "./fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./fixture-root.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const posix = (path) => path.replaceAll("\\", "/");

export const templateRoot = () => fileURLToPath(new URL("../../../../", import.meta.url));
export const binPath = (name) => posix(join(templateRoot(), ".ai", "bin", name));

// 找不到 bash 或缺 git、node、jq、timeout 时返回原因（调用方整组 skip 并打印），否则返回 false。skip 不算通过。
export function bashSkipReason() {
  const probe = spawnSync("bash", ["-c", 'for c in git node jq timeout; do command -v "$c" >/dev/null || { echo "missing $c"; exit 1; }; done; echo ok'], { encoding: "utf8" });
  if (probe.error) return "找不到 bash（" + probe.error.code + "），脚本用例没有运行";
  if (probe.status !== 0 || probe.stdout.trim() !== "ok") return "bash 缺少需要的命令（" + (probe.stdout || probe.stderr).trim() + "），脚本用例没有运行";
  return false;
}

const created = [];
export function cleanupWorlds() {
  for (const dir of created.splice(0)) removeFixtureDir(dir);
}

// tier 决定 origin/main 上 docs/tier.md 的档位行（delivery-base.mjs 只从那里读交付分支）：standard、high 是 integration，minimal 是 main
// （调用方自己把 base 设成对应的交付分支）。仓库自己当自己的 origin，git fetch origin main 取到的就是这里的 main。
export function shellWorld(name, { branch = "module/shop", base = "integration", pr = 7, tier = "standard" } = {}) {
  const repo = createRepo(name + "-repo");
  repo.commit({ "docs/tier.md": "tier: " + tier + "\n" }, "tier", "main");
  const head = repo.commit({ "README.md": "x\n" }, "init", branch);
  repo.git("symbolic-ref", "HEAD", "refs/heads/" + branch);
  repo.git("remote", "add", "origin", repo.dir);
  const stateDir = makeFixtureDir(name + "-gh");
  const bin = makeFixtureDir(name + "-bin");
  created.push(repo.dir, stateDir, bin);
  writeFileSync(join(bin, "gh"), '#!/usr/bin/env bash\nexec node "' + posix(join(here, "m7a-gh-cli.mjs")) + '" "$@"\n');
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(stateDir, "calls.log"), "");

  const childEnv = (extra) => {
    const env = { ...process.env };
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
    env[pathKey] = bin + delimiter + (env[pathKey] ?? "");
    return Object.assign(env, {
      CEZ_BASE: base, CEZ_BRANCH: branch, M7A_GH_STATE: stateDir, GIT_TERMINAL_PROMPT: "0",
      NODE_OPTIONS: "--import=" + pathToFileURL(join(here, "m7a-gh-preload.mjs")).href,
    }, extra);
  };

  const world = {
    dir: repo.dir, head, pr, stateDir, repo, bin,
    state: {
      pr: { headRefOid: head, baseRefName: base, headRefName: branch, state: "OPEN", isCrossRepository: false, isDraft: true },
      checkRuns: [], statuses: [], runs: {}, runList: [], logs: {},
    },
    // 合并进状态（浅合并）并写盘；假 gh 每次调用都重读
    setState(patch = {}) {
      Object.assign(world.state, patch);
      writeFileSync(join(stateDir, "state.json"), JSON.stringify(world.state));
    },
    gitFile: (file) => join(repo.dir, ".git", file),
    write(file, text) {
      writeFileSync(world.gitFile(file), text);
    },
    read(file) {
      return existsSync(world.gitFile(file)) ? readFileSync(world.gitFile(file), "utf8") : null;
    },
    exists: (file) => existsSync(world.gitFile(file)),
    events() {
      const text = world.read("cezar-infra-events.jsonl");
      return text === null ? [] : text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
    calls: () => readFileSync(join(stateDir, "calls.log"), "utf8").split("\n").filter(Boolean),
    subdir(sub) {
      mkdirSync(join(repo.dir, sub), { recursive: true });
      return join(repo.dir, sub);
    },
    // 用 bash 运行 .ai/bin 里的脚本；node 子进程里的 gh 经 NODE_OPTIONS 预加载接管。
    run(script, args = [], { cwd = repo.dir, env: extra = {}, timeoutMs = 120000 } = {}) {
      const result = spawnSync("bash", [binPath(script), ...args], { cwd, env: childEnv(extra), encoding: "utf8", timeout: timeoutMs });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
    // 直接用 node 运行 .ai/bin 里的 .mjs（同样的环境）。
    runNode(script, args = [], { cwd = repo.dir, env: extra = {}, timeoutMs = 120000 } = {}) {
      const result = spawnSync(process.execPath, [join(templateRoot(), ".ai", "bin", script), ...args], { cwd, env: childEnv(extra), encoding: "utf8", timeout: timeoutMs });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
    resetCalls: () => writeFileSync(join(stateDir, "calls.log"), ""),
  };
  world.setState();
  return world;
}
