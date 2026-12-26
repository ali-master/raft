import antfu from "@antfu/eslint-config";

export default antfu({
  formatters: {
    prettierOptions: {
      printWidth: 100,
      trailingComma: "all",
      singleQuote: false,
      semi: true,
      tabWidth: 2,
      quoteProps: "as-needed",
      jsxSingleQuote: false,
      arrowParens: "always",
    },
  },
  stylistic: false,
  type: "lib",
  typescript: true,
  name: "raft",
  gitignore: true,
  jsonc: false,
  unicorn: false,
  ignores: [
    "README.md",
    "packages/*/README.md",
    "packages/*/examples/**/*",
    "packages/nest/index.*",
    "packages/nest/playground/**/*",
  ],
}).append({
  files: ["./packages/**/*.{ts,tsx}", "./ecosystem/**/*.{ts,tsx}"],
  rules: {
    "no-console": "off",
    "ts/ban-ts-comment": "off",
    "no-restricted-globals": "off",
    "no-new": "off",
    "unicorn/prefer-node-protocol": "off",
    "antfu/if-newline": "off",
    "test/prefer-lowercase-title": "off",
    "unicorn/no-new-array": "off",
    "test/prefer-hooks-in-order": "off",
    "ts/no-unsafe-function-type": "off",
    "perfectionist/sort-imports": "off",
    "ts/explicit-function-return-type": "off",
    "regexp/no-unused-capturing-group": "off",
    "node/prefer-global/buffer": "off",
    "node/prefer-global/process": "off",
    "no-throw-literal": "off",
    "perfectionist/sort-named-imports": ["error", { order: "desc" }],
  },
}).append({
  files: ["packages/{nest,kv-server}/src/**/*.ts"],
  languageOptions: {
    parserOptions: {
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
  },
});
