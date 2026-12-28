import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // server-only 在 React 服务端以外的环境里导入就抛错；单元测试本来就跑在服务端。
      "server-only": fileURLToPath(new URL("./src/lib/testing/server-only-stub.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "e2e/support/**/*.test.ts"],
    exclude: ["node_modules/**", "local/**", ".next/**", "e2e/acceptance/**", "e2e/features/**"],
    testTimeout: 30000,
    hookTimeout: 60000,
    pool: "forks",
  },
});
