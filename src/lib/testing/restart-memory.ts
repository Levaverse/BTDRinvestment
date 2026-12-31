// restart.test.ts 的合成任务用的模块变量（E1b 第二轮 G2-g5-03）：模拟"只把计数放在进程内存里"的实现。
// 它是普通模块（不经 vi.mock），runStepsWithRestart 在 restart 步 vi.resetModules 之后再导入它，计数就从 0 开始——
// 和各板块真实的 jobs.ts 及其依赖一样（vi.mock 的工厂结果不随 resetModules 重建，所以计数不能放在 mock 工厂的闭包里）。
let count = 0;

export function bump(): number {
  count += 1;
  return count;
}
