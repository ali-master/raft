import { expect, test } from "bun:test";
import {
  checkPublisher,
  releaseTag,
  shouldPublish,
  workspaces,
} from "./release.mjs";

test("stable tags publish latest, numbered prereleases publish next", () => {
  expect(releaseTag("v1.2.3")).toEqual({ version: "1.2.3", channel: "latest" });
  for (const label of ["alpha", "beta", "rc"]) {
    expect(releaseTag(`v0.2.0-${label}.1`).channel).toBe("next");
  }
  for (const tag of [
    "1.2.3",
    "v01.2.3",
    "v1.2",
    "v1.2.3-rc",
    "v1.0.0-rc.01",
    "v1.0.0+build",
    "v1.2.3/main",
  ]) {
    expect(() => releaseTag(tag)).toThrow();
  }
});

test("only a matching tag push in the original repository may publish", () => {
  const env = {
    GITHUB_REPOSITORY: "ali-master/raft",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/tags/v1.0.0",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test",
  };
  checkPublisher(env, "v1.0.0");
  for (const key of Object.keys(env)) {
    expect(() => checkPublisher({ ...env, [key]: "" }, "v1.0.0")).toThrow();
  }
  expect(() => checkPublisher(env, "v1.0.1")).toThrow();
});

test("all public packages follow their dependencies and exclude private workspaces", () => {
  const names = new Set();
  for (const { pkg, deps } of workspaces()) {
    expect(pkg.private).toBeFalsy();
    expect(pkg.repository.url).toBe(
      "git+https://github.com/ali-master/raft.git",
    );
    for (const [dep] of deps) expect(names.has(dep)).toBe(true);
    names.add(pkg.name);
  }
  expect(names.size).toBe(20);
  expect(names.has("@usex/raft-playground")).toBe(true);
  expect(names.has("@usex/raft-nestjs-playground")).toBe(false);
});

test("retries skip identical releases and block mismatches or downgrades", () => {
  const info = {
    name: "@usex/raft",
    versions: { "0.1.0": { dist: { integrity: "same" } } },
    "dist-tags": { latest: "0.1.0" },
  };
  expect(shouldPublish(info, "0.1.0", "latest", "same")).toBe(false);
  expect(() => shouldPublish(info, "0.1.0", "latest", "different")).toThrow();
  expect(() => shouldPublish(info, "0.0.9", "latest", "new")).toThrow();
  expect(shouldPublish(info, "0.1.1", "latest", "new")).toBe(true);
  expect(shouldPublish(info, "0.2.0-rc.1", "next", "new")).toBe(true);
});
