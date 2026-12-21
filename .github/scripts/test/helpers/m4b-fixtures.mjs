// M4B 的测试夹具：一棵"默认项目文件树"（锁定验收的资产：模块表、计划、变更单、三份 spec、交付开关、登记、名称表冻结副本），
// 加上按路径覆盖的写法。后续任务（2.4a、2.2、2.10b、2.4b）也用它。
// 覆盖表 overrides：{ <相对路径>: <字符串 | null | (旧文本) => 新文本> }：字符串整体替换，null 删除该文件，函数拿到默认文本（没有则为 ""）返回新文本。
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLabelTable, renderFrozen, renderLabels } from "../../../../.ai/bin/gen-labels.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const MODULES = {
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/app/page.tsx", "src/lib/**", "e2e/**"] },
    { id: "checkout", dependsOn: ["foundation"], writablePaths: ["src/features/checkout/**"] },
    { id: "payments", dependsOn: ["foundation"], writablePaths: ["src/features/payments/**"] },
  ],
};

export const PLAN = `# 计划

## 4. 验收标准

- \`foundation:home-health\`【锁定】 首页能打开，标题正确。
- \`checkout:cn-address\`【锁定】 大陆地址分栏填写，缺手机号时提示"请填写手机号"。
- \`payments:reject\`【锁定】 重复的支付回调被拒绝。

## 5. 界面名称表（由地基锁进 e2e/support/labels.ts）

| 键 | 位置 | 角色 | 名称（zh） |
|---|---|---|---|
| checkout.submit | 结算页 | button | 提交订单 |
| checkout.cnAddress.recipient | 结算页 | textbox | 收货人 |

## 6. 其他

没有别的了。
`;

export const CHANGES = `# changes.md：需求变更单

## 变更单

### CR-004：加一项功能

- 提出者与日期：你，2026-01-01
- 批准（你，日期）：2026-01-02
- 状态：已批准

### CR-005：改一个规则

- 提出者与日期：你，2026-01-03
- 批准（你，日期）：
- 状态：待批准
`;

// 默认的 docs/wiring.md：没有跨板块依赖（接线表只有表头），服务端契约四类各一行，证明用例都是 foundation:home-health。
export const WIRING_LINK_HEADER = "| 编号 | 提供者 | 消费者 | 消费者用例 | 入口 | 测试身份 | 最小合成输入 | 持久化结果 | 拒绝或清理结果 | 占位实现 | 证明用例 |";
export const WIRING_SERVER_HEADER = "| 编号 | 类别 | 服务端入口或授权 | 调用身份与凭据来源 | 允许时 | 拒绝时 | 清理后 | 证明用例 |";
export const serverRow = (id, kind, proof = "foundation:home-health") =>
  `| ${id} | ${kind} | /api/foundation/${id.toLowerCase()} | 测试身份，凭据 E2E_SECRET（e2e 工作流与预览同名） | 200 | 401 | 干净 | ${proof} |`;
export const linkRow = (id, provider, consumers, consumerCases, entry, proof, placeholder = "无：上游交付后放行") =>
  `| ${id} | ${provider} | ${consumers} | ${consumerCases} | ${entry} | buyer | 合成输入 | 写入订单 | 越权被拒 | ${placeholder} | ${proof} |`;
export function wiringText({ links = [], server = [serverRow("S-01", "夹具授权"), serverRow("S-02", "清理"), serverRow("S-03", "删除授权"), serverRow("S-04", "表读写")], serverNA = null } = {}) {
  const sep = (header) => "|" + header.split("|").slice(1, -1).map(() => "---").join("|") + "|";
  const parts = ["# 接线表与服务端契约", "", "## 跨板块接线", "", WIRING_LINK_HEADER, sep(WIRING_LINK_HEADER), ...links, "", "## 服务端契约", ""];
  if (serverNA) parts.push(serverNA);
  else parts.push(WIRING_SERVER_HEADER, sep(WIRING_SERVER_HEADER), ...server);
  return parts.join("\n") + "\n";
}

export function specText(moduleId, id, title, { delivered = true } = {}) {
  return `import { expect, test } from "@playwright/test";
${delivered ? 'import { skipUnlessDelivered } from "../support/delivered";\n' : ""}${delivered ? `\nskipUnlessDelivered("${moduleId}");\n` : ""}
test("${id} ${title}", async ({ page }) => {
  await page.goto("/${moduleId === "foundation" ? "" : moduleId}");
  await page.getByRole("textbox", { name: "收货人" }).fill("张三");
  await expect(page.getByRole("alert")).toHaveText("请填写手机号");
});
`;
}

const registryCase = (id, module) => ({
  id,
  module,
  intent: "plan",
  contracts: [],
  routes: [],
  verified: { state: "unverified", at: null, by: null, evidence: null },
});

export const REGISTRY_OBJECT = {
  version: 1,
  viewports: ["desktop", "mobile"],
  cases: [
    registryCase("foundation:home-health", "foundation"),
    registryCase("checkout:cn-address", "checkout"),
    registryCase("payments:reject", "payments"),
  ],
};

export const json = (value) => JSON.stringify(value, null, 2) + "\n";

export function defaultFiles() {
  const parsed = parseLabelTable(PLAN);
  return {
    "docs/modules.json": json(MODULES),
    "docs/plan.md": PLAN,
    "docs/changes.md": CHANGES,
    "e2e/acceptance/foundation.spec.ts": specText("foundation", "foundation:home-health", "首页健康"),
    "e2e/acceptance/checkout.spec.ts": specText("checkout", "checkout:cn-address", "大陆地址分栏填写"),
    "e2e/acceptance/payments.spec.ts": specText("payments", "payments:reject", "重复回调被拒"),
    "e2e/acceptance/delivered/foundation.json": '{"delivered": true}\n',
    "e2e/acceptance/delivered/checkout.json": '{"delivered": false}\n',
    "e2e/acceptance/delivered/payments.json": '{"delivered": false}\n',
    "docs/wiring.md": wiringText(),
    "e2e/support/required-tests.json": json(REGISTRY_OBJECT),
    "e2e/support/labels.md": renderFrozen(parsed),
    "e2e/support/labels.ts": renderLabels(parsed),
    ".github/protected-paths.txt": readFileSync(join(here, "../../../protected-paths.txt"), "utf8"),
  };
}

// 默认文件树按 overrides 调整后的最终路径到文本映射。
export function projectFiles(overrides = {}) {
  const files = defaultFiles();
  for (const [path, value] of Object.entries(overrides)) {
    if (value === null) delete files[path];
    else if (typeof value === "function") files[path] = value(files[path] ?? "");
    else files[path] = value;
  }
  return files;
}

// 写进目录，返回 { dir, files }。
export function writeProject(dir, overrides = {}) {
  const files = projectFiles(overrides);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return { dir, files };
}

// 只含与默认文件树不同的路径（供 fake-repo 的 commit 用）：改动与新增取新文本，删除取 null。
export function delta(overrides = {}) {
  const base = defaultFiles();
  const final = projectFiles(overrides);
  const out = {};
  for (const path of new Set([...Object.keys(base), ...Object.keys(final)])) {
    if (!(path in final)) out[path] = null;
    else if (base[path] !== final[path]) out[path] = final[path];
  }
  return out;
}

// 登记文件的覆盖写法：mutate 拿到解析后的对象，原地改或返回新对象。
export function editRegistry(mutate) {
  return (old) => {
    const value = JSON.parse(old);
    return json(mutate(value) ?? value);
  };
}

// 把文件映射整理成 checkRecords 的输入。
export function checkInput(files, extra = {}) {
  const specs = {};
  for (const [path, text] of Object.entries(files)) {
    if (/^e2e\/acceptance\/.+\.spec\.ts$/.test(path)) specs[path] = text;
  }
  return {
    records: files["e2e/support/required-tests.json"] ?? null,
    specs,
    modules: JSON.parse(files["docs/modules.json"]).modules,
    planText: files["docs/plan.md"] ?? null,
    changesText: files["docs/changes.md"] ?? null,
    trustedChangesText: undefined,
    wiringText: files["docs/wiring.md"] ?? null,
    ...extra,
  };
}
