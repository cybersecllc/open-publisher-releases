import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "packages/templates/fonts/**",
      // Tauri-generated: cargo output, permission schemas and the mirrored web build.
      "apps/desktop/src-tauri/target/**",
      "apps/desktop/src-tauri/gen/**",
      "apps/desktop/dist/**",
      "graphify-out/**",
      // The release gate writes this into the runner's persistent workspace; it is build output,
      // never a source file, so the lint pass must not read a leftover copy.
      "release-msi/**",
      // Scratch dirs of packages/layout/test/determinism.test.ts and performance.test.ts. Each run
      // writes transpiled JS here and removes it in afterAll, so a job cancelled mid-test leaves
      // the dir behind on the runner's persistent workspace — and the next job's `eslint .` then
      // fails with no-undef on Node globals in generated files that belong to no branch. Ignore
      // them like any other build output.
      "packages/layout/test/.tmp-determinism/**",
      "packages/layout/test/.tmp-perf/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        fetch: "readonly",
        console: "readonly",
        process: "readonly",
        URL: "readonly",
        Buffer: "readonly",
        __dirname: "readonly",
        HTMLTextAreaElement: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
);
