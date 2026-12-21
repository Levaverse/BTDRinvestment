// 子进程入口：为 shape-table.mjs 的第 N 行造假世界，跑完四个消费方，把原始结果以一行 JSON 打到标准输出。
// consumers-agree-cases.mjs 并行起多个这样的子进程（每次 git 子进程在 Windows 上要约 0.1 秒，一行要几十个）。
import { shapeRows } from "./shape-table.mjs";
import {
  buildWorld, disposeShapeWorlds, guardCandidates, runGuard, runPreviewEvidence, runRehearsal, runReleaseChain,
} from "./shape-world.mjs";

const index = Number(process.argv[2]);
const row = shapeRows[index];
const world = buildWorld(row, index + "-" + process.pid);
// 每个消费方各自试：某一个抛了意外的错，只让那一列报"崩了"，其余列照常给结果。
const attempt = (fn) => {
  try {
    return fn();
  } catch (error) {
    return { crashed: String(error.stack ?? error.message).split("\n").slice(0, 3).join(" | ") };
  }
};

try {
  const out = { name: row.name, syncSource: world.syncSource };
  if (row.expect.guard !== null) out.guard = attempt(() => runGuard(world));
  if (row.expect.preview !== null) {
    out.candidates = attempt(() => guardCandidates(world));
    out.preview = attempt(() => runPreviewEvidence(world));
  }
  out.release = attempt(() => {
    const release = runReleaseChain(world);
    return release.ok
      ? { ok: true, last: { ...release.releases.at(-1), isMerge: release.releases.at(-1).sha === world.merge } }
      : { ok: false, message: release.message };
  });
  if (row.expect.rehearsal !== null) {
    out.rehearsal = attempt(() => {
      const rehearsal = runRehearsal(world);
      return { state: rehearsal.state, summary: rehearsal.summary, lines: rehearsal.lines };
    });
  }
  process.stdout.write(JSON.stringify(out) + "\n");
} finally {
  disposeShapeWorlds();
}
