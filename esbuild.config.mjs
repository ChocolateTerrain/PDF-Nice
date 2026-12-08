// Build script.
//   node esbuild.config.mjs              -> watch build of the Obsidian plugin (main.js)
//   node esbuild.config.mjs production   -> minified one-off build of the plugin
//   node esbuild.config.mjs web          -> serve the standalone viewer harness (dev/) on http://localhost:8000
//
// Set OBSIDIAN_PLUGIN_DIR to a vault's .obsidian/plugins/pdf-nice folder to have
// main.js, manifest.json and styles.css copied there after each build.
import esbuild from "esbuild";
import builtins from "builtin-modules";
import fs from "node:fs";
import path from "node:path";
import { rawPlugin } from "./scripts/raw-plugin.mjs";

const mode = process.argv[2] ?? "dev";
const prod = mode === "production";

/** Copies the built plugin into a vault, when OBSIDIAN_PLUGIN_DIR is set. */
const copyToVaultPlugin = {
  name: "copy-to-vault",
  setup(build) {
    build.onEnd((result) => {
      const dir = process.env.OBSIDIAN_PLUGIN_DIR;
      if (!dir || result.errors.length) return;
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ["main.js", "manifest.json", "styles.css"]) fs.copyFileSync(f, path.join(dir, f));
      // Touching .hotreload lets the "Hot Reload" community plugin pick up changes.
      fs.writeFileSync(path.join(dir, ".hotreload"), "");
      console.log(`[pdf-nice] copied build to ${dir}`);
    });
  },
};

const common = {
  bundle: true,
  target: "es2022",
  logLevel: "info",
  plugins: [rawPlugin],
  // pdf.js only touches import.meta.url on its Node.js code path, which never runs in Obsidian.
  define: { "import.meta.url": '"file:///"' },
};

if (mode === "web") {
  const ctx = await esbuild.context({
    ...common,
    entryPoints: ["dev/main.ts"],
    outdir: "dev/dist",
    format: "esm",
    sourcemap: "inline",
  });
  await ctx.watch();
  const { port } = await ctx.serve({ servedir: "dev", port: 8000 });
  console.log(`Standalone viewer: http://localhost:${port}`);
} else {
  const ctx = await esbuild.context({
    ...common,
    entryPoints: ["src/main.ts"],
    outfile: "main.js",
    format: "cjs",
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", ...builtins],
    sourcemap: prod ? false : "inline",
    minify: prod,
    treeShaking: true,
    plugins: [rawPlugin, copyToVaultPlugin],
  });
  if (prod) {
    await ctx.rebuild();
    await ctx.dispose();
  } else {
    await ctx.watch();
  }
}
