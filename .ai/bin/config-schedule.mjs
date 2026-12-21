// 用法：node .ai/bin/config-schedule.mjs --at c5|e-end|f1-round1
//         [--e3 passed:<40 位提交号>|failed|not-run] [--accept <板块,…>]
//         [--checklist docs/intake-checklist.json] [--modules docs/modules.json] [--json]
// 在项目根运行（路径相对当前目录）。读接入清单（schema v2）的"谁消耗、第几批"两栏和板块表，
// 预判 F1 的配置断点：硬断点（Mock 路径或流水线缺东西，F1 跑不起来）、软断点（只推迟真实验证）。
// 不写任何文件，不连网，不读 E3 的真实结果（E3 结果只由 --e3 显式输入）。
// 退出码：0 没有未接受的硬断点；1 有；2 输入或参数错误。
// 只预判配置断点：地基自身的缺口要靠 E3 用带迁移的真实板块走完整条链路才能发现。
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { verifyModules } from "./batch-state.mjs";

export class InputError extends Error {}

const CHECKPOINTS = {
  c5: { title: "C5 首次排程", round: 1 },
  "e-end": { title: "E 结束后", round: 1 },
  "f1-round1": { title: "F1 第一轮之后", round: 2 },
};
const RESERVED = ["ci", "runner", "maintainer"]; // 不是板块的消耗方；板块 ID 不得与它们重名
const PIPELINE_BY = ["ci", "runner", "foundation"]; // 按流水线处理的消耗方
const STEPS = ["D1", "D3", "E1", "E2", "E3", "F1", "F2", "G1", "G2"];
const VERIFY_STEPS = ["D1", "D3", "E2", "E3", "F2"];
const STATUSES = ["not_started", "pending", "configured", "verified"];
const NEEDS = ["mock", "real"];
const SHA = /^[0-9a-f]{40}$/;
const USAGE = "用法：node .ai/bin/config-schedule.mjs --at c5|e-end|f1-round1 [--e3 passed:<40 位提交号>|failed|not-run] " +
  "[--accept <板块,…>] [--checklist docs/intake-checklist.json] [--modules docs/modules.json] [--json]";

// ---- 输入检查 ----

export function parseE3(value = "not-run") {
  if (value === "failed" || value === "not-run") return { state: value };
  if (value === "passed" || (typeof value === "string" && value.startsWith("passed:"))) {
    const sha = value.slice("passed:".length);
    if (value !== "passed" && SHA.test(sha)) return { state: "passed", sha };
    throw new InputError("--e3 passed 要带 40 位小写十六进制的提交号，写成 --e3 passed:<那次链路的 integration 提交号>");
  }
  throw new InputError("--e3 只能写 passed:<40 位提交号>、failed 或 not-run");
}

function checkModuleIds(modules) {
  for (const module of modules) {
    if (RESERVED.includes(module.id)) {
      throw new InputError("板块 ID " + module.id + " 是保留字，C3 生成板块表时就要避开");
    }
  }
}

function checkItems(items, moduleIds) {
  if (!Array.isArray(items)) throw new InputError("清单里没有 items 数组");
  const known = new Set([...moduleIds, ...RESERVED]);
  const seen = new Set();
  items.forEach((item, index) => {
    const where = "清单第 " + (index + 1) + " 项";
    if (item === null || typeof item !== "object" || typeof item.id !== "string" || !item.id) {
      throw new InputError(where + "没有 id");
    }
    if (seen.has(item.id)) throw new InputError("清单里有重复的项 id：" + item.id);
    seen.add(item.id);
    if (![1, 2, 3].includes(item.batch)) throw new InputError(item.id + " 的 batch 要写 1、2 或 3");
    if (!STATUSES.includes(item.status)) throw new InputError(item.id + " 的 status 要是 " + STATUSES.join("、") + " 之一");
    if (!VERIFY_STEPS.includes(item.verify_step)) {
      throw new InputError(item.id + " 的 verify_step 要是 " + VERIFY_STEPS.join("、") + " 之一");
    }
    if (!Array.isArray(item.consumers)) throw new InputError(item.id + " 的 consumers 要是数组");
    item.consumers.forEach((consumer, k) => {
      const at = item.id + " 的 consumers 第 " + (k + 1) + " 条";
      if (consumer === null || typeof consumer !== "object") throw new InputError(at + "要是对象");
      if (!STEPS.includes(consumer.step)) throw new InputError(at + "的 step 要是 " + STEPS.join("、") + " 之一");
      if (!NEEDS.includes(consumer.need)) throw new InputError(at + "的 need 要是 mock 或 real");
      if (typeof consumer.by !== "string" || !consumer.by) throw new InputError(at + "没有 by");
      if (!known.has(consumer.by)) {
        throw new InputError(item.id + " 的 consumers 引用了板块表里没有的 " + consumer.by);
      }
    });
  });
}

