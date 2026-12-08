// esbuild plugin: `import x from "pkg/file?raw"` -> the file's contents as a string.
// Used to inline the pdf.js worker into the bundle.
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const rawPlugin = {
  name: "raw",
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: require.resolve(args.path.slice(0, -4), { paths: [args.resolveDir] }),
      namespace: "raw",
    }));
    build.onLoad({ filter: /.*/, namespace: "raw" }, (args) => ({
      contents: fs.readFileSync(args.path, "utf8"),
      loader: "text",
    }));
  },
};
