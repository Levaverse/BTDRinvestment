// 2.5 的测试助手：造台账、假 forge、假 Cezar、假时钟。只被 m6a 系列用例导入。
import { newLedger } from "../../../../.ai/bin/batch-state.mjs";

export const sha = (char) => char.repeat(40);
export const T0 = "2026-12-01T00:00:00.000Z";
export const at = (minutes, base = T0) => new Date(Date.parse(base) + minutes * 60000).toISOString();

// 依赖写成 { cart: ["shop"] }；板块 ID 取 Object.keys(deps) 加 shop、cart、blog 默认值。
export function makeLedger({ deps = { shop: [], cart: ["shop"], blog: [] }, deliveryBase = "integration", now = T0, batch = "b", only = null } = {}) {
  const modules = [{ id: "foundation", dependsOn: [], writablePaths: ["src/core"] }].concat(
    Object.entries(deps).map(([id, dependsOn]) => ({ id, dependsOn: ["foundation", ...dependsOn], writablePaths: ["src/" + id] })));
  return newLedger({ project: "p", batch, plan: { sha: sha("a"), modules }, now, deliveryBase, only });
}

export const entryOf = (ledger, ref) => [...ledger.modules, ...ledger.repairs].find((entry) => entry.ref === ref);

export function mergeEvidence(char = "e", source = "merge") {
  return { source, prNumber: 7, headSha: sha(char), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: T0 };
}

// 记录调用的假 forge；overrides 里的函数覆盖默认。
export function fakeForge(overrides = {}) {
  const calls = [];
  const note = (name) => (...args) => { calls.push([name, ...args]); };
  const forge = {
    calls,
    listOpenPrs: (branch) => { calls.push(["listOpenPrs", branch]); return []; },
    readPr: (number) => { calls.push(["readPr", number]); throw new Error("no PR " + number); },
    integrationProof: (shas) => { calls.push(["integrationProof", shas]); return { tip: sha("9"), fullE2e: null, contains: [] }; },
    isOnDelivery: (commit, base) => { calls.push(["isOnDelivery", commit, base]); return true; },
    mergeEvidence: async (number, commit) => { calls.push(["mergeEvidence", number, commit]); return { ok: true, evidence: { prNumber: number, headSha: sha("e"), targetSha: sha("d"), mergeSha: commit, checks: ["verify", "guard"], at: T0 } }; },
    readDecisionRecord: () => null,
    remoteFixNumbers: (id) => { calls.push(["remoteFixNumbers", id]); return []; },
    remoteBranchHead: (branch) => { calls.push(["remoteBranchHead", branch]); return null; },
    readModuleIds: () => { throw new Error("no plan"); },
    ...overrides,
  };
  forge.note = note;
  return forge;
}

export function fakeCezar({ runs = [], submitError = null } = {}) {
  const submitted = [];
  return {
    submitted,
    runs,
    async listRuns() { return runs; },
    async submit(workflow, task) {
      if (submitError) throw submitError;
      submitted.push({ workflow, task });
      const run = { id: "run-" + submitted.length, workflow, task, status: "running" };
      runs.push(run);
      return run;
    },
  };
}

export function services({ forge = fakeForge(), cezar = fakeCezar(), now = T0, infra = { latestAt: null, prs: 0 }, extra = {} } = {}) {
  const saves = [];
  const notices = [];
  return {
    forge, cezar, now, saves, notices,
    save: (ledger) => { saves.push(JSON.stringify(ledger)); },
    notify: (event, text) => { notices.push({ event, text }); },
    infraSummary: () => infra,
    classifyIntegrationRed: async () => ({ class: "content", reason: "no-match" }),
    recordInfraEvent: () => {},
    summaryPath: null,
    ...extra,
  };
}
