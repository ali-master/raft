import assert from "node:assert/strict";
import { it } from "node:test";
import { reconcile, resources } from "./controller.mjs";

const cluster = {
  metadata: { name: "orders", namespace: "dev", uid: "one" },
  spec: { image: "kv:v1", secretName: "test", replicas: 3, redisHost: "redis" },
};
it("creates owned resources and reconciles image drift", async () => {
  const objects = new Map();
  const client = {
    async read(spec) {
      if (!objects.has(spec.kind))
        throw Object.assign(new Error(), { code: 404 });
      return objects.get(spec.kind);
    },
    async create(spec) {
      objects.set(spec.kind, spec);
    },
    async patch(spec) {
      objects.set(spec.kind, spec);
    },
  };
  await reconcile(client, cluster);
  assert.equal(objects.size, 2);
  const workload = objects.get("StatefulSet");
  assert.equal(workload.spec.template.spec.enableServiceLinks, false);
  const env = workload.spec.template.spec.containers[0].env;
  assert.equal(
    env.find((item) => item.name === "RAFT_VOTERS").value,
    "orders-0,orders-1,orders-2",
  );
  assert.equal(workload.spec.volumeClaimTemplates.length, 1);
  await reconcile(client, {
    ...cluster,
    spec: { ...cluster.spec, image: "kv:v2" },
  });
  assert.equal(
    objects.get("StatefulSet").spec.template.spec.containers[0].image,
    "kv:v2",
  );
  await assert.rejects(
    reconcile(client, {
      ...cluster,
      metadata: { ...cluster.metadata, uid: "another" },
    }),
    /adopt/,
  );
  await assert.rejects(
    reconcile(client, { ...cluster, spec: { ...cluster.spec, replicas: 5 } }),
    /membership/,
  );
  assert.throws(() =>
    resources({ ...cluster, spec: { ...cluster.spec, replicas: 2 } }),
  );
  await reconcile({}, { ...cluster, metadata: { deletionTimestamp: "now" } });
});

it("stages the highest ordinal first and rejects impossible partitions", () => {
  const withPartition = (partition) =>
    resources({ ...cluster, spec: { ...cluster.spec, partition } })[1].spec;
  assert.equal(withPartition(2).updateStrategy.rollingUpdate.partition, 2);
  assert.equal(
    withPartition(undefined).updateStrategy.rollingUpdate.partition,
    0,
  );
  assert.equal(withPartition(0).minReadySeconds, 10);
  for (const value of [-1, 4, 1.5]) assert.throws(() => withPartition(value));
});
