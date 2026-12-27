import { semver, sleep } from "bun";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

import { dirname, join, resolve } from "node:path";
import process from "node:process";

const registry = "https://registry.npmjs.org/";
const read = (file) => readFileSync(file, "utf8");

export function releaseTag(tag) {
  if (
    !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:alpha|beta|rc)\.(?:0|[1-9]\d*))?$/.test(
      tag,
    )
  ) {
    throw new Error(`Invalid release tag: ${tag}`);
  }
  return {
    version: tag.slice(1),
    channel: tag.includes("-") ? "next" : "latest",
  };
}

export function workspaces() {
  const patterns = JSON.parse(read("package.json")).workspaces.map(
    (dir) => `${dir}/package.json`,
  );
  const packages = new Map();
  for (const file of globSync(patterns).sort()) {
    const pkg = JSON.parse(read(file));
    if (pkg.private) continue;
    if (!/^@usex\/[a-z0-9-]+$/.test(pkg.name) || packages.has(pkg.name)) {
      throw new Error(`Unexpected release package in ${file}`);
    }
    packages.set(pkg.name, { file, pkg });
  }
  const ordered = new Map();
  const visiting = new Set();
  function visit(name) {
    if (ordered.has(name)) return;
    const entry = packages.get(name);
    if (!entry || visiting.has(name))
      throw new Error(`Unknown or cyclic workspace: ${name}`);
    visiting.add(name);
    const deps = Object.entries(entry.pkg.dependencies ?? {}).filter(
      ([, value]) => value.startsWith("workspace:"),
    );
    for (const [dep] of deps) visit(dep);
    visiting.delete(name);
    ordered.set(name, { ...entry, deps });
  }
  for (const name of packages.keys()) visit(name);
  return [...ordered.values()];
}

function dependencyVersion(range, version) {
  if (range === "workspace:*") return version;
  if (range === "workspace:^") return `^${version}`;
  throw new Error(`Unsupported workspace range: ${range}`);
}

function pack(packages, version, out) {
  mkdirSync(out, { recursive: true });
  const guide = read("docs/phase-7.md");
  const restore = new Map();
  try {
    for (const { file, pkg, archive, deps } of packages) {
      // Bun otherwise substitutes workspace versions from the frozen lockfile.
      const manifest = structuredClone(pkg);
      manifest.version = version;
      for (const [name, range] of deps)
        manifest.dependencies[name] = dependencyVersion(range, version);
      restore.set(file, read(file));
      writeFileSync(file, JSON.stringify(manifest, null, 2));
      const cwd = dirname(file);
      const section =
        pkg.name === "@usex/create-raft-app" ? "create-raft-app" : pkg.name;
      const body = guide.split(`## ${section}\n`)[1]?.split("\n## ")[0].trim();
      const url = `https://github.com/ali-master/raft/blob/v${version}/docs/`;
      const docs =
        body?.replace(/\]\((phase-\d+\.md[^)]*)\)/g, `](${url}$1)`) ??
        pkg.description;
      for (const [base, content] of [
        ["LICENCE", read("LICENCE")],
        ["README.md", `# ${pkg.name}\n\n${docs}\n`],
      ]) {
        const path = join(cwd, base);
        if (!existsSync(path)) {
          writeFileSync(path, content);
          restore.set(path, null);
        }
      }
      execFileSync(
        "bun",
        ["pm", "pack", "--quiet", "--ignore-scripts", "--filename", archive],
        { cwd },
      );
    }
  } finally {
    for (const [file, content] of restore) {
      if (content === null) unlinkSync(file);
      else writeFileSync(file, content);
    }
  }
}

function inspect({ pkg, archive, deps }, version) {
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", archive, "package/package.json"]),
  );
  if (
    manifest.name !== pkg.name ||
    manifest.version !== version ||
    manifest.private
  ) {
    throw new Error(`Wrong archive for ${pkg.name}`);
  }
  for (const [name, range] of deps) {
    const expected = dependencyVersion(range, version);
    if (manifest.dependencies[name] !== expected)
      throw new Error(
        `Wrong ${name} range in ${pkg.name}: ${manifest.dependencies[name]}`,
      );
  }
  const paths = new Set(
    execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n"),
  );
  const entries = [
    manifest.main,
    manifest.types,
    ...Object.values(manifest.bin ?? {}),
    "README.md",
    "LICENCE",
  ];
  function checkExport(value) {
    if (typeof value === "string") {
      if (!value.includes("*")) entries.push(value);
    } else if (value) Object.values(value).forEach(checkExport);
  }
  checkExport(manifest.exports);
  for (const entry of entries.filter(Boolean)) {
    if (!paths.has(`package/${entry.replace(/^\.\//, "")}`))
      throw new Error(`Missing ${entry} in ${pkg.name}`);
  }
  return `sha512-${createHash("sha512")
    .update(readFileSync(archive))
    .digest("base64")}`;
}

async function metadata(name) {
  const response = await fetch(registry + name.replace("/", "%2f"), {
    headers: { "cache-control": "no-cache" },
  });
  if (!response.ok)
    throw new Error(`Cannot check ${name}: HTTP ${response.status}`);
  return response.json();
}

export function shouldPublish(info, version, channel, integrity) {
  const existing = info.versions[version];
  if (existing) {
    if (existing.dist.integrity !== integrity)
      throw new Error(`Different archive for ${info.name}@${version}`);
    return false;
  }
  const current = info["dist-tags"][channel];
  if (current && semver.order(version, current) <= 0)
    throw new Error(`Refusing to move ${info.name} ${channel} backwards`);
  return true;
}

export function checkPublisher(env, tag) {
  if (
    env.GITHUB_REPOSITORY !== "ali-master/raft" ||
    env.GITHUB_EVENT_NAME !== "push" ||
    env.GITHUB_REF !== `refs/tags/${tag}` ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL
  ) {
    throw new Error("Publish only from a Raft tag push with GitHub OIDC");
  }
}

if (import.meta.main) {
  const [mode, tag, directory] = process.argv.slice(2);
  const { version, channel } = releaseTag(tag);
  if (mode === "publish") checkPublisher(process.env, tag);
  const out = resolve(directory);
  const packages = workspaces().map((entry) => ({
    ...entry,
    archive: join(out, `${entry.pkg.name.slice(6)}-${version}.tgz`),
  }));
  if (mode === "pack") pack(packages, version, out);
  else if (mode !== "publish" && mode !== "dry-run")
    throw new Error("Expected pack, dry-run or publish");
  const plan = [];
  for (const entry of packages) {
    const integrity = inspect(entry, version);
    console.log(`Checked ${entry.pkg.name}@${version}`);
    if (
      mode !== "pack" &&
      shouldPublish(await metadata(entry.pkg.name), version, channel, integrity)
    )
      plan.push({ ...entry, integrity });
  }
  for (const { archive } of plan) {
    execFileSync(
      "npm",
      [
        "publish",
        archive,
        "--access=public",
        "--tag",
        channel,
        "--registry",
        registry,
        "--ignore-scripts",
        ...(mode === "dry-run" ? ["--dry-run"] : []),
      ],
      { stdio: "inherit" },
    );
  }
  if (mode === "publish") {
    for (const { pkg, integrity } of plan) {
      for (let attempt = 0; ; attempt++) {
        const info = await metadata(pkg.name);
        if (
          info.versions[version]?.dist.integrity === integrity &&
          info["dist-tags"][channel] === version
        )
          break;
        if (attempt === 10)
          throw new Error(`Cannot verify ${pkg.name}@${version} on npm`);
        await sleep(3000);
      }
    }
  }
}
