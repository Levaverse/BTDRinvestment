// 模块解析钩子：把裸说明符 "pg" 解析成同目录的 fake-pg.mjs；其余说明符照旧。由 fake-pg-register.mjs 注册。
const fake = new URL("./fake-pg.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "pg") return { url: fake, shortCircuit: true };
  return nextResolve(specifier, context);
}
