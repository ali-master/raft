import { timingSafeEqual, randomBytes, createHash } from "node:crypto";
import { writeFile, unlink, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const roles = ["reader", "writer", "admin", "peer"] as const;
export type Role = (typeof roles)[number];
export function isRole(role: unknown): role is Role {
  return typeof role === "string" && roles.some((item) => item === role);
}
const hash = (token: string) => createHash("sha256").update(token).digest();
export class ApiKeys {
  constructor(private directory: string) {
    if (!directory.trim()) throw new Error("Missing KV_API_KEY_DIR");
  }
  private file(id: string) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid key ID");
    return join(this.directory, `${id  }.json`);
  }
  private async read(id: string) {
    const { role, subject, expiresAt, sha256 } = JSON.parse(
      await readFile(this.file(id), "utf8"),
    );
    if (
      !isRole(role) ||
      typeof subject !== "string" ||
      !subject.trim() ||
      !Number.isSafeInteger(expiresAt) ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw new Error("Invalid key record");
    return {
      id,
      role,
      subject: subject as string,
      expiresAt: expiresAt as number,
      sha256,
    };
  }
  async issue(subject: string, role: string, ttlSeconds: number) {
    if (
      !subject?.trim() ||
      subject.length > 128 ||
      !isRole(role) ||
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < 1 ||
      ttlSeconds > 31536000
    )
      throw new Error(
        "Expected subject, valid role and lifetime in seconds (1–31536000)",
      );
    const id = randomBytes(16).toString("hex");
    const token = `rk_${  id  }.${  randomBytes(32).toString("base64url")}`;
    const record = {
      id,
      subject,
      role,
      expiresAt: Date.now() + ttlSeconds * 1000,
    };
    await writeFile(
      this.file(id),
      JSON.stringify({ ...record, sha256: hash(token).toString("hex") }),
      { mode: 0o600, flag: "wx" },
    );
    return { ...record, token };
  }
  async authenticate(token: string) {
    const id = /^rk_([a-f0-9]{32})\.[\w-]{43}$/.exec(token)?.[1];
    if (!id) return;
    try {
      const { subject, role, expiresAt, sha256 } = await this.read(id);
      if (
        Date.now() < expiresAt &&
        timingSafeEqual(hash(token), Buffer.from(sha256, "hex"))
      )
        return { subject, role };
    } catch {
      // Reject unreadable or unverifiable credentials.
    }
  }
  async list() {
    const files = await readdir(this.directory);
    return Promise.all(
      files
        .filter((name) => /^[a-f0-9]{32}\.json$/.test(name))
        .map(async (name) => {
          const { id, subject, role, expiresAt } = await this.read(
            name.slice(0, 32),
          );
          return { id, subject, role, expiresAt };
        }),
    );
  }
  async revoke(id: string) {
    await this.read(id);
    await unlink(this.file(id));
  }
}
