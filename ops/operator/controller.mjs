import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { KubeConfig, KubernetesObjectApi } from "@kubernetes/client-node";

const apiVersion = "raft.usex.dev/v1alpha1";
const kind = "RaftCluster";
const manager = "usex-raft-operator";

export function resources(cluster) {
  const { name, namespace, uid } = cluster.metadata;
  const {
    replicas,
    image,
    redisHost,
    secretName,
    partition = 0,
  } = cluster.spec;
  if (
    !/^[a-z](?:[-a-z0-9]{0,48}[a-z0-9])?$/.test(name) ||
    !uid ||
    !namespace ||
    ![3, 5, 7].includes(replicas) ||
    !Number.isInteger(partition) ||
    partition < 0 ||
    partition > replicas ||
    !image ||
    !redisHost ||
    !secretName
  )
    throw new Error("Invalid RaftCluster");
  const metadata = {
    name,
    namespace,
    ownerReferences: [{ apiVersion, kind, name, uid, controller: true }],
  };
  const labels = { "raft.usex.dev/cluster": name };
  const env = [
    {
      name: "RAFT_NODE_ID",
      valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.name" } },
    },
    { name: "RAFT_CLUSTER_ID", value: `${namespace}-${name}` },
    {
      name: "RAFT_VOTERS",
      value: Array.from({ length: replicas }, (_, i) => `${name}-${i}`).join(
        ",",
      ),
    },
    { name: "RAFT_DATA_DIR", value: "/app/data/raft" },
    { name: "REDIS_HOST", value: redisHost },
    ...["ENCRYPTION_KEY", "KV_HTTP_GRANTS", "REDIS_PASSWORD"].map((key) => ({
      name: key,
      valueFrom: {
        secretKeyRef: {
          name: secretName,
          key,
          optional: key === "REDIS_PASSWORD",
        },
      },
    })),
  ];
  const probe = (path) => ({
    httpGet: { path, port: "http" },
    periodSeconds: 5,
    timeoutSeconds: 3,
  });
  const template = {
    metadata: { labels },
    spec: {
      enableServiceLinks: false,
      automountServiceAccountToken: false,
      securityContext: {
        fsGroup: 1000,
        runAsNonRoot: true,
        runAsUser: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "kv",
          image,
          env,
          ports: [{ name: "http", containerPort: 3000 }],
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          readinessProbe: probe("/health/readiness"),
          startupProbe: { ...probe("/health/liveness"), failureThreshold: 30 },
          livenessProbe: probe("/health/liveness"),
          volumeMounts: [{ name: "data", mountPath: "/app/data" }],
        },
      ],
    },
  };
  return [
    {
      apiVersion: "v1",
      kind: "Service",
      metadata,
      spec: {
        clusterIP: "None",
        selector: labels,
        ports: [{ name: "http", port: 3000, targetPort: "http" }],
      },
    },
    {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      metadata,
      spec: {
        replicas,
        minReadySeconds: 10,
        updateStrategy: { type: "RollingUpdate", rollingUpdate: { partition } },
        serviceName: name,
        podManagementPolicy: "Parallel",
        selector: { matchLabels: labels },
        template,
        volumeClaimTemplates: [
          {
            metadata: { name: "data" },
            spec: {
              accessModes: ["ReadWriteOnce"],
              resources: { requests: { storage: "1Gi" } },
            },
          },
        ],
      },
    },
  ];
}

export async function reconcile(client, cluster) {
  if (cluster.metadata.deletionTimestamp) return;
  for (const spec of resources(cluster)) {
    let current;
    try {
      current = await client.read(spec);
    } catch (error) {
      if (error.code !== 404) throw error;
      await client.create(spec, undefined, undefined, manager);
      continue;
    }
    if (
      !current.metadata.ownerReferences?.some(
        (owner) => owner.controller && owner.uid === cluster.metadata.uid,
      )
    )
      throw new Error(`Refusing to adopt ${spec.kind}`);
    if (
      spec.kind === "StatefulSet" &&
      current.spec.replicas !== spec.spec.replicas
    )
      throw new Error("Resolve membership before scaling");
    if (spec.kind === "StatefulSet") delete spec.spec.volumeClaimTemplates;
    spec.metadata = {
      ...spec.metadata,
      resourceVersion: current.metadata.resourceVersion,
    };
    await client.patch(spec, undefined, undefined, manager);
  }
}

async function main() {
  const namespace = process.env.RAFT_NAMESPACE;
  if (!namespace) throw new Error("Set RAFT_NAMESPACE");
  const config = new KubeConfig();
  if (process.env.KUBECONFIG) config.loadFromFile(process.env.KUBECONFIG);
  else config.loadFromCluster();
  const client = KubernetesObjectApi.makeApiClient(config);
  const once = process.argv.includes("--once");
  for (;;) {
    try {
      const list = await client.list(apiVersion, kind, namespace);
      for (const item of list.items) {
        try {
          await reconcile(client, item);
        } catch (error) {
          console.error(
            "Reconcile failed",
            item.metadata.name,
            error.code ?? error.message,
          );
          if (once) process.exitCode = 1;
        }
      }
    } catch (error) {
      console.error("Listing RaftClusters failed", error.code ?? error.message);
      if (once) process.exitCode = 1;
    }
    if (once) return;
    await delay(10000);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  void main();