// ---- 排程 ----

function gapLabel(item) {
  if (item.batch !== 1) return "（第" + item.batch + "批）";
  if (item.verify_step === "D1") return "（第1批，D1 门禁漏项）";
  return "（第1批，应在 " + item.verify_step + " 验，还没验证）";
}

function plannedSource(verifyStep) {
  return verifyStep === "D1" ? "D1 门禁" : "按计划在 " + verifyStep + " 验";
}

function analyze({ items, modules, at, e3 = "not-run", accept = [] }) {
  const checkpoint = CHECKPOINTS[Object.hasOwn(CHECKPOINTS, at) ? at : ""];
  if (!checkpoint) throw new InputError("--at 要写 c5、e-end 或 f1-round1");
  const e3Info = parseE3(e3);
  checkModuleIds(modules);
  const moduleIds = modules.map((module) => module.id);
  checkItems(items, moduleIds);
  const accepted = new Set(accept);
  for (const id of accepted) {
    if (!moduleIds.includes(id)) throw new InputError("--accept 里的板块 " + id + " 不在板块表里");
  }
  const round = checkpoint.round;
  const rows = modules.filter((module) => module.id !== "foundation");
  const moduleEntries = new Map(rows.map((module) => [module.id, new Map()])); // 板块 -> (清单项 -> 断点)
  const pipeline = new Map();
  const maintainer = new Map();
  const planned = [];
  const confirmReal = [];
  const batch1Gaps = new Map(); // 清单项 -> verify_step
  const isModule = (by) => moduleEntries.has(by);

  for (const item of items) {
    const consumers = item.consumers.filter((consumer) => consumer.step === "F1" || consumer.step === "F2");
    if (consumers.length === 0) continue; // D、E 阶段的消耗方由 D1 门禁和 E 阶段自己管
    for (const consumer of consumers) {
      if (consumer.step === "F1" && consumer.need === "real" && isModule(consumer.by) &&
          !confirmReal.some((entry) => entry.module === consumer.by && entry.item === item.id)) {
        confirmReal.push({ module: consumer.by, item: item.id });
      }
    }
    if (item.status === "verified") continue;
    if (at === "c5" && item.batch === 1) { // 第 1 批按计划在 D1 门禁、D3、E2、E3 验完
      planned.push({ item: item.id, source: plannedSource(item.verify_step) });
      continue;
    }
    const label = gapLabel(item);
    if (item.batch === 1) batch1Gaps.set(item.id, item.verify_step);
    for (const consumer of consumers) {
      const hard = consumer.step === "F1" && consumer.need === "mock";
      if (consumer.by === "maintainer") {
        maintainer.set(item.id, { item: item.id, batch: item.batch, label });
      } else if (PIPELINE_BY.includes(consumer.by)) {
        const previous = pipeline.get(item.id);
        if (!previous) pipeline.set(item.id, { item: item.id, batch: item.batch, kind: hard ? "hard" : "soft", label });
        else if (hard) previous.kind = "hard";
      } else {
        const entries = moduleEntries.get(consumer.by);
        const previous = entries.get(item.id);
        if (!previous) entries.set(item.id, { kind: hard ? "hard" : "soft", item: item.id, batch: item.batch, label });
        else if (hard) previous.kind = "hard";
      }
    }
  }

  const own = new Map();
  for (const module of rows) {
    const entries = [...moduleEntries.get(module.id).values()];
    const hards = entries.filter((entry) => entry.kind === "hard");
    const softs = entries.filter((entry) => entry.kind === "soft");
    const kind = hards.length === 0 ? "none" : accepted.has(module.id) ? "accepted" : "blocked";
    own.set(module.id, { hards, softs, kind });
  }
  // 依赖跑不起来的上游的板块，沿 dependsOn 传递；已接受的板块照常派出，自己不传递
  const notRunnable = new Set(rows.filter((module) => own.get(module.id).kind === "blocked").map((module) => module.id));
  for (let changed = true; changed;) {
    changed = false;
    for (const module of rows) {
      if (own.get(module.id).kind === "none" && !notRunnable.has(module.id) &&
          module.dependsOn.some((upstream) => notRunnable.has(upstream))) {
        notRunnable.add(module.id);
        changed = true;
      }
    }
  }

  const view = [];
  for (const module of rows) {
    const { hards, softs, kind } = own.get(module.id);
    const upstream = kind === "none" && notRunnable.has(module.id)
      ? module.dependsOn.filter((id) => notRunnable.has(id)) : [];
    const state = kind === "blocked" || upstream.length > 0 ? "blocked"
      : kind === "accepted" ? "accepted" : softs.length > 0 ? "mock-only" : "ok";
    view.push({ id: module.id, state, hards, softs, upstream, kind });
  }

  const pipelineHard = [...pipeline.values()].filter((entry) => entry.kind === "hard");
  const pipelineSoft = [...pipeline.values()].filter((entry) => entry.kind === "soft");
  const e3Hard = (at === "e-end" || at === "f1-round1") && e3Info.state !== "passed";
  const hard = view.filter((row) => row.kind === "blocked").reduce((sum, row) => sum + row.hards.length, 0) +
    pipelineHard.length + (e3Hard ? 1 : 0);
  const soft = view.reduce((sum, row) => sum + row.softs.length, 0) + pipelineSoft.length + maintainer.size;
  const acceptedCount = view.filter((row) => row.kind === "accepted").reduce((sum, row) => sum + row.hards.length, 0);
  const reason = (entry) => ({ kind: entry.kind, item: entry.item, batch: entry.batch, label: entry.label });

  const result = {
    at,
    round,
    modules: view.map((row) => ({
      id: row.id,
      state: row.state,
      reasons: [
        ...row.hards.map(reason),
        ...row.softs.map(reason),
        ...row.upstream.map((upstream) => ({ kind: "follows", upstream })),
      ],
    })),
    pipeline: [...pipeline.values()].map(({ item, batch, kind }) => ({ item, batch, kind })),
    maintainer: [...maintainer.values()].map(({ item, batch }) => ({ item, batch })),
    planned,
    confirmReal,
    e3: e3Info,
    hard,
    soft,
    accepted: acceptedCount,
  };
  return {
    result,
    view: { checkpoint, round, rows: view, pipelineHard, pipelineSoft, maintainer: [...maintainer.values()],
      planned, confirmReal, e3Info, e3Hard, hard, soft, accepted: acceptedCount, batch1Gaps, at },
  };
}

