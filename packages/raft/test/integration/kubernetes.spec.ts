import { vi, it, expect } from "vitest";
import { discoverKubernetes } from "../../src";
const opts = { namespace: "ns", service: "cluster", portName: "raft" };
it("uses the named headless TCP service and stable pod IDs", async () => {
  const lookup = vi.fn(async () => [
    {
      name: "p-0.cluster.ns.svc.cluster.local.",
      port: 9000,
      weight: 1,
      priority: 1,
    },
  ]);
  expect(await discoverKubernetes(opts, lookup)).toEqual({
    "p-0": { host: "p-0.cluster.ns.svc.cluster.local", port: 9000 },
  });
  expect(lookup).toHaveBeenCalledWith(
    "_raft._tcp.cluster.ns.svc.cluster.local",
  );
});
it("paginates EndpointSlices and filters by family, port, readiness and termination", async () => {
  const slice = {
    addressType: "IPv4",
    ports: [{ name: "raft", port: 9000 }],
    endpoints: [
      { targetRef: { name: "p-1", kind: "Pod" }, addresses: ["10.0.0.2"] },
      {
        hostname: "bad",
        addresses: ["10.0.0.3"],
        conditions: { ready: false },
      },
      {
        hostname: "old",
        addresses: ["10.0.0.4"],
        conditions: { terminating: true },
      },
    ],
  };
  const listNamespacedEndpointSlice = vi
    .fn()
    .mockResolvedValueOnce({
      items: [
        { ...slice, addressType: "IPv6" },
        { ...slice, ports: [] },
      ],
      metadata: { _continue: "two" },
    })
    .mockResolvedValueOnce({ items: [slice] });
  expect(
    await discoverKubernetes({
      ...opts,
      client: { listNamespacedEndpointSlice },
    }),
  ).toEqual({ "p-1": { host: "10.0.0.2", port: 9000 } });
  expect(listNamespacedEndpointSlice).toHaveBeenLastCalledWith({
    namespace: "ns",
    labelSelector: "kubernetes.io/service-name=cluster",
    _continue: "two",
  });
  await expect(
    discoverKubernetes({ ...opts, namespace: "bad,label" }),
  ).rejects.toThrow();
});
