// Writes the licenses of a build into dist/licenses: LICENSE and NOTICE of this repository, and
// THIRD-PARTY.txt with every crate, npm package and native library of the target. The app shows them in
// Settings > About. Tauri runs this after the frontend build and before it packs dist.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const root = dirname(import.meta.dirname);
const out = join(root, "dist/licenses");
const LICENSE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense)([-._].*)?$/i;
const NATIVE = [
    { name: "Rust standard library", license: "MIT OR Apache-2.0", source: "https://github.com/rust-lang/rust", texts: ["native/rust-standard-library"] },
    { on: /windows/, name: "Microsoft WebView2 loader", license: "BSD-3-Clause", source: "https://www.nuget.org/packages/Microsoft.Web.WebView2", texts: ["native/webview2-loader"] },
    { on: /apple/, name: "SwiftRs", license: "MIT OR Apache-2.0", source: "https://github.com/Brendonovich/swift-rs", texts: ["native/swift-rs"] },
    { on: /android/, name: "AndroidX, Material Components", license: "Apache-2.0", source: "https://maven.google.com", texts: ["standard/Apache-2.0"] },
    { on: /android/, name: "Kotlin standard library, kotlinx.coroutines", license: "Apache-2.0", source: "https://github.com/JetBrains/kotlin", texts: ["standard/Apache-2.0"] },
    { on: /android/, name: "Jackson, with FastDoubleParser", license: "Apache-2.0 AND MIT AND BSD-2-Clause", source: "https://github.com/FasterXML/jackson", texts: ["native/jackson", "native/fast-double-parser", "standard/Apache-2.0"] },
];

const text = (name) => readFileSync(join(root, "licenses", `${name}.txt`), "utf8");

function licenseFiles(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        // Vendored C sources have their own (secp256k1-sys, ring).
        if (entry.isDirectory()) return entry.name === "node_modules" ? [] : licenseFiles(path);
        return LICENSE_FILE.test(entry.name) && !/\.(rs|js|ts|spdx)$/.test(entry.name) ? [path] : [];
    });
}

/** The component's own files; the standard text with its authors when the package has none. */
function component(kind, name, version, license, source, holders, dir, extra) {
    if (/GPL|SSPL|BUSL/.test(license) && !/\bOR\b|\//.test(license)) throw new Error(`${name} ${version} is ${license}: it cannot be part of the app`);
    const files = new Set(extra ? [extra, ...licenseFiles(dir)] : licenseFiles(dir));
    const texts = [...files].map((file) => readFileSync(file, "utf8"));
    if (!texts.length) {
        const known = license.split(/[^\w.-]+/).find((id) => existsSync(join(root, "licenses/standard", `${id}.txt`)));
        if (!known) throw new Error(`${name} ${version} (${license || "no license named"}) has no license text: add licenses/standard/<id>.txt`);
        texts.push(text(`standard/${known}`).replace("<holders>", holders || `the ${name} authors`));
    }
    return { kind, name, version, license, source, texts };
}

function crates(target) {
    const args = ["metadata", "--format-version", "1", "--filter-platform", target, "--manifest-path", join(root, "src-tauri/Cargo.toml")];
    if (process.env.CI) args.push("--locked");
    const { packages, resolve } = JSON.parse(execFileSync("cargo", args, { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] }));
    const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
    const linked = new Set([resolve.root]);
    for (const id of linked) {
        for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some(({ kind }) => kind === null)) linked.add(dep.pkg);
    }
    linked.delete(resolve.root);
    return packages.filter(({ id }) => linked.has(id)).map((crate) => {
        const dir = dirname(crate.manifest_path);
        const source = crate.source?.startsWith("registry+") ? `https://crates.io/crates/${crate.name}/${crate.version}` : (crate.source ?? "").replace(/^git\+/, "").replace(/\?.*#/, " at ");
        return component("crate", crate.name, crate.version, crate.license ?? "", source, crate.authors.join(", "), dir, crate.license_file && join(dir, crate.license_file));
    });
}

/** Everything the runtime dependencies declare. Some of it, such as the WebSDK's Node.js part, is not in the bundle. */
function npmPackages() {
    const found = new Map();
    const read = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const locate = (from, name) => {
        for (let dir = from; ; dir = dirname(dir)) {
            if (existsSync(join(dir, "node_modules", name))) return realpathSync(join(dir, "node_modules", name));
            if (dirname(dir) === dir) return undefined;
        }
    };
    const visit = (from, manifest) => {
        for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
            if (name.startsWith("@types/")) continue;
            const dir = locate(from, name);
            if (!dir) {
                if (manifest.peerDependenciesMeta?.[name]?.optional) continue;
                throw new Error(`${name}, wanted by ${manifest.name}, is not installed`);
            }
            if (found.has(dir)) continue;
            const pkg = read(dir);
            const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
            found.set(dir, undefined);
            found.set(dir, component("npm", pkg.name, pkg.version, pkg.license ?? "", `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`, author, dir));
            visit(dir, pkg);
        }
    };
    visit(root, read(root));
    return [...found.values()];
}

const target = process.env.TAURI_ENV_TARGET_TRIPLE || execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)[1];
const byName = (a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en");
const native = NATIVE.filter(({ on }) => !on || on.test(target)).map((entry) => ({ ...entry, kind: "native", version: "", texts: entry.texts.map(text) }));
const components = [...native, ...crates(target).sort(byName), ...npmPackages().sort(byName)];
const label = ({ name, version }) => (version ? `${name} ${version}` : name);

const texts = new Map();
for (const item of components) {
    for (const value of item.texts) {
        const key = value.replace(/\s+/g, " ").trim();
        if (!key) continue;
        if (!texts.has(key)) texts.set(key, { value: value.replaceAll("\r", "").trim(), users: new Set() });
        texts.get(key).users.add(label(item));
    }
}

const list = (kind) => components.filter((item) => item.kind === kind).map((item) => `${label(item)}\n    ${item.license || "see its text below"}\n    ${item.source}`).join("\n");
const mpl = components.filter(({ license }) => /MPL/.test(license)).map((item) => `${label(item)}\n    ${item.source}`).join("\n");
const rule = "=".repeat(36);
mkdirSync(out, { recursive: true });
for (const name of ["LICENSE", "NOTICE"]) copyFileSync(join(root, name), join(out, name));
writeFileSync(join(out, "THIRD-PARTY.txt"), `Third-party components of BuckyOSApp (${target})

Each component keeps its own copyright and license. Where a license offers a choice, any of the named licenses applies.

Source code of the components under the Mozilla Public License 2.0, which are used unmodified, can be downloaded from:

${mpl}

${rule}
Native libraries

${list("native")}

${rule}
Rust crates

${list("crate")}

${rule}
npm packages

${list("npm")}

${[...texts.values()].map(({ value, users }) => `${rule}\n${[...users].join(", ")}\n\n${value}`).join("\n\n")}
`);
console.log(`${basename(out)}: ${components.length} third-party components, ${texts.size} license texts for ${target}`);
