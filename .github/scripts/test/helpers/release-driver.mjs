// 发布链表征测试的驱动：用假仓库与假接口调 releasesThrough，统一返回
// { ok: true, releases } 或 { ok: false, message }。releases 去掉每一项的 policy（核验策略标记，M3-B 1.9b 修复 2）：表征测试只描述"认出什么"，
// 条目里的标记另有用例（release-one-layer-cases、release-legacy-prefix-cases、release-incremental-cases）。
import { releasesThrough } from "../../trusted-release.mjs";
import { fakeIo } from "./fake-api.mjs";

export function runRelease({ repo, routes, artifacts = {}, repository, maintainer, machine, target }) {
  // trusted-release.mjs 在调用时才读这三个环境变量，所以导入之后再设也有效。machine 不给就删掉，免得上一个测试留下的值串进来。
  process.env.GITHUB_REPOSITORY = repository;
  process.env.MAINTAINER_GITHUB_LOGIN = maintainer;
  if (machine === undefined) delete process.env.MACHINE_GITHUB_LOGIN;
  else process.env.MACHINE_GITHUB_LOGIN = machine;
  try {
    return { ok: true, releases: releasesThrough(target, true, fakeIo(repo, routes, artifacts)).map(({ policy, ...entry }) => entry) };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}
