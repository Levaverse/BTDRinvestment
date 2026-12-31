// 预览槽位的手册文字（M5 3.2 第 4 步）：B.4（应用侧规格）、B.5（三个工作流与三种状态）、B.6（开启步骤）、3.5.5（两个冒烟项）、3.6 容量表一行，
// 在云端与本地两个定型视图里都在、各只出现一次，并且与代码里的常量对得上（状态名、锁的键、建库脚本路径、定时表达式）。
// 视图按执行器标记行（<!--@cloud-->、<!--@local-->）过滤得到，与 set-executor.mjs 定型后的结果等价；不读定型副本。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { CAPACITY_CONTEXT, REAP_CONTEXT, SCHEMA_CONTEXT } from "../preview-slots-entry.mjs";
import { DEFAULT_CONFIG, EXHAUSTED_MESSAGE } from "../preview-slots.mjs";
import { slotLockKey } from "../preview-slots-db.mjs";
import { templateOnly } from "./helpers/template-only.mjs";

const manual = readFileSync(new URL("../../../docs/workflow-manual.md", import.meta.url), "utf8");
const reapWorkflow = readFileSync(new URL("../../workflows/preview-slots-reap.yml", import.meta.url), "utf8");

// 保留共用行与所选执行器的块里的行，去掉标记行本身。
function view(keep) {
  const out = [];
  let inside = null;
  for (const line of manual.split("\n")) {
    const open = /^<!--@(cloud|local)-->$/.exec(line.trim());
    if (open) { inside = open[1]; continue; }
    if (/^<!--@\/(cloud|local)-->$/.test(line.trim())) { inside = null; continue; }
    if (inside === null || inside === keep) out.push(line);
  }
  return out.join("\n");
}
const views = { cloud: view("cloud"), local: view("local") };

function between(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, "找不到：" + start);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, "找不到结尾：" + end);
  return text.slice(from, to);
}

