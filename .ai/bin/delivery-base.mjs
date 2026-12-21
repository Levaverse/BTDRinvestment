// Usage: node .ai/bin/delivery-base.mjs [--json] [--required-checks]
//   prints "main" (minimal tier, one layer) or "integration"; exit 1 when the tier cannot be read.
//   --json            prints {"base","tier","mainSha"}
//   --required-checks prints the delivery branch's required checks, comma separated (integration: verify,guard,e2e,Vercel;
//                     main: the checks the main ruleset really requires, at least verify and guard); exit 1 when they cannot be read.
// Reads the tier only from origin/main through M5 tier.mjs (from the copy this file lives in). Never falls back to a default:
// an unreadable tier is an error, not "integration". The result only picks the working base; whether a PR may be merged
// is decided by merge-pr.sh on the trusted copy (merge-gate.mjs).
// The commit is pinned once: main is fetched into refs/remotes/origin/main, that one ref is read with `git show-ref --verify`
// (exact name, object type checked) and everything after that uses the commit id. The short name origin/main is never resolved:
// a tag or local branch called origin/main would win that lookup.
// Importing this file has no side effects; every external call goes through an injectable io.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { allowsDirectMain, gitShowRaw, readTier, requiredChecksFromRules } from "../../.github/scripts/tier.mjs";

const SHA = /^[0-9a-f]{40}$/;
const MAIN_REF = "refs/remotes/origin/main";

// Fetch main into MAIN_REF and return the commit id that one fetch produced. A failed fetch throws (a ref left by an earlier fetch is never used
// instead); the ref is read by its exact name (show-ref --verify) and must be a commit.
export function pinOriginMain(use) {
  use.git("fetch", "--no-tags", "origin", "+refs/heads/main:" + MAIN_REF);
  const lines = String(use.git("show-ref", "--verify", MAIN_REF)).split(/\r?\n/).filter(Boolean);
  const found = lines.length === 1 ? /^([0-9a-f]{40}) (\S+)$/.exec(lines[0]) : null;
  if (!found || found[2] !== MAIN_REF || !SHA.test(found[1])) throw new Error(MAIN_REF + " is not a commit id");
  if (String(use.git("cat-file", "-t", found[1])).trim() !== "commit") throw new Error(MAIN_REF + " is not a commit");
  return found[1];
}

function defaultIo(root) {
  return {
    git: (...args) => execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim(),
    show: (spec) => gitShowRaw(spec, root),
  };
}

// → { base: "main" | "integration", tier, mainSha }
export async function deliveryBase({ root = process.cwd(), io } = {}) {
  const use = io ?? defaultIo(root);
  try {
    const mainSha = pinOriginMain(use);
    const tier = readTier(mainSha, use);
    return { base: allowsDirectMain(tier) ? "main" : "integration", tier, mainSha };
  } catch {
    throw new Error("The development tier could not be read from main");
  }
}

// The same rule the merge gate uses (tier.mjs requiredChecksFromRules): one source for "which checks are required on this branch".
export function requiredChecks(base, rules) {
  return requiredChecksFromRules(base, rules);
}

function defaultRules(base) {
  const pages = JSON.parse(execFileSync("gh", ["api", "--paginate", "--slurp", "repos/{owner}/{repo}/rules/branches/" + base], {
    encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"],
    env: (({ GH_REPO, ...rest }) => rest)(process.env),
  }));
  return pages.flat();
}

// integration needs no ruleset read (the four names are fixed); main reads gh api repos/{owner}/{repo}/rules/branches/main.
export async function readRequiredChecks(base, { io } = {}) {
  if (base === "integration") return requiredChecks(base, []);
  const rules = await (io?.rules ?? defaultRules)(base);
  return requiredChecks(base, rules);
}

export async function main(argv = process.argv.slice(2), { io, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text), root } = {}) {
  const known = new Set(["--json", "--required-checks"]);
  if (argv.some((arg) => !known.has(arg)) || new Set(argv).size !== argv.length || (argv.includes("--json") && argv.includes("--required-checks"))) {
    err("Usage: delivery-base.mjs [--json] [--required-checks]\n");
    return 2;
  }
  let found;
  try {
    found = await deliveryBase({ ...(root ? { root } : {}), ...(io ? { io } : {}) });
  } catch (error) {
    err(error.message + "\n");
    return 1;
  }
  if (argv.includes("--required-checks")) {
    try {
      out((await readRequiredChecks(found.base, io?.rules ? { io } : {})).join(",") + "\n");
      return 0;
    } catch (error) {
      err("The required checks of " + found.base + " could not be read: " + String(error.message).slice(0, 200) + "\n");
      return 1;
    }
  }
  out(argv.includes("--json") ? JSON.stringify(found) + "\n" : found.base + "\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
