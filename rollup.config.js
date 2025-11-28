import resolve from "@rollup/plugin-node-resolve";
import commonjs from "@rollup/plugin-commonjs";
import typescript from "@rollup/plugin-typescript";

export default [
  // ESM build
  {
    input: "src/index.ts",
    output: {
      file: "dist/layercode-ai-sdk.esm.js",
      format: "esm",
      sourcemap: true,
    },
    plugins: [
      resolve(),
      commonjs(),
      typescript({
        tsconfig: "./tsconfig.json",
        declaration: true,
        declarationDir: "./dist/types",
      }),
    ],
    external: ["ai"],
  },
  // CommonJS/UMD build for browser
  {
    input: "src/index.ts",
    output: {
      file: "dist/layercode-ai-sdk.min.js",
      format: "umd",
      name: "LayercodeAiSdk",
      sourcemap: true,
      globals: {
        ai: "ai",
      },
    },
    plugins: [
      resolve(),
      commonjs(),
      typescript({
        tsconfig: "./tsconfig.json",
        declaration: false,
      }),
    ],
    external: ["ai"],
  },
];
