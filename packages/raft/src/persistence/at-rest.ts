import { randomBytes, createDecipheriv, createCipheriv } from "node:crypto";

export class AtRestKeys {
  readonly #keys = new Map<string, Buffer>();
  #active: string;
  constructor(active: string, keys: Readonly<Record<string, Buffer>>) {
    for (const [id, key] of Object.entries(keys)) this.add(id, key);
    if (!this.#keys.has(active))
      throw new Error("Missing active encryption key");
    this.#active = active;
  }
  private add(id: string, key: Buffer) {
    if (
      typeof id !== "string" ||
      !/^[\w-]{1,64}$/.test(id) ||
      !Buffer.isBuffer(key) ||
      key.length !== 32
    )
      throw new Error("Expected named 32-byte encryption keys");
    this.#keys.set(id, Buffer.from(key));
  }
  #rotating = false;
  startRotation(
    intervalMs: number,
    load: () => Promise<{ id: string; key: Buffer }>,
    onError: (error: unknown) => void,
  ) {
    if (
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1 ||
      intervalMs > 2147483647 ||
      this.#rotating
    )
      throw new Error("Invalid interval or rotation already running");
    this.#rotating = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () =>
      setTimeout(async () => {
        try {
          const { id, key } = await load();
          if (stopped) return;
          if (
            id === this.#active &&
            Buffer.isBuffer(key) &&
            this.#keys.get(id)!.equals(key)
          )
            return;
          if (this.#keys.has(id))
            throw new Error("Refusing to reuse a historical key ID");
          this.add(id, key);
          this.#active = id;
        } catch (error) {
          if (!stopped) onError(error);
        } finally {
          if (!stopped) timer = schedule();
        }
      }, intervalMs);
    timer = schedule();
    return () => {
      if (stopped) return;
      stopped = true;
      this.#rotating = false;
      clearTimeout(timer);
    };
  }
  seal(bytes: Buffer, purpose: string): string {
    const id = this.#active;
    const iv = randomBytes(12);
    const header = `enc1:${id}:`;
    const cipher = createCipheriv("aes-256-gcm", this.#keys.get(id)!, iv);
    cipher.setAAD(Buffer.from(header + purpose));
    return (
      header +
      Buffer.concat([
        iv,
        cipher.update(bytes),
        cipher.final(),
        cipher.getAuthTag(),
      ]).toString("base64")
    );
  }
  open(record: string, purpose: string): Buffer {
    const [version, id, encoded, ...extra] = record.split(":");
    const key = id && this.#keys.get(id);
    if (version !== "enc1" || !key || !encoded || extra.length)
      throw new Error("Invalid encrypted record or unavailable key");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length < 28 || bytes.toString("base64") !== encoded)
      throw new Error("Invalid encrypted record");
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`enc1:${id}:${purpose}`));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([
      cipher.update(bytes.subarray(12, -16)),
      cipher.final(),
    ]);
  }
}
