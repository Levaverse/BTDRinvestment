"use server";

import { notFound, redirect } from "next/navigation";
import { currentViewer } from "@/lib/auth/session";
import { cleanupRun, DebugRequestError, registerRun } from "@/lib/debug/run";
import { runScenarioRequest } from "@/lib/debug/restart-isolation";
import { isProduction } from "@/lib/runtime";

// /debug 页上的按钮：只有非生产、签名 Cookie 里记着"可看调试页"的发起人会话才能用；范围取自这个会话。
async function debugScope(): Promise<string> {
  if (isProduction()) notFound();
  const viewer = await currentViewer();
  if (!viewer?.debug) notFound();
  return viewer.scope;
}

export async function runScenarioAction(formData: FormData): Promise<void> {
  const scope = await debugScope();
  let note = "ran";
  try {
    await registerRun(scope);
    await runScenarioRequest({ scope, scenario: String(formData.get("scenario") ?? "") });
  } catch (error) {
    note = error instanceof DebugRequestError ? error.message : "run-failed";
  }
  redirect(`/debug?note=${encodeURIComponent(note)}`);
}

export async function cleanupAction(): Promise<void> {
  const scope = await debugScope();
  let note = "cleaned";
  try {
    await cleanupRun(scope);
  } catch (error) {
    note = error instanceof DebugRequestError ? error.message : "cleanup-failed";
  }
  redirect(`/debug?note=${encodeURIComponent(note)}`);
}
