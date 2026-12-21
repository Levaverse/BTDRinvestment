// 假仓库夹具：在夹具根下 `git init -b main`，用 `git fast-import` 直接造提交，不碰工作区与索引（一次提交只起一个进程）。
// 每条 git 命令都带 -C <仓库> 与固定的身份、签名、换行设置（本机配置不得影响夹具）；测试不 chdir。
// 文件模式直接写进树，所以 Windows 上也能造 100755（不依赖工作区的可执行位）。
import { execFileSync } from "node:child_process";
import { cpSync } from "node:fs";
import { makeFixtureDir, removeFixtureDir } from "./fixture-root.mjs";

const settings = [
  "-c", "user.name=test",
  "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false",
  "-c", "tag.gpgsign=false",
  "-c", "core.autocrlf=false",
];

// files 的取值：字符串（普通文件 100644）、{ content, mode }（mode 如 "100755"）、null（删除）。
export function createRepo(name) {
  const dir = makeFixtureDir(name);
  execFileSync("git", ["-C", dir, ...settings, "init", "-q", "-b", "main"], { stdio: ["ignore", "pipe", "pipe"] });
  return openRepo(name, dir, Date.parse("2026-01-01T00:00:00Z") / 1000);
}

function openRepo(name, dir, startClock) {
  let clock = startClock;
  const executable = new Set();

  function git(...args) {
    return execFileSync("git", ["-C", dir, ...settings, ...args], {
      encoding: "utf8", maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"],
    });
  }

  // 解析 ref 指向的提交；ref 不存在时返回 null。
  function tryRev(ref) {
    try {
      return git("rev-parse", "--verify", "--quiet", ref + "^{commit}").trim();
    } catch {
      return null;
    }
  }

  // 在 base（提交号或 null）的树上应用 files，造一个父为 parents 的提交；把 target 引用指向它并返回提交号。
  function create(parents, base, files, msg, target) {
    const data = (value) => {
      const bytes = Buffer.from(value, "utf8");
      return [Buffer.from("data " + bytes.length + "\n"), bytes, Buffer.from("\n")];
    };
    clock += 60;
    const who = "test <test@example.invalid> " + clock + " +0000";
    const parts = [Buffer.from("commit " + target + "\nmark :1\nauthor " + who + "\ncommitter " + who + "\n"), ...data(msg)];
    if (base) parts.push(Buffer.from("from " + base + "\n"));
    for (const extra of parents.slice(1)) parts.push(Buffer.from("merge " + extra + "\n"));
    const entries = Object.entries(files ?? {});
    for (const path of executable) {
      if (!entries.some(([name]) => name === path)) throw new Error("setExecutable for a path not in this commit: " + path);
    }
    for (const [path, spec] of entries) {
      if (/[\n\u0000]/.test(path)) throw new Error("Use a plain fixture path: " + path);
      if (spec === null) {
        parts.push(Buffer.from("D " + path + "\n"));
        continue;
      }
      const content = typeof spec === "string" ? spec : spec.content;
      const mode = executable.has(path) ? "100755" : (typeof spec === "string" ? "100644" : spec.mode ?? "100644");
      parts.push(Buffer.from("M " + mode + " inline " + path + "\n"), ...data(content));
    }
    executable.clear();
    const output = execFileSync("git", ["-C", dir, ...settings, "fast-import", "--quiet", "--force", "--done"], {
      input: Buffer.concat([...parts, Buffer.from("get-mark :1\ndone\n")]), encoding: "utf8", maxBuffer: 16 * 1024 ** 2, stdio: ["pipe", "pipe", "pipe"],
    });
    const sha = output.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("fast-import did not return a commit id: " + output);
    return sha;
  }

  const repo = {
    name,
    dir,
    git,
    // 解析引用或提交号为完整提交号
    rev(ref) {
      return git("rev-parse", "--verify", ref + "^{commit}").trim();
    },
    tree(sha) {
      return git("rev-parse", "--verify", sha + "^{tree}").trim();
    },
    // 登记：下一次造提交时，这个路径取模式 100755（该路径必须在那次提交的 files 里）。
    setExecutable(path) {
      executable.add(path);
    },
    // 在本地分支 ref 的当前头之上造一个单父提交（分支不存在时造根提交），并把分支移到新提交。返回提交号。
    commit(files, msg, ref = "main") {
      const full = "refs/heads/" + ref;
      const parent = tryRev(full);
      return create(parent ? [parent] : [], parent, files, msg, full);
    },
    // 与 squash 合并等价的提交：targetRef 之上的单父提交，树 = 目标树 + files。
    // targetRef 是本地分支名时把分支移到新提交，否则只造提交。
    squashOnto(targetRef, files, msg) {
      const full = "refs/heads/" + targetRef;
      const branchTip = tryRev(full);
      const parent = branchTip ?? repo.rev(targetRef);
      return create([parent], parent, files, msg, branchTip ? full : "refs/fixture/detached");
    },
    // 两父合并提交（ours 为第一父）：树 = ours 的树 + files。ours 是本地分支名时把分支移到新提交。
    mergeCommit(ours, theirs, msg, files = {}) {
      const full = "refs/heads/" + ours;
      const branchTip = tryRev(full);
      const first = branchTip ?? repo.rev(ours);
      const second = repo.rev(theirs);
      return create([first, second], first, files, msg, branchTip ? full : "refs/fixture/detached");
    },
    // 本地分支指到某个提交
    branch(branchName, sha) {
      git("update-ref", "refs/heads/" + branchName, sha);
    },
    // 远端跟踪引用 refs/remotes/origin/<name>
    setRemote(remoteName, sha) {
      git("update-ref", "refs/remotes/origin/" + remoteName, sha);
    },
    // 复制整个仓库到新的夹具目录（造提交的时钟接着当前取值往后走），用来给每个测试一份现成的基础历史。
    clone(cloneName) {
      const target = makeFixtureDir(cloneName);
      cpSync(dir, target, { recursive: true });
      return openRepo(cloneName, target, clock);
    },
    dispose() {
      removeFixtureDir(dir);
    },
  };

  return repo;
}
