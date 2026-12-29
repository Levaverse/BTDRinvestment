import { describe, expect, it } from "vitest";
import { connectionProjects } from "./run";

// 第三次审查 F9：写入前预检核对的项目编号，要按实际的连接选择规则取。
const base = { PREVIEW_SCHEMA_MODE: "slots", VERCEL_ENV: "preview", PREVIEW_SLOT_DATABASE_URL: "postgres://u@ep-slot-1-pooler.example.tech/db", DATABASE_URL: "postgres://u@ep-shared-2-pooler.example.tech/db" };

describe("connectionProjects", () => {
  it("integration 部署不进槽位：报告共享库的项目编号", () => {
    expect(connectionProjects({ ...base, VERCEL_GIT_COMMIT_REF: "integration" })).toEqual({ databaseProject: "ep-shared-2", workerProject: "ep-shared-2" });
  });
  it("PR 预览进槽位：网页和后台都是槽位连接的项目", () => {
    expect(connectionProjects({ ...base, VERCEL_GIT_COMMIT_REF: "feature-x" })).toEqual({ databaseProject: "ep-slot-1", workerProject: "ep-slot-1" });
  });
  it("没开槽位、设了后台连接：后台按 WORKER_DATABASE_URL", () => {
    expect(connectionProjects({ VERCEL_ENV: "preview", DATABASE_URL: base.DATABASE_URL, WORKER_DATABASE_URL: "postgres://u@ep-worker-3.example.tech/db" })).toEqual({ databaseProject: "ep-shared-2", workerProject: "ep-worker-3" });
  });
});
