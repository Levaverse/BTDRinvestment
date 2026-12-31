// 手册与工作流的档位口径一致（2.3a 阶段 4 修复 1，审查发现 10、11）：模板手册 workflow-manual.md 里关于合并方式、生产迁移的环境与触发者的说法，
// 不得与 main-lock 的合并方式、migrate.yml 的环境名与复核步骤互相矛盾。只查几条容易漂移的事实，不是全文校对（关键词搜索抓不到的矛盾，由这里按事实逐条查）。
// 云端块与本地块都要查：先去掉执行器标记行，两个块的文字都在。
// 修复 2（第二轮审查中 10）：另外把模板复制一份，真的运行 set-executor（cloud、local 各一次），在实际定型的两份 docs/workflow-manual.md 上断言——
// 去掉标记的原模板两边的字都在，看不出"定型之后某个执行器那份少了或多了什么"。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setExecutor } from "../../../.ai/bin/set-executor.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { templateOnly } from "./helpers/template-only.mjs";

// 整份只在模板仓库里跑：查的是云端、本地两版都在的模板原件，还要把模板复制一份再定型；定型后的项目里两版只剩一版，跳过。

const manual = templateOnly ? "" : readFileSync(new URL("../../../docs/workflow-manual.md", import.meta.url), "utf8");
const lines = manual.split("\n").filter((line) => !/^<!--@\/?(?:cloud|local)-->$/.test(line.trim()));
const workflow = readFileSync(new URL("../../workflows/migrate.yml", import.meta.url), "utf8");

const withText = (text) => lines.filter((line) => line.includes(text));

describe("main-lock 的合并方式按档位：标准、高保障档只允许 merge commit，极简档只允许 squash", { skip: templateOnly }, () => {
  const mentions = withText("只允许 merge commit");
  test("手册里这句话出现在 B.6 的云端与本地两处（main-lock 的含义）", () => assert.equal(mentions.length, 2, mentions.join("\n")));
  test("每一处都同时写明：极简档没有发布 PR、板块直接进 main、只允许 squash；调档时同步改", () => {
    for (const line of mentions) {
      assert.ok(line.includes("极简档没有发布 PR，板块直接进 `main`，只允许 squash"), line);
      assert.ok(line.includes("调档时要同步改这一项"), line);
    }
  });
  test("越过名单按档位：不再把发布 PR 说成极简档也有", () => {
    for (const line of withText("越过名单按档位")) assert.ok(!/极简、标准档[^。]*和发布 PR；/.test(line), line);
    assert.ok(withText("极简档没有发布 PR，板块直接 squash 进 `main`").length >= 1);
  });
});

describe("越过名单只约束越过方式（审查发现 2：已知风险，设计不变，写进手册）", { skip: templateOnly }, () => {
  test("云端与本地的越过名单条目都写明：不保证经过合并入口、凭据只放在受信的合并执行器（本地：需要上限要独立身份）", () => {
    const entries = lines.filter((line) => line.includes("名单只约束\"怎么越过\""));
    assert.equal(entries.length, 2, entries.join("\n"));
    assert.ok(entries.some((line) => line.includes("只放在受信的合并执行器里")));
    assert.ok(entries.some((line) => line.includes("无法对 AI 单独执行\"机器账号上限\"") && line.includes("单独的 GitHub 身份")));
    for (const line of entries) assert.ok(line.includes("已知并有意保留的取舍"), line);
  });
});

