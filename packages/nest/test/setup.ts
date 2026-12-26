import { expect, beforeAll, afterAll } from "vitest";
import { teardownGlobalRedis, setupGlobalRedis } from "./shared/test-setup";

// In-process cluster and decorator tests do not need a Redis server.
beforeAll(async () => {
  if (
    /\/(coordination|execution|leadership|test-cluster|transaction)\.spec\.ts$/.test(
      expect.getState().testPath ?? "",
    )
  )
    return;
  await setupGlobalRedis();
}, 120000); // 2 minute timeout for container startup

// Teardown Redis container after all tests
afterAll(async () => {
  await teardownGlobalRedis();
}, 30000);
