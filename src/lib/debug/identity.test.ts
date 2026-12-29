import { describe, expect, it } from "vitest";
import { connectionProjects } from "./run";

// 第三次审查 F9：写入前预检核对的项目编号，要按实际的连接选择规则取。
const base = { PREVIEW_SCHEMA_MODE: "slots", VERCEL_ENV: "preview", PREVIEW_SLOT_DATABASE_URL: "postgres://u@ep-slot-1-pooler.example.tech/db", DATABASE_URL: "postgres://u@ep-shared-2-pooler.example.tech/db" };

describe("connectionProjects", () => {
  it("integration 部署不进槽位：报告共享库的项目编号", () => {
    // a4 审计 F13 之后 integration 必须设 WORKER_DATABASE_URL（test_worker），夹具补上同一个共享项目的后台连接。
    const worker = "postgres://w@ep-shared-2-pooler.example.tech/db";
    expect(connectionProjects({ ...base, VERCEL_GIT_COMMIT_REF: "integration", WORKER_DATABASE_URL: worker })).toEqual({ databaseProject: "ep-shared-2", workerProject: "ep-shared-2" });
  });
  it("a4-F7 项目编号按 pg 实际连接的主机取：查询参数 host= 覆盖网址里的主机名", () => {
    const url = "postgres://expected.example.invalid/test?host=actual.example.invalid";
    expect(connectionProjects({ DATABASE_URL: url, WORKER_DATABASE_URL: url })).toEqual({ databaseProject: "actual", workerProject: "actual" });
  });
  it("PR 预览进槽位：网页和后台都是槽位连接的项目", () => {
    expect(connectionProjects({ ...base, VERCEL_GIT_COMMIT_REF: "feature-x" })).toEqual({ databaseProject: "ep-slot-1", workerProject: "ep-slot-1" });
  });
  it("没开槽位、设了后台连接：后台按 WORKER_DATABASE_URL", () => {
    expect(connectionProjects({ VERCEL_ENV: "preview", DATABASE_URL: base.DATABASE_URL, WORKER_DATABASE_URL: "postgres://u@ep-worker-3.example.tech/db" })).toEqual({ databaseProject: "ep-shared-2", workerProject: "ep-worker-3" });
  });
});
