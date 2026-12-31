// 用法：node .ai/bin/check-modules.mjs [docs/modules.json]
// 在项目（或执行副本）根目录运行。用 GitHub 守卫同一套规则核对板块清单的格式，不连网。
// 另外核对每个业务板块的 estimate（预计锁定用例数、预计触及文件数）与规模上限（手册 C3）；
// 地基（foundation）也要有 estimate：files 是预计手写文件数（不含机器生成的测试数据），lockedTests 是它要写的锁定用例总数（各板块的都由地基写，都算，不设上限）。
// 退出码 0：格式正确。非 0：打印原因，按 .ai/prompts 或手册 C3 的格式改。
import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyModules } from './batch-state.mjs';

export const MAX_LOCKED_TESTS = 30;
export const MAX_FILES = 60;
// 地基的手写文件上限：超了先把几个板块共用的业务逻辑挪给业务板块（地基只放接口和占位实现），挪完仍超的写原因、列进"需要你决定"。
export const MAX_FOUNDATION_FILES = 100;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const hasReason = (value) => typeof value === 'string' && [...value.replace(/\s+/g, '')].length >= 4;

// 对原始 plan.modules 里每个板块核对 estimate：业务板块按 MAX_LOCKED_TESTS、MAX_FILES，地基按 MAX_FOUNDATION_FILES（只看手写文件数）。
// 返回 { errors, oversized }：errors 是不合格项，oversized 是超限但写了原因的项（不算错）。
export function checkEstimates(rawModules) {
  const errors = [];
  const oversized = [];
  for (const entry of Array.isArray(rawModules) ? rawModules : []) {
    if (entry === null || typeof entry !== 'object') continue;
    const id = String(entry.id);
    const estimate = entry.estimate;
    const valid = estimate !== null && typeof estimate === 'object' && !Array.isArray(estimate) &&
      isCount(estimate.lockedTests) && isCount(estimate.files);
    if (entry.id === 'foundation') {
      if (!valid) {
        errors.push('foundation 缺 estimate（预计手写文件数 files，不含机器生成的测试数据；要写的锁定用例总数 lockedTests，各板块的都算）');
      } else if (estimate.files > MAX_FOUNDATION_FILES) {
        if (hasReason(entry.oversizeReason)) oversized.push('foundation 超过规模上限，已登记原因：' + entry.oversizeReason.trim());
        else errors.push('foundation 手写文件超过上限（' + estimate.files + '/' + MAX_FOUNDATION_FILES + '）：先把几个板块共用的业务逻辑挪给一个先做的业务板块' +
          '（地基只放接口和占位实现）；挪完仍超的，写 oversizeReason 并在计划里列进"需要你决定"');
      }
      continue;
    }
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
    const base = plan.modules.find(m => m?.id === 'foundation')?.estimate;
    console.log('地基规模：手写文件约 ' + base.files + ' 个，锁定用例 ' + base.lockedTests + ' 条');
    for (const line of oversized) console.log(line);
  } catch (error) {
    console.error('板块清单不合格：' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