describe("生产迁移：环境名、触发者、上限与复核", { skip: templateOnly }, () => {
  const environments = [...workflow.matchAll(/environment: (.+)/g)].map((match) => match[1]);
  test("migrate.yml 的环境名：production 用 prod-db-admin，bootstrap-test 用 db-admin", () => {
    assert.equal(environments.length, 1);
    assert.match(environments[0], /inputs\.mode == 'production' && 'prod-db-admin' \|\| 'db-admin'/);
  });
  const paragraph = lines.find((line) => line.startsWith("**`.github/workflows/migrate.yml`**"));
  test("B.5 的 migrate.yml 段落：两个环境、按档位的触发者、按账本算的上限、写入前的复核、读不出档位一律拒绝", () => {
    assert.ok(paragraph, "找不到 B.5 的 migrate.yml 段落");
    for (const text of ["`prod-db-admin`", "`db-admin`", "`bootstrap-test`", "`production`", "`prodMigrationMaxFiles`", "`MACHINE_GITHUB_LOGIN`", "账本还没应用的文件", "production-recheck", "高保障档不接受机器账号"]) {
      assert.ok(paragraph.includes(text), "缺：" + text);
    }
    assert.ok(/docs\/tier\.md` 读不出（缺失、损坏）或取不到 `main` 一律拒绝/.test(paragraph));
    assert.ok(!paragraph.includes("由维护者手动启动"), "不再写成只有维护者能启动");
  });
  test("手册里凡是把生产迁移说成\"由你手动触发\"的地方，都带着按档位的说明（F2 一行、B.5）", () => {
    const f2 = lines.find((line) => line.startsWith("| 要改数据库结构 |"));
    assert.ok(f2.includes("生产库迁移按档位"), f2);
    assert.ok(f2.includes("高保障档一律由你触发") && f2.includes("`prod-db-admin`"));
    assert.ok(!f2.includes("本版由你从 `main` 手动触发"));
  });
  test("B.6 有 prod-db-admin 的条目，并指向 D2 第 4 步的建立步骤（M2 5.4 之后）；B.5 的表格行与 B.7 的凭据说明用 prod-db-admin", () => {
    assert.ok(withText("**`db-admin` 与 `prod-db-admin` Environment**").length === 1);
    assert.ok(withText("建立步骤（含要不要设必需审批人）见 D2 第 4 步").length === 1);
    assert.ok(withText("建好环境 `prod-db-admin`").length === 2, "D2 的云端块、本地块各一条建立步骤");
    for (const line of withText("| `migrate.yml` |")) assert.ok(line.includes("`prod-db-admin`") && line.includes("生产迁移"), line);
    assert.ok(withText("生产迁移只在允许 `main` 的 `prod-db-admin` Environment").length === 1);
  });
});

describe("尚未接入的能力有明说，合并竞态的边界有明说", { skip: templateOnly }, () => {
  const paragraph = lines.find((line) => line.startsWith("**按档位合并**"));
  test("按档位合并一段：列出要由 M2、M6 接入的能力，包括极简档生产迁移要的 PR 头 e2e", () => {
    assert.ok(paragraph);
    for (const text of ["`docs/tier.md` 与授权文件（M2）", "`merge-pr.sh`", "`independent-review.yml`（M6）", "`prod-db-admin` Environment", "普通 `main` PR 的头上没有这条证据"]) {
      assert.ok(paragraph.includes(text), "缺：" + text);
    }
  });
  test("合并动作与目标的竞态由合并执行器负责：sha 钉头、合并前核对目标、合并后 --post-merge；merge-pr.sh 已做到钉头钉目标、串行、发请求前最后读一次目标", () => {
    for (const text of ["合并动作与目标的竞态由合并执行器负责", "`sha=<head>` 钉住头", "--post-merge --pr <编号> --expect-target <target>", "都用 `--expect-head`、`--expect-target` 钉住头和目标",
      "都经 `claim.mjs lock-merge` 串行", "发出合并请求之前最后读一次目标"]) {
      assert.ok(paragraph.includes(text), "缺：" + text);
    }
    assert.ok(!paragraph.includes("只有 `--post-merge` 的事后告警"), "merge-pr.sh 已经进模板，这句过时了");
  });
  test("G2：旧绿灯的处理写明\"关闭再重新打开\"、证据文件记 base 与 target 两个值", () => {
    const g2 = lines.find((line) => line.includes("发布前先确认 PR 上的 `release-preview` 显示 `release`"));
    assert.ok(g2);
    assert.ok(g2.includes("关闭再重新打开这个 PR") && g2.includes("`base` 是事件发生时的 `main` 头，`target` 是这次真正对着判定的 `main` 头"));
    // 第三轮审查高 1、2：合并入口读证据文件内容；旧版工作流重跑的运行要关闭重开；发布 PR 不得带 docs/tier.md 与授权文件。
    for (const text of ["要求 `head`、`pullRequest`、`target` 与它此刻判定的头、PR 编号、`main` 头逐项相同", "缺 `target`（旧版工作流写的）", "修复前发起、之后又在 Actions 里\"重跑\"的旧版 guard 运行", "这类运行要**关闭再重新打开这个 PR**",
      "发布 PR 的差异里若出现 `docs/tier.md` 或 `docs/ops/authorizations.md`，合并入口一律拒绝（`maintainer-config-mixed`）"]) {
      assert.ok(g2.includes(text), "缺：" + text);
    }
  });
});

// ───────── 实际定型的两份手册 ─────────

const templateRoot = fileURLToPath(new URL("../../../", import.meta.url));
const finalDirs = [];
after(() => finalDirs.forEach(removeFixtureDir));
function finalized(executor) {
  const dir = makeFixtureDir("mt-final-" + executor);
  finalDirs.push(dir);
  // 不能排除 test 目录：执行器清单（cloud_only）登记了 .github/scripts/test/ 下的测试文件，set-executor 找不到会报"清单里的文件不存在"。
  cpSync(templateRoot, dir, { recursive: true, filter: (source) => !/[\\/]node_modules$/.test(source) });
  // 定型从导入提交里取模板原件：和手册 B1 路 B 一样先提交模板原样。
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "chore: import template"]]) {
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "core.autocrlf=false", ...args], { cwd: dir });
  }
  setExecutor(dir, executor);
  const text = readFileSync(join(dir, "docs", "workflow-manual.md"), "utf8");
  assert.ok(!/<!--@\/?(?:cloud|local|unset)-->/.test(text), executor + "：定型之后不应留下执行器标记");
  return text.split("\n");
}
const manuals = templateOnly ? { cloud: [], local: [] } : { cloud: finalized("cloud"), local: finalized("local") };
const paragraphOf = (docLines, start) => docLines.find((line) => line.startsWith(start));

for (const executor of ["cloud", "local"]) {
  describe("实际定型的 " + executor + " 手册（set-executor " + executor + "）", { skip: templateOnly }, () => {
    const docLines = manuals[executor];
    test("B.5 批准记录：按档位列出签发顺序与参数——标准、高保障档合并前签发（标准档机器账号合并的加 --review），极简档先 squash、再 --review --merged <S>、再追加", () => {
      const record = paragraphOf(docLines, "其余地基修订（改别的文件，或迁移和类型一起改）");
      assert.ok(record, "找不到批准记录段");
      for (const text of [
        "按档位签发", "`approval/pr-<编号>`", "**标准、高保障档**", "修订 PR 还打开、合并之前签发", "`node .github/scripts/release-preview.mjs --pr <编号> --print-approval`", "标准档由机器账号合并的修订加 `--review`", "高保障档由你签发，不加",
        "记录先合入 `main`，然后才合并修订 PR", "**极简档**", "顺序相反：先 squash 合并修订 PR", "release-preview.mjs --pr <编号> --print-approval --review --merged <S>`", "必须带 `--review`", "追加之前发布链认不出 S",
      ]) assert.ok(record.includes(text), "缺：" + text);
      const recovery = paragraphOf(docLines, "**发布链报认不出的合并时怎么办**");
      assert.ok(recovery.includes("--print-approval --merged <该合并提交 SHA>`（极简档与标准档由机器账号合并的修订再加 `--review`）"), recovery);
    });
    test("B.7 的两个执行器段落统一：数据库管理凭据由 db-admin（测试库）或 prod-db-admin（生产库）的可信 job 取得；不再有只提 db-admin 的旧句", () => {
      const sentences = docLines.filter((line) => line.includes("数据库管理凭据只由"));
      assert.equal(sentences.length, 1, executor + "：B.7 的这一句只应有一处");
      assert.ok(sentences[0].includes("`environment: db-admin`（测试库）或 `environment: prod-db-admin`（生产库）的可信 job 取得"), sentences[0]);
      assert.ok(!docLines.some((line) => line.includes("只由 `main` 上声明 `environment: db-admin` 的可信 job 取得")), "旧句仍在");
    });
    test("B.5 migrate.yml 段落：两道上限各自的口径、清单绑定档位、残留窗口、私有仓库的只读令牌、重跑被初验拒绝的行为、处置旧版运行的指引", () => {
      const paragraph = paragraphOf(docLines, "**`.github/workflows/migrate.yml`**");
      for (const text of [
        "**生产有两道上限，口径不同**", "这个 PR 相对合并前的目标**新增**了几份迁移文件", "已验证清单里账本还没应用的文件", "两道都要过", "重跑会在初验就被拒绝", "由你（维护者）触发，不比数量",
        "**核验过的清单绑定核验时的档位**", "`verified-context.json`", "要重新触发这次生产迁移，让同一个迁移目标（提交号和 PR 编号）按新档位重新核验", "残留窗口：复核在迁移器拿数据库事务锁之前运行",
        "`github.token`（只读，`contents: read`）", "`persist-credentials: false`", "复核后立即清掉", "`bootstrap-test` 是维护者专用入口",
        "旧版运行（修复之前启动的，包括日后对它们的\"重新运行\"", "B.6\"调档与升级时处置旧版生产运行\"",
      ]) assert.ok(paragraph.includes(text), "缺：" + text);
    });
    test("B.6 有\"调档与升级时处置旧版生产运行\"：先停用旧运行的凭据、再处置排队/已批准/可能重跑的旧版运行、最后启用新版；验收要求交给 M2、M6", () => {
      const bullets = docLines.filter((line) => line.startsWith("- **调档与升级时处置旧版生产运行**"));
      assert.equal(bullets.length, 1);
      const [bullet] = bullets;
      for (const text of ["① 先停用旧运行能拿到的生产凭据", "② 处置旧版运行", "在 Actions 里取消", "等它结束", "一律视为作废、不要重跑", "绕过新版复核", "③ 确认新版 `migrate.yml` 已经在 `main` 上", "再把凭据放回 `prod-db-admin`",
        "从旧版本发起的重跑拿不到可用的生产凭据", "M2、M6"]) assert.ok(bullet.includes(text), "缺：" + text);
      assert.ok(docLines.indexOf(bullet) < docLines.findIndex((line) => line.startsWith("- **GitHub Secrets**")), "放在 Environment 条目附近");
    });
    test("按档位合并一段：写明合并接口约束不了目标的已知限制（窗口之内只能事后告警）与测试覆盖范围，不再要求做不到的验收", () => {
      const paragraph = paragraphOf(docLines, "**按档位合并**");
      for (const text of ["**已知限制**", "合并请求本身约束不了目标", "不经这把锁写目标分支的人", "入口只能靠 `--post-merge` 事后告警并通知", "窗口之前的移动", "`--post-merge` 没有 `--expect-target` 是用法错误"]) {
        assert.ok(paragraph.includes(text), "缺：" + text);
      }
      assert.ok(!paragraph.includes("断言没有合并发生"), "做不到的验收（合并接口之后才发生的移动）不再写成要求");
    });
  });
}

describe("实际定型的两份手册：只有各自执行器的段落（对照）", { skip: templateOnly }, () => {
  test("本地手册有\"本地共用你的账号\"的说明、云端没有；云端有机器账号令牌行、本地没有", () => {
    assert.ok(manuals.local.some((line) => line.includes("本地共用你的账号时，生产迁移也无法对 AI 单独执行")));
    assert.ok(!manuals.cloud.some((line) => line.includes("本地共用你的账号时，生产迁移也无法对 AI 单独执行")));
    assert.ok(manuals.cloud.some((line) => line.includes("GitHub 机器账号经典令牌")));
    assert.ok(!manuals.local.some((line) => line.includes("GitHub 机器账号经典令牌")));
  });
});
