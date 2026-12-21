// 用法：node .ai/bin/check-modules.mjs [docs/modules.json]
// 在项目（或执行副本）根目录运行。用 GitHub 守卫同一套规则核对板块清单的格式，不连网。
// 另外核对每个业务板块的 estimate（预计锁定用例数、预计触及文件数）与规模上限（手册 C3）。
// 退出码 0：格式正确。非 0：打印原因，按 .ai/prompts 或手册 C3 的格式改。
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyModules } from './batch-state.mjs';

export const MAX_LOCKED_TESTS = 30;
export const MAX_FILES = 60;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const hasReason = (value) => typeof value === 'string' && [...value.replace(/\s+/g, '')].length >= 4;

// 对原始 plan.modules 里每个业务板块（id 不是 foundation）核对 estimate。
// 返回 { errors, oversized }：errors 是不合格项，oversized 是超限但写了原因的项（不算错）。
export function checkEstimates(rawModules) {
  const errors = [];
  const oversized = [];
  for (const entry of Array.isArray(rawModules) ? rawModules : []) {
    if (entry === null || typeof entry !== 'object' || entry.id === 'foundation') continue;
    const id = String(entry.id);
    const estimate = entry.estimate;
    const valid = estimate !== null && typeof estimate === 'object' && !Array.isArray(estimate) &&
      isCount(estimate.lockedTests) && isCount(estimate.files);
    if (!valid) {
      errors.push(id + ' 缺 estimate（预计锁定用例数 lockedTests、预计触及文件数 files）');
      continue;
    }
    if (estimate.lockedTests > MAX_LOCKED_TESTS || estimate.files > MAX_FILES) {
      if (hasReason(entry.oversizeReason)) {
        oversized.push(id + ' 超过规模上限，已登记原因：' + entry.oversizeReason.trim());
      } else {
        errors.push(id + ' 超过规模上限（用例 ' + estimate.lockedTests + '/' + MAX_LOCKED_TESTS +
          '，文件 ' + estimate.files + '/' + MAX_FILES + '）：拆成两个以上板块，或写 oversizeReason 并在计划里列进"需要你决定"');
      }
    }
  }
  return { errors, oversized };
}

function main() {
  const file = process.argv[2] ?? 'docs/modules.json';
  try {
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    const modules = verifyModules(plan.modules);
    const { errors, oversized } = checkEstimates(plan.modules);
    if (errors.length > 0) {
      console.error('板块清单不合格：\n' + errors.map(line => '- ' + line).join('\n'));
      process.exit(1);
    }
    console.log('OK: ' + modules.length + ' 个板块（含 foundation）：' + modules.map(m => m.id).join('、'));
    for (const line of oversized) console.log(line);
  } catch (error) {
    console.error('板块清单不合格：' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