// 纯函数：返回 --json 的那份结果。
export function schedule(args) {
  return analyze(args).result;
}

// ---- 文本输出（顺序固定，测试按它断言）----

const list = (entries) => entries.map((entry) => entry.item + entry.label).join("、");

function render(view) {
  const { round } = view;
  const lines = ["配置排程（检查点：" + view.checkpoint.title + "；排的是 F1 第 " + round + " 轮）"];
  for (const row of view.rows) {
    const head = row.id + "  第" + round + "轮";
    const softTail = row.softs.length > 0 ? "；另有真实验证要等：" + list(row.softs) : "";
    if (row.kind === "blocked") {
      lines.push(head + "跑不起来（Mock 路径缺：" + list(row.hards) + "）" + softTail);
    } else if (row.kind === "accepted") {
      lines.push(head + "跑不起来，已接受：本批照常派出，缺东西时按搁置规则停下（Mock 路径缺：" + list(row.hards) + "）" + softTail);
    } else if (row.upstream.length > 0) {
      lines.push(head + "跑不起来（依赖的 " + row.upstream.join("、") + " 跑不起来）" + softTail);
    } else if (row.softs.length > 0) {
      lines.push(head + "在 Mock 上可跑（真实验证要等：" + list(row.softs) + "）");
    } else {
      lines.push(head + "可跑");
    }
  }
  if (view.pipelineHard.length > 0) lines.push("流水线  缺：" + list(view.pipelineHard) + "——F1 跑不起来");
  if (view.pipelineSoft.length > 0) lines.push("流水线  真实验证要等：" + list(view.pipelineSoft));
  if (view.maintainer.length > 0) lines.push("人工窗口  要等：" + list(view.maintainer));
  if (view.planned.length > 0) {
    lines.push("按计划后续验证：" + view.planned.map((entry) => entry.item + "（" + entry.source + "）").join("、"));
  }
  if (view.confirmReal.length > 0) {
    lines.push("请确认（按 real 处理）：" + view.confirmReal.map((entry) => entry.module + "·" + entry.item).join("、"));
  }
  lines.push("预期断点：硬断点 " + view.hard + " 个，软断点 " + view.soft + " 个，已接受 " + view.accepted + " 个");
  lines.push("调整建议：");
  const advice = [];
  for (const row of view.rows) {
    if (row.kind === "blocked") {
      advice.push("- " + row.id + "：Mock 路径要用 " + row.hards.map((entry) => entry.item).join("、") + "，第" + round +
        "轮跑不起来。三选一：在 F1 开跑前把这些清单项配好并验证；或用 --accept " + row.id + " 接受它本批会卡住；或暂停这一批。板块不拆。");
    }
  }
  for (const row of view.rows) {
    if (row.kind === "none" && row.upstream.length > 0) {
      advice.push("- " + row.id + "：依赖 " + row.upstream.join("、") + "，随它一起跑不起来，或去掉这条依赖。");
    }
  }
  for (const row of view.rows) {
    if (row.state === "mock-only") {
      advice.push("- " + row.id + "：照常在 Mock 上做完，只把要真实 " + row.softs.map((entry) => entry.item).join("、") +
        " 才能验的验收用例留到对应批次配好之后；板块不拆。");
    }
  }
  for (const entry of view.pipelineHard) {
    advice.push("- 流水线：" + entry.item + " 是 F1 的流水线必需项，F1 开跑前必须配好并验证；属于第 2、3 批的考虑提前到第 1 批。");
  }
  for (const [item, verifyStep] of view.batch1Gaps) {
    advice.push("- " + item + "：第 1 批的项在 E 开跑前（D1 门禁）或它的 " + verifyStep + " 就该验完，先补上。");
  }
  if (view.e3Hard) {
    advice.push("- E3：带迁移的真实链路还没确认通过，先跑通再开 F1；跑通后用 --e3 passed:<那次链路的 integration 提交号> 重跑。");
  }
  if (advice.length === 0) advice.push("- 无");
  lines.push(...advice);
  if (view.at === "c5") {
    lines.push("E3 带迁移真实链路：C5 时还没有。本脚本只预判配置断点，地基自身的缺口要靠 E3 用带迁移的真实板块走完整条链路才能发现；" +
      "E 结束重跑时带上 --e3 passed:<提交号>。");
  } else {
    const status = view.e3Info.state === "passed"
      ? "已确认通过，链路提交 " + view.e3Info.sha.slice(0, 12) : "没有确认通过（已记为硬断点）";
    lines.push("E3 带迁移真实链路：" + status + "。本脚本只预判配置断点，地基自身的缺口要靠 E3 真实链路发现。");
  }
  return lines.join("\n");
}

