import { writeFileSync, readFileSync, mkdirSync, cpSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";

export function createApp(directory: string) {
  if (!directory?.trim()) throw new Error("Provide a new project directory");
  const target = resolve(directory);
  const dist = dirname(createRequire(import.meta.url).resolve("@usex/raft"));
  const {
    name,
    version,
    type,
    exports: entries,
    dependencies,
  } = JSON.parse(readFileSync(join(dist, "../package.json"), "utf8"));
  mkdirSync(target);
  const vendor = join(target, "vendor/raft");
  cpSync(dist, join(vendor, "dist"), { recursive: true });
  cpSync(new URL("../LICENCE", import.meta.url), join(vendor, "LICENCE"));
  writeFileSync(
    join(vendor, "package.json"),
    JSON.stringify(
      { name, version, type, exports: entries, dependencies, license: "MIT" },
      null,
      2,
    ),
  );
  cpSync(new URL("../template/", import.meta.url), target, { recursive: true });
  writeFileSync(
    join(target, "package.json"),
    JSON.stringify(
      {
        name: "raft-example",
        private: true,
        type: "module",
        scripts: { start: "node main.mjs" },
        dependencies: { "@usex/raft": "file:./vendor/raft" },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(target, ".gitignore"), "node_modules/\ndata/\n");
  execFileSync("bun", ["install", "--ignore-scripts"], {
    cwd: target,
    stdio: "inherit",
  });
  return target;
}
