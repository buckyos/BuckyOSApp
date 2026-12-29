// The versions of BuckyOS's shared packages that a build used, for its record: there is no pnpm lockfile here, so
// nothing else keeps the npm ones. Run it after the frontend build, which moves them to the newest release.
import { readFileSync } from "node:fs";

const npm = (name) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")).version;
// Git on Windows checks the lockfile out with CRLF.
const lock = readFileSync("src-tauri/Cargo.lock", "utf8").replaceAll("\r\n", "\n");
const crate = (name) => {
  const entry = lock.split("[[package]]").find((part) => part.includes(`\nname = "${name}"\n`));
  const [, version] = /\nversion = "([^"]+)"/.exec(entry);
  const [, commit] = /\nsource = "[^"#]+#([0-9a-f]+)"/.exec(entry);
  return `${version} (${commit})`;
};

console.log("| Shared package | Version |\n| --- | --- |");
for (const name of ["@buckyos/desktop-shared", "buckyos"]) console.log(`| npm \`${name}\` | ${npm(name)} |`);
for (const name of ["buckyos-node-control", "name-lib"]) console.log(`| crate \`${name}\` | ${crate(name)} |`);