for (const [name, text] of Object.entries(views)) {
  describe("手册（" + name + " 视图）：预览 schema 槽位", () => {
    test("B.4：应用侧三条（连接选择、绑定槽位、健康检查）与隔离限制；锁的键与数据库层同一写法", () => {
      const b4 = between(text, "### B.4 验收测试（Playwright）", "### B.5 CI 工作流");
      assert.equal(b4.split("- **预览 schema 槽位（可选，默认关闭）**").length - 1, 1);
      for (const part of [
        "`PREVIEW_SCHEMA_MODE=slots`", "`PREVIEW_SLOT_DATABASE_URL`", "`VERCEL_GIT_COMMIT_REF` 不是 `integration`", "不要把 Preview 的 `DATABASE_URL` 整体换掉",
        "select pg_advisory_xact_lock_shared(hashtextextended('preview-slot:' || <槽位名>, 0))", "同一个事务里", "`state = 'ready'`", "`set local search_path to <槽位名>, pg_catalog`", "不得**回落到共享测试库",
        "`previewSchemaMode`", "`slot`", "`generation`", "`sharedDatabaseVars`", "只在 `integration` 分支的部署里存在", "PR 预览里这两个变量必须未设", "绕开 `preview_web` 的 schema 隔离", "不是数据库级的安全边界", "没有任何权限", "`stage-0`（目标 `main`）和 `integration` 的部署不领槽位",
      ]) assert.ok(b4.includes(part), part);
      assert.equal(slotLockKey("<槽位名>"), "preview-slot:<槽位名>", "手册写的锁键前缀与 rebuildSlot、wipeSlot 用的一致");
    });
    test("B.5：三个工作流与三种状态的含义，状态名与入口里的常量一致；定时表达式与工作流文件一致", () => {
      const b5 = between(text, "### B.5 CI 工作流", "### B.6 ");
      const paragraph = between(b5, "**预览 schema 槽位（可选，默认关闭；开关是仓库变量", "**`.github/workflows/db-advisors.yml`**");
      for (const part of ["`preview-slots-request.yml`", "`preview-slots-apply.yml`", "`preview-slots-reap.yml`", "`slot-request`", "连库之前先核验", "数据库一次都不碰", "`failure`", "`error`", "`released`", "最新", "`event=schedule`", "`event=workflow_dispatch`"]) {
        assert.ok(paragraph.includes(part), part);
      }
      for (const part of ["中断的建槽也会被接上", "超过 " + DEFAULT_CONFIG.buildMinutes + " 分钟还是 `building`", "换新一代", "`building slot=<编号> retry`", "代际核对挡住"]) assert.ok(paragraph.includes(part), part);
      for (const context of [SCHEMA_CONTEXT, REAP_CONTEXT, CAPACITY_CONTEXT]) assert.ok(paragraph.includes("`" + context + "`"), context);
      assert.ok(paragraph.includes("`" + EXHAUSTED_MESSAGE + "`"));
      const cron = /cron: '([^']+)'/.exec(reapWorkflow)?.[1];
      assert.ok(cron && paragraph.includes("`" + cron + "`"), "手册里的定时表达式要与 preview-slots-reap.yml 相同：" + cron);
    });
    test("B.6：开启步骤（建库脚本路径存在、密码交互设置、两个连接串放对地方、开启前验证、两边变量一致、关闭办法）", () => {
      const b6 = between(text, "### B.6 GitHub 与 Vercel 设置", "### B.7 ");
      const bullet = between(b6, "- **预览 schema 槽位（可选，默认关闭；E2 之后", "**受信任工作流的试飞");
      for (const part of [
        "守卫、审查、合并之前", "`preview_migrator`", "psql \"<管理员连接串>\" -v slots=<N> -f .github/scripts/preview-slots-admin.sql", "\\password preview_migrator", "\\password preview_web",
        "不要用 Neon 控制台的 Roles 页", "`PREVIEW_MIGRATOR_DATABASE_URL`", "`db-admin`", "必需审批人", "`PREVIEW_SLOT_DATABASE_URL`", "**池化**", "**Preview**", "NEXT_PUBLIC_",
        "preview_web | f | t", "`previewSchemaMode` 为 `slots`", "取值不一致时",
        "先收窄共享测试库凭据，再加槽位变量", "**只给 `integration` 分支**的分支级变量", "`sharedDatabaseVars` 必须是 `[]`", "把 `DATABASE_URL`、`WORKER_DATABASE_URL` 改回对全部预览分支生效", "删仓库变量 `PREVIEW_SCHEMA_MODE`", "高保障档告警阈值再加\"已用 90%\"",
      ]) assert.ok(bullet.includes(part), part);
      assert.ok(existsSync(new URL("../preview-slots-admin.sql", import.meta.url)), "手册里的建库脚本在模板里");
      assert.ok(b6.includes("开启预览 schema 槽位后再加 `PREVIEW_MIGRATOR_DATABASE_URL`"), "db-admin 一条也提到它");
    });
    test("B.6 第 5 步：密码轮换不会关闭已认证会话，必须先清退旧会话和连接池客户端（pg_terminate_backend 或重启重新部署），确认断开后再验证旧连接串认证失败，然后才开启建槽", () => {
      const b6 = between(text, "### B.6 GitHub 与 Vercel 设置", "### B.7 ");
      const step5 = between(b6, "  5. **先验证凭据隔离**", "  6. **用受控 PR 开启建槽并验证**");
      const order = ["密码轮换不会关闭已经认证的会话", "pg_terminate_backend", "usename in ('test_web', 'test_worker')", "重启或重新部署所有仍持有旧连接串的应用和连接池", "确认旧会话已断开", "旧连接串已经连不上", "应当认证失败", "开启建槽"];
      let at = step5.indexOf("重设 `test_web`");
      assert.notEqual(at, -1, "第 5 步先重设两个角色的密码");
      for (const part of order) {
        const found = step5.indexOf(part, at);
        assert.notEqual(found, -1, "第 5 步缺少或顺序不对：" + part);
        at = found;
      }
    });
    test("B.7：共享测试库的两个凭据在 Vercel Preview 一栏只给 integration 分支，范围一段写明唯一例外；PREVIEW_SLOT_DATABASE_URL 才是 PR 预览的数据库变量", () => {
      const b7 = between(text, "### B.7 密钥分层", "### B.8 ");
      const rows = b7.split("\n").filter((line) => /^\| (数据库应用连接串 `DATABASE_URL`|后台任务连接串 `WORKER_DATABASE_URL`)/.test(line));
      assert.equal(rows.length, 2);
      for (const row of rows) {
        const preview = row.split("|")[4];
        assert.ok(preview.includes("开启预览 schema 槽位后") && preview.includes("`integration` 分支"), row);
      }
      assert.ok(rows[0].split("|")[4].includes("PR 预览不设"));
      const scope = between(b7, "**Vercel Preview 变量的范围**", "**先验隔离，再放真值。**");
      for (const part of ["唯一例外", "`DATABASE_URL`、`WORKER_DATABASE_URL` 改成只给 `integration` 分支", "PR 预览只有 `PREVIEW_SLOT_DATABASE_URL`", "能直接读到共享测试库的凭据"]) assert.ok(scope.includes(part), part);
      const slotRow = b7.split("\n").find((line) => line.startsWith("| 预览槽位连接串 `PREVIEW_SLOT_DATABASE_URL`"));
      assert.ok(slotRow && slotRow.includes("只在 Preview，仅服务端"));
    });
    test("3.5.5：冒烟项只出现一次，紧跟在\"集成测试和依赖\"之后，写明连推 3 次占用不超过 2 与手动触发回收", () => {
      const lines = text.split("\n");
      const rows = lines.flatMap((line, index) => (line.startsWith("| 预览槽位（开启") ? [index] : []));
      assert.equal(rows.length, 1);
      assert.ok(lines[rows[0] - 1].startsWith("| 集成测试和依赖 |"));
      for (const part of ["连推 3 次", "不超过 2", "`preview slots reap`", "`preview-slots-reap` 状态", "`event=workflow_dispatch`"]) assert.ok(lines[rows[0]].includes(part), part);
      assert.equal(lines[rows[0]].split("|").length - 2, 3, "三列");
    });
    test("3.6 容量表：preview-slots 一行八列，写槽位数初值（云端 10、本地 6）、单位消耗、告警阈值只有 75%、超限后行为带容量事件", () => {
      const line = text.split("\n").find((entry) => entry.startsWith("| `preview-slots` 预览 schema 槽位 |"));
      assert.ok(line);
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
      assert.equal(cells.length, 8);
      assert.ok(cells[1].includes("初值云端 10 个、本地 6 个") && cells[1].includes("不适用"));
      assert.ok(cells[2].includes("同一 PR 至多 2 个") && cells[2].includes("另留 2 个给维护"));
      assert.equal(cells[4], "已用 75%");
      assert.ok(cells[5].includes("No free preview schema slot") && cells[5].includes("`preview-slots-capacity`"));
      assert.ok(cells[6].includes("preview-slots-admin.sql"));
    });
  });
}

