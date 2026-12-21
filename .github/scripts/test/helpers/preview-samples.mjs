// preview-evidence 的测试样例：一份合规的 Preview 部署与状态，以及逐条改坏的样例。
// text 是改动前 validate() 抛出的英文原句（照抄 preview-evidence.mjs），null 表示该样例只有 validateDeployment 才会拒绝。

export const SHA = "a".repeat(40);
export const GOOD_URL = "https://shop-abc123xyz-acme-team.vercel.app";

export const CONFIG_TEXT = "Configure the tested Vercel project, actor, environment and immutable deployment domain.";
export const ACTOR_TEXT = "Expected a successful deployment from the configured Vercel actor.";
export const PROJECT_TEXT = "Expected the configured Vercel project or its native deployment status.";
export const URL_TEXT = "Use the exact HTTPS URL from the tested deployment record.";
export const ALIAS_TEXT = "Use the immutable Vercel deployment URL instead of a branch alias.";
export const PRODUCTION_TEXT = "Reject the configured production origin.";

export const goodConfig = (patch = {}) => ({
  projectId: "prj_abc123",
  env: "Preview",
  actorId: "12345",
  slug: "shop",
  suffix: "acme-team.vercel.app",
  productionOrigin: "https://shop.example.com",
  ...patch,
});

export const goodDeployment = (patch = {}) => ({
  id: 11,
  sha: SHA,
  ref: "module/storefront",
  environment: "Preview",
  production_environment: false,
  creator: { id: 12345 },
  payload: { projectId: "prj_abc123" },
  ...patch,
});

export const goodStatus = (patch = {}) => ({
  id: 21,
  state: "success",
  creator: { id: 12345 },
  environment_url: GOOD_URL,
  target_url: GOOD_URL,
  log_url: GOOD_URL,
  ...patch,
});

// 合规样例：{ name, deployment, status, cfg }（都是对合规值的补丁）
export const accepted = [
  { name: "合规的 Preview 部署" },
  { name: "环境地址带结尾斜杠", status: { environment_url: GOOD_URL + "/" } },
  { name: "payload 是 JSON 字符串", deployment: { payload: '{"projectId":"prj_abc123"}' } },
  { name: "payload 里是 project.id", deployment: { payload: { project: { id: "prj_abc123" } } } },
  {
    name: "原生部署记录：没有项目号，ref 等于 sha，三个地址一致",
    deployment: { payload: undefined, ref: SHA },
  },
  { name: "没配置生产域名", cfg: { productionOrigin: undefined } },
  { name: "生产域名与部署域名不同", cfg: { productionOrigin: "https://other.example.com" } },
];

// 被拒样例：text 为 validate 的报错原句；text 为 null 时只检查 validateDeployment 返回 null
export const rejected = [
  { name: "production_environment: true", deployment: { production_environment: true }, text: ACTOR_TEXT },
  { name: "部署创建者 id 不符", deployment: { creator: { id: 999 } }, text: ACTOR_TEXT },
  { name: "状态创建者 id 不符", status: { creator: { id: 999 } }, text: ACTOR_TEXT },
  { name: "状态不是 success", status: { state: "failure" }, text: ACTOR_TEXT },
  { name: "部署环境不符", deployment: { environment: "Production" }, text: ACTOR_TEXT },
  { name: "部署 sha 不是完整提交号", deployment: { sha: "abc123" }, text: ACTOR_TEXT },
  { name: "项目号不符", deployment: { payload: { projectId: "prj_other" } }, text: PROJECT_TEXT },
  { name: "没有项目号且 ref 不等于 sha", deployment: { payload: undefined }, text: PROJECT_TEXT },
  { name: "没有项目号，ref 等于 sha，但 target_url 不一致", deployment: { payload: undefined, ref: SHA }, status: { target_url: "https://elsewhere.example.com" }, text: PROJECT_TEXT },
  { name: "分支别名地址", status: { environment_url: "https://shop-git-module-storefront-acme-team.vercel.app" }, text: ALIAS_TEXT },
  { name: "http 地址", status: { environment_url: "http://shop-abc123xyz-acme-team.vercel.app" }, text: URL_TEXT },
  { name: "带端口", status: { environment_url: GOOD_URL + ":8443" }, text: URL_TEXT },
  { name: "带用户信息", status: { environment_url: "https://user:pass@shop-abc123xyz-acme-team.vercel.app" }, text: URL_TEXT },
  { name: "主机名不以配置的域名后缀结尾", status: { environment_url: "https://shop-abc123xyz-other.vercel.app" }, text: URL_TEXT },
  { name: "等于配置的生产域名", cfg: { productionOrigin: GOOD_URL }, text: PRODUCTION_TEXT },
  { name: "cfg 缺 suffix", cfg: { suffix: undefined }, text: CONFIG_TEXT },
  { name: "cfg 缺项目号", cfg: { projectId: undefined }, text: CONFIG_TEXT },
  { name: "cfg 的 actorId 不是数字", cfg: { actorId: "abc" }, text: CONFIG_TEXT },
  { name: "cfg 的 slug 含大写", cfg: { slug: "Shop" }, text: CONFIG_TEXT },
  { name: "cfg 的域名后缀不是 vercel.app", cfg: { suffix: "example.com" }, text: CONFIG_TEXT },
  // 下面几条 validate 抛的是运行时错误（文字随 Node 版本变化），validateDeployment 一律返回 null、不抛错
  { name: "环境地址不是合法 URL", status: { environment_url: "not a url" }, text: null, throws: true },
  { name: "payload 是坏 JSON", deployment: { payload: "{bad" }, text: null, throws: true },
  { name: "生产域名配置不是合法 URL", cfg: { productionOrigin: "not a url" }, text: null, throws: true },
  { name: "cfg.sha 与部署的 sha 不符", cfg: { sha: "b".repeat(40) }, text: null },
];
