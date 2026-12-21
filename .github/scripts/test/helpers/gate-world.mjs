// 合并入口（merge-gate.mjs）的假世界：假仓库（main，两层结构时另有 integration）、origin 就是仓库自己、PR 头、PR 接口、头上的检查与审查、规则集。
// 档位由 main 上的 docs/tier.md 给出，生产迁移上限由授权文件给出。gate() 在进程内调用真实的 run(argv, io)，返回 { code, out, io }。
import { run } from "../../merge-gate.mjs";
import { fakeApi, fakeArtifacts } from "./fake-api.mjs";
import { createRepo } from "./fake-repo.mjs";
import { BOOT_HEAD, MAINT, REPO, baseFiles, hex, mig, newChain, rulesFor } from "./chain-world.mjs";

export { MAINT, REPO, hex, mig, rulesFor };
export const STRICT = { review: { checklist: "strict" } };
export const SHOP_FILES = { "src/features/storefront/a.ts": "export const a = 1;\n", [mig("20260102000000_storefront_add.sql")]: "create table s (id int);\n" };

let counter = 0;
export function gateWorld(prefix, { tier = "standard", cap = 0, rules = ["verify", "guard"], twoLayer = tier !== "minimal" } = {}) {
  counter += 1;
  const repo = createRepo(prefix + "-" + counter);
  const routes = { "rules/branches/main": rulesFor(rules) };
  const artifacts = {};
  const chain = newChain(repo, routes, artifacts, { start: 100 });
  const boot = repo.commit(baseFiles({ tier, cap }), "stage-0", "main");
  if (twoLayer) repo.branch("integration", boot);
  // origin 就是仓库自己；去掉默认的取回规则，免得 git fetch origin refs/heads/x 顺手改写 refs/remotes/origin/*。
  repo.git("remote", "add", "origin", repo.dir);
  repo.git("config", "--unset-all", "remote.origin.fetch");
  repo.setRemote("main", boot);
  if (twoLayer) repo.setRemote("integration", boot);
  const w = { repo, routes, artifacts, chain, boot, debtCalls: [], debt: 0, number: 0 };

  // 目标分支上前进一次（本地分支移到新提交）。
  w.advance = (base, files, message = "advance " + base) => {
    const sha = repo.squashOnto(base, files, message);
    repo.setRemote(base, sha);
    return sha;
  };

  // 开一个 PR：头提交造在目标分支当前头之上；refs/pull/<n>/head 指向它；默认没有任何检查。
  w.pr = ({ number, branch, base = twoLayer ? "integration" : "main", files, sameRepo = true, state = "open", onto }) => {
    const n = number ?? (w.number += 1) + 40;
    const tip = onto ?? repo.rev(base);
    const head = repo.squashOnto(tip, files, "pr " + n + " head");
    repo.git("update-ref", "refs/pull/" + n + "/head", head);
    routes["pulls/" + n] = {
      number: n, state, base: { ref: base }, head: { ref: branch, sha: head, repo: { full_name: sameRepo ? REPO : "fork/shop" } }, merged_at: null, merge_commit_sha: null,
    };
    routes["commits/" + head + "/statuses?per_page=100"] = [[]];
    routes["commits/" + head + "/check-runs?filter=latest&per_page=100"] = [{ check_runs: [] }];
    return { number: n, head, target: tip, branch, base };
  };

  // 头上的状态：给最新一条状态的位置前面加一条（review 用）；这里给"别的状态"用。
  w.addStatus = (head, status) => {
    const key = "commits/" + head + "/statuses?per_page=100";
    routes[key] = [[status, ...(routes[key]?.[0] ?? [])], ...(routes[key]?.slice(1) ?? [])];
  };
  // 头上的检查与审查：一步登记齐全。
  w.green = (pr, { review, evidence = {}, noEvidence = false } = {}) => {
    if (!noEvidence) chain.evidence(pr.head, pr.number, evidence);
    if (review) chain.review(pr.head, pr.number, review === true ? {} : review);
    return pr;
  };

  // 发布 PR（main ← integration）：integration 先前进（板块带迁移），头就是 integration 当前头；头上登记齐全的发布证据。
  w.release = ({ number = 20, files = SHOP_FILES, review = STRICT, schema = true, guardTarget, e2e = true, playwright = true, evidence = {} } = {}) => {
    const sha = files === null ? repo.rev("integration") : repo.squashOnto("integration", files, "integration advance");
    repo.setRemote("integration", sha);
    repo.git("update-ref", "refs/pull/" + number + "/head", sha);
    routes["pulls/" + number] = {
      number, state: "open", base: { ref: "main" }, head: { ref: "integration", sha, repo: { full_name: REPO } }, merged_at: null, merge_commit_sha: null,
    };
    const target = repo.rev("main");
    chain.evidence(sha, number, { guard: { description: "release target=" + (guardTarget ?? target) }, ...evidence, ...(e2e ? {} : { e2e: { present: false }, vercel: { present: false } }) });
    // guard 运行上传的证据文件（guard-evidence.json 的内容，新版工作流写的四个字段）：head、pullRequest、target 要与门禁此刻判定的一致；target 与状态描述里的一致。
    w.artifacts[(100 + number) + "/guard-" + sha] = { head: sha, base: target, target: guardTarget ?? target, pullRequest: String(number) };
    if (schema) {
      w.addStatus(sha, { context: "integration-schema", state: "success", creator: { login: "github-actions[bot]" }, target_url: "https://github.com/" + REPO + "/actions/runs/900" });
      routes["actions/runs/900"] = { id: 900, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion: "success" };
    }
    // playwright 报告取自"判定出可信 e2e 状态的那一次 e2e.yml 运行"：e2e 状态的运行（chain.evidence 登记的 e2e-status.yml 运行，编号 200 + PR 号）上传的 e2e-<头> 证据文件
    // 记着它判定的 e2e.yml 运行号（e2eRunId，这里是 950）和那次是不是 integration 全量模式（integration: true）；950 是这一头上成功的 e2e.yml 运行，playwright 为假时它没有 playwright-<头> 产物。
    w.artifacts[(200 + number) + "/e2e-" + sha] = { id: 11, statusId: 21, origin: "https://shop-abc123xyz-acme-team.vercel.app", sha, ref: "integration", e2eRunId: 950, integration: true };
    routes["actions/runs/950"] = { id: 950, head_sha: sha, conclusion: "success", repository: { full_name: REPO }, path: ".github/workflows/e2e.yml@refs/heads/main", event: "deployment_status" };
    routes["actions/runs/950/artifacts?per_page=100"] = [{ artifacts: playwright ? [{ name: "playwright-" + sha }] : [] }];
    if (review) chain.review(sha, number, review === true ? {} : review);
    return { number, head: sha, target, branch: "integration", base: "main" };
  };

  // 在进程内跑一次合并入口。debt：债务门的退出码（数字，或函数、字符串 "missing"）。
  w.gate = (number, args = [], { debt = w.debt } = {}) => {
    process.env.GITHUB_REPOSITORY = REPO;
    const io = {
      git: (...a) => repo.git(...a).trim(), show: (spec) => repo.git("show", spec), api: fakeApi(routes), downloadArtifact: fakeArtifacts(artifacts), repository: () => REPO,
      runDebt: (a) => {
        w.debtCalls.push(a);
        return typeof debt === "function" ? debt(a) : debt;
      },
    };
    const result = run(["--pr", String(number), ...args], io);
    return { code: result.code, out: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr, io };
  };
  w.dispose = () => repo.dispose();
  return w;
}

export { BOOT_HEAD };
