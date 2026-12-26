import { execFileSync } from "node:child_process";
import {
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { it } from "node:test";

it("installs all package archives and resolves their public ESM and TypeScript exports", () => {
  const cwd = mkdtempSync(join(tmpdir(), "raft-consumer-"));
  try {
    const dependencies = {};
    for (const manifest of globSync("packages/*/package.json")) {
      const { name, type } = JSON.parse(readFileSync(manifest, "utf8"));
      if (type !== "module") continue;
      const dir = dirname(manifest);
      const file = `p${Object.keys(dependencies).length}.tgz`;
      execFileSync(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--filename", join(cwd, file)],
        { cwd: dir },
      );
      dependencies[name] = `file:./${file}`;
    }
    const overrides = Object.fromEntries(
      ["@usex/raft", "@usex/raft-cli"].map((name) => [
        name,
        dependencies[name],
      ]),
    );
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "consumer",
        private: true,
        type: "module",
        dependencies,
        overrides,
      }),
    );
    execFileSync("bun", ["install", "--ignore-scripts"], { cwd });
    const imports = Object.keys(dependencies)
      .map((name, i) => `import * as p${i} from "${name}";`)
      .join("\n");
    const checkIdentity = `
      import { createRequire } from "node:module";
      import { strictEqual } from "node:assert";
      import { RaftNode } from "@usex/raft";
      strictEqual(RaftNode, createRequire(import.meta.url)("@usex/raft").RaftNode);
    `;
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", imports + checkIdentity],
      {
        cwd,
      },
    );
    writeFileSync(join(cwd, "check.ts"), imports);
    execFileSync(
      resolve("node_modules/.bin/tsc"),
      [
        "--strict",
        "--skipLibCheck",
        "--noUncheckedIndexedAccess",
        "--exactOptionalPropertyTypes",
        "--module",
        "nodenext",
        "--noEmit",
        "check.ts",
      ],
      { cwd, stdio: "inherit" },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
