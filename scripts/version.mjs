// Sets the plugin version everywhere: npm run version-bump 0.2.0
// (versions.json maps each release to the minimum Obsidian version it needs.)
import fs from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("Usage: npm run version-bump <major.minor.patch>");
  process.exit(1);
}
const edit = (file, fn) => {
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  fn(json);
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
};
let minAppVersion;
edit("manifest.json", (m) => {
  m.version = version;
  minAppVersion = m.minAppVersion;
});
edit("package.json", (p) => (p.version = version));
edit("versions.json", (v) => (v[version] = minAppVersion));
console.log(`Version set to ${version}`);