export function scheduleText(args) {
  return render(analyze(args).view);
}

// ---- 命令行 ----

export function loadInputs({ checklist = "docs/intake-checklist.json", modules = "docs/modules.json" } = {}) {
  const read = (file, what) => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch (error) {
      throw new InputError("读不到" + what + " " + file + "（" + (error.code ?? "读取失败") + "）");
    }
  };
  const parse = (text, file, what) => {
    try {
      return JSON.parse(text);
    } catch {
      throw new InputError(what + " " + file + " 不是合法的 JSON");
    }
  };
  const checklistJson = parse(read(checklist, "接入清单"), checklist, "接入清单");
  if (checklistJson === null || typeof checklistJson !== "object" || checklistJson.schema_version !== 2) {
    throw new InputError("清单不是 schema v2，先运行 python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json");
  }
  const modulesJson = parse(read(modules, "板块表"), modules, "板块表");
  let verified;
  try {
    verified = verifyModules(modulesJson?.modules);
  } catch (error) {
    throw new InputError("板块表不合格：" + (error instanceof Error ? error.message : String(error)));
  }
  return { items: checklistJson.items, modules: verified };
}

export function parseArgs(argv) {
  const options = { json: false, e3: "not-run", accept: [] };
  const valued = { "--at": "at", "--e3": "e3", "--accept": "accept", "--checklist": "checklist", "--modules": "modules" };
  for (let i = 0; i < argv.length; i += 1) {
    let name = argv[i];
    let value;
    const eq = name.indexOf("=");
    if (name.startsWith("--") && eq > 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (name === "--json") {
      if (value !== undefined) throw new InputError("--json 不带值");
      options.json = true;
    } else if (Object.hasOwn(valued, name)) {
      if (value === undefined) {
        value = argv[i + 1];
        i += 1;
      }
      if (value === undefined || value === "" || value.startsWith("--")) throw new InputError(name + " 后面要带值");
      options[valued[name]] = value;
    } else {
      throw new InputError("不认识的参数 " + name);
    }
  }
  if (options.at === undefined) throw new InputError("缺 --at，要写 c5、e-end 或 f1-round1");
  if (typeof options.accept === "string") {
    options.accept = options.accept.split(",").map((id) => id.trim()).filter(Boolean);
    if (options.accept.length === 0) throw new InputError("--accept 后面要写板块 ID，多个用逗号隔开");
  }
  return options;
}

// 返回 { code, stdout, stderr }，不直接打印，便于测试。
export function run(argv) {
  try {
    const options = parseArgs(argv);
    const { items, modules } = loadInputs(options);
    const { result, view } = analyze({ items, modules, at: options.at, e3: options.e3, accept: options.accept });
    const stdout = (options.json ? JSON.stringify(result, null, 2) : render(view)) + "\n";
    return { code: result.hard === 0 ? 0 : 1, stdout, stderr: "" };
  } catch (error) {
    // 任何意外都按退出码 2 报：不能让脚本自己的故障冒充"有硬断点"（退出码 1）
    const message = error instanceof InputError ? error.message : "脚本内部错误：" + (error instanceof Error ? error.message : String(error));
    return { code: 2, stdout: "", stderr: message + "\n" + USAGE + "\n" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, stdout, stderr } = run(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
