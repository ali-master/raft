import { isIP } from "node:net";
import { dnsName, discoverSrv, addEndpoint } from "./discover-srv";
import type { TcpEndpoint } from "./tcp-transport";

interface Slice {
  addressType: string;
  ports?: Array<{ name?: string; protocol?: string; port?: number }>;
  endpoints: Array<{
    addresses: string[];
    hostname?: string;
    targetRef?: { name?: string; kind?: string };
    conditions?: { ready?: boolean; terminating?: boolean };
  }>;
}
interface Options {
  namespace: string;
  service: string;
  portName: string;
  client?: {
    listNamespacedEndpointSlice: (request: {
      namespace: string;
      labelSelector: string;
      _continue?: string;
    }) => Promise<{ items: Slice[]; metadata?: { _continue?: string } }>;
  };
  clusterDomain?: string;
  family?: 4 | 6;
}
export async function discoverKubernetes(
  {
    namespace,
    service,
    portName,
    client,
    clusterDomain = "cluster.local",
    family = 4,
  }: Options,
  lookup?: Parameters<typeof discoverSrv>[2],
) {
  for (const label of [namespace, service, portName])
    if (label.includes(".") || dnsName(label) !== label)
      throw new Error("Invalid Kubernetes label");
  if (!client)
    return discoverSrv(
      `_${ 
        portName 
        }._tcp.${ 
        service 
        }.${ 
        namespace 
        }.svc.${ 
        dnsName(clusterDomain)}`,
      (host) => host.split(".")[0]!,
      lookup,
    );
  const result: Record<string, TcpEndpoint> = Object.create(null);
  let cursor: string | undefined;
  const visited = new Set<string>();
  do {
    const page = await client.listNamespacedEndpointSlice({
      namespace,
      labelSelector: `kubernetes.io/service-name=${  service}`,
      ...(cursor ? { _continue: cursor } : {}),
    });
    for (const slice of page.items) {
      if (slice.addressType !== `IPv${  family}`) continue;
      const port = slice.ports?.find(
        (p) => p.name === portName && (p.protocol ?? "TCP") === "TCP",
      )?.port;
      if (port === undefined) continue;
      for (const ep of slice.endpoints) {
        if (ep.conditions?.ready === false || ep.conditions?.terminating)
          continue;
        const id =
          ep.hostname ??
          (ep.targetRef?.kind === "Pod" ? ep.targetRef.name : undefined);
        if (!id) throw new Error("Missing Kubernetes peer identity");
        const host = ep.addresses.find((addr) => isIP(addr) === family);
        if (!host) throw new Error("Invalid Kubernetes address");
        addEndpoint(result, dnsName(id), host, port);
      }
    }
    cursor = page.metadata?._continue;
    if (cursor && visited.has(cursor))
      throw new Error("Repeated Kubernetes continuation");
    if (cursor) visited.add(cursor);
  } while (cursor);
  if (!Object.keys(result).length) throw new Error("No ready Kubernetes peers");
  return result;
}
