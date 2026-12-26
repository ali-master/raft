import { vi, it, expect } from "vitest";
import { watchConfiguration } from "../src/configuration";

it("replaces a validated configuration and ignores stale or malformed events", () => {
  const source = Object.assign(new EventTarget(), { close: vi.fn() });
  const change = vi.fn();
    const error = vi.fn();
  const watch = watchConfiguration(
    "https://example.test/configuration/api/watch",
    {
      connect: () => source,
      parse: (settings) => {
        if (typeof settings.size !== "number") throw new Error("Missing size");
        return { size: settings.size };
      },
      onChange: change,
      onError: error,
    },
  );
  const emit = (revision: number | null, settings: unknown) =>
    source.dispatchEvent(
      new MessageEvent("configuration", {
        data: JSON.stringify({ revision, settings }),
      }),
    );
  emit(null, null);
  expect(watch.current()).toBeUndefined();
  emit(3, { size: 11 });
  emit(1, { size: 2 });
  emit(3, { size: 4 });
  emit(4, { size: "invalid" });
  emit(5, []);
  expect(error).toHaveBeenCalledTimes(2);
  expect(watch.current()).toEqual({ revision: 3, value: { size: 11 } });
  emit(6, { size: 15 });
  watch.current()!.value.size = 99;
  expect(watch.current()!.value.size).toBe(15);
  watch.close();
  watch.close();
  emit(7, { size: 1 });
  expect(change).toHaveBeenCalledTimes(2);
  expect(source.close).toHaveBeenCalledTimes(1);
});
