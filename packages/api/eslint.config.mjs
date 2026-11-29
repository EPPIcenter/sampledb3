import tseslint from "@typescript-eslint/eslint-plugin";
import parser from "@typescript-eslint/parser";
import noDirectTransaction from "./eslint-rules/no-direct-transaction.mjs";
import noPromiseTransactionCallback from "./eslint-rules/no-promise-transaction-callback.mjs";

// tsconfig.json leaves out tests (they aren't built); tsconfig.eslint.json adds them so the
// transaction rule has type information there too.
const typedLanguageOptions = {
  parser,
  parserOptions: {
    project: "./tsconfig.eslint.json",
    tsconfigRootDir: import.meta.dirname,
  },
};

const localPlugin = {
  rules: {
    "no-direct-transaction": noDirectTransaction,
    "no-promise-transaction-callback": noPromiseTransactionCallback,
  },
};

export default [
  {
    ignores: ["dist/**", "coverage/**", "node_modules/**"],
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/**/__tests__/**"],
    languageOptions: typedLanguageOptions,
    plugins: {
      "@typescript-eslint": tseslint,
    },
    rules: {
      "@typescript-eslint/no-unnecessary-condition": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: typedLanguageOptions,
    plugins: {
      local: localPlugin,
    },
    rules: {
      "local/no-promise-transaction-callback": "error",
    },
  },
  {
    files: ["src/lib/**/*.ts", "src/routes/**/*.ts"],
    ignores: ["src/**/__tests__/**"],
    languageOptions: typedLanguageOptions,
    plugins: {
      local: localPlugin,
    },
    rules: {
      "local/no-direct-transaction": "error",
    },
  },
];