describe("清单样例：database 一项的说明", () => {
  for (const file of ["../../../docs/intake-checklist.sample.json", "../../../.ai/variants/local/docs/intake-checklist.sample.json"]) {
    // .ai/variants/ 下的整文件变体定型时删掉（用完放进原件包），只在模板仓库里查
    const skip = file.includes("/.ai/variants/") ? templateOnly : false;
    test(file.replace(/^(\.\.\/)+/, "") + "：写明开启槽位后共享测试库的两个凭据只配给 integration 分支，PR 预览用 PREVIEW_SLOT_DATABASE_URL", { skip }, () => {
      const item = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")).items.find(({ id }) => id === "database");
      assert.ok(item, "有 database 一项");
      for (const part of ["开启预览 schema 槽位后", "只配给 integration 分支", "PR 预览不设", "PREVIEW_SLOT_DATABASE_URL"]) assert.ok(item.notes.includes(part), part);
    });
  }
});

describe("两个视图之间", { skip: templateOnly }, () => {
  test("槽位的说明都在共用行里（两个视图逐字相同），只有 3.5.5 的冒烟项在各自的块里重复一份", () => {
    const strip = (text) => text.split("\n").filter((line) => !line.startsWith("| 预览槽位（开启")).join("\n");
    const pick = (text) => between(text, "### B.4 验收测试（Playwright）", "### B.5 CI 工作流").split("\n").filter((line) => line.includes("预览 schema 槽位") || /^ {2}[123]\. \*\*/.test(line)).join("\n");
    assert.equal(pick(strip(views.cloud)), pick(strip(views.local)));
    assert.ok(manual.split("\n").filter((line) => line.startsWith("| 预览槽位（开启")).length === 2, "模板里是云端块与本地块各一行");
  });
});
