import { z } from "zod";

interface Connection {
  addEventListener: (
    type: "configuration" | "error",
    listener: (event: Event) => void,
  ) => void;
  close: () => void;
}
interface Options<T> {
  parse: (settings: Record<string, unknown>) => T;
  onChange?: (value: T, revision: number) => void;
  onError?: (error: unknown) => void;
  connect?: (url: string) => Connection;
}
const document = z.union([
  z.object({ revision: z.null(), settings: z.null() }),
  z.object({
    revision: z.number().int().nonnegative(),
    settings: z.record(z.string(), z.unknown()),
  }),
]);

export function watchConfiguration<T>(url: string, options: Options<T>) {
  const stream = options.connect ? options.connect(url) : new EventSource(url);
  let current: { revision: number; value: T } | undefined;
  let closed = false;
  stream.addEventListener("configuration", (event) => {
    if (closed) return;
    try {
      const next = document.parse(
        JSON.parse((event as MessageEvent<string>).data),
      );
      if (
        next.revision === null ||
        (current && next.revision <= current.revision)
      )
        return;
      const value = options.parse(next.settings);
      if (value instanceof Promise)
        throw new TypeError("Configuration parsing must be synchronous");
      const candidate = structuredClone({ revision: next.revision, value });
      current = candidate;
      options.onChange?.(value, next.revision);
    } catch (error) {
      options.onError?.(error);
    }
  });
  stream.addEventListener("error", (event) => {
    if (!closed) options.onError?.(event);
  });
  return {
    current: () => structuredClone(current),
    close() {
      if (!closed) {
        closed = true;
        stream.close();
      }
    },
  };
}
