// 真实的 downloadArtifact（trusted-release.mjs 的 defaultIo）的驱动：在子进程里（gh 已换成 fake-gh-preload.mjs）读一个产物，把结果打成一行 JSON。
// 参数：<运行号> <产物名> [只许的文件名]。
import { defaultIo } from "../../trusted-release.mjs";

const [runId, name, fileName] = process.argv.slice(2);
let result;
try {
  result = { ok: true, value: defaultIo.downloadArtifact(runId, name, fileName) };
} catch (error) {
  result = { ok: false, message: error.message };
}
process.stdout.write(JSON.stringify(result) + "\n");
