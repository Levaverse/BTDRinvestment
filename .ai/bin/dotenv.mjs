// 读 .env.local 这类文件，规则和 dotenv 一样（Next.js 读 .env.local 用的就是它）：一行一个 名字=值，可带 export；
// 双引号、单引号、反引号括起来的值可以跨行（多行的私钥、证书整段取），双引号里的 \n、\r 换成换行；没加引号的值到 # 为止、去掉首尾空白。
// 按行 grep、cut 取值只拿得到多行值的第一行（上传后服务端报配置缺失），所以模板里读这类文件的地方都用它。只用 Node 标准库，导入没有副作用。
//   parseDotenv(text) → Map<名字, 值>；同名的取最后一个。
import { readFileSync } from "node:fs";

const LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

export function parseDotenv(text) {
  const values = new Map();
  const body = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  LINE.lastIndex = 0;
  let match;
  while ((match = LINE.exec(body)) !== null) {
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    value = value.replace(/^(['"`])([\s\S]*)\1$/m, "$2");
    if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    values.set(match[1], value);
  }
  return values;
}

// 读文件；不存在时返回空 Map。
export function readDotenv(file) {
  try {
    return parseDotenv(readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return new Map();
    throw error;
  }
}
