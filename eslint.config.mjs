// ESLint v9 平面配置（附录 B.3）。行内豁免一律失效；报错信息都写成"怎么改"。
import { plugin as shadcn } from "@shadcn/lint";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import playwright from "eslint-plugin-playwright";
import { defineConfig, globalIgnores } from "eslint/config";

const DESIGN_NOTE = "设计规则见 DESIGN.md：只用 src/app/globals.css 里的语义变量和 src/components/ui/ 的既有组件。";

export default defineConfig([
  globalIgnores([
    "node_modules/**",
    ".next/**",
    "local/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
    ".ai/**",
    ".github/**",
    "stage0/**",
  ]),
  ...nextVitals,
  ...nextTs,
  {
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "off" },
    rules: {
      "@typescript-eslint/no-explicit-any": ["error", { fixToUnknown: false, ignoreRestArgs: false }],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        { "ts-ignore": true, "ts-nocheck": true, "ts-expect-error": true, "ts-check": false },
      ],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["**/*.{js,jsx,ts,tsx}"],
    plugins: { shadcn },
    settings: { shadcn: { ui: "@/components/ui", note: DESIGN_NOTE } },
    rules: {
      "shadcn/no-raw-colors": "error",
      "shadcn/no-arbitrary-values": "error",
      "shadcn/no-inline-styles": "error",
      "shadcn/no-restyle": ["error", { allow: ["layout"] }],
    },
  },
  {
    // 基础组件自己定义自己的样式；其余页面只能用它们，不能改样式。
    files: ["src/components/ui/**"],
    rules: { "shadcn/no-restyle": "off" },
  },
  {
    files: ["e2e/**/*.ts"],
    ignores: ["**/*.test.ts"],
    ...playwright.configs["flat/recommended"],
    rules: {
      ...playwright.configs["flat/recommended"].rules,
      "playwright/no-skipped-test": ["error", { allowConditional: false }],
      "playwright/no-focused-test": "error",
      "playwright/expect-expect": "error",
    },
  },
  {
    // skipUnlessDelivered 在这里按交付开关整份跳过（附录 B.4），只许带条件的写法。
    files: ["e2e/support/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: { "playwright/no-skipped-test": ["error", { allowConditional: true }] },
  },
]);
