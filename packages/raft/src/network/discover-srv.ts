import { resolveSrv } from "node:dns/promises";
import type { TcpEndpoint } from "./tcp-transport";

export function addEndpoint(
  result: Record<string, TcpEndpoint>,
  id: string,
  host: string,
  port: number,
) {
  if (!id || !host || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid discovered endpoint");
  const old = result[id];
  if (old && (old.host !== host || old.port !== port))
    throw new Error(`Ambiguous peer ${  id}`);
  result[id] = { host, port };
}
export function dnsName(name: string) {
  const host = name.toLowerCase().replace(/\.$/, "");
  if (
    host.length > 253 ||
    !host
      .split(".")
      .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  )
    throw new Error("Invalid DNS name");
  return host;
}

export async function discoverSrv(
  service: string,
  idForHost: (name: string) => string = (name) => name,
  lookup = resolveSrv,
): Promise<Record<string, TcpEndpoint>> {
  const records = await lookup(service);
  const result: Record<string, TcpEndpoint> = Object.create(null);
  for (const record of records) {
    if (record.name === "." || record.name === "") continue;
    const host = dnsName(record.name);
    addEndpoint(result, idForHost(host), host, record.port);
  }
  if (!Object.keys(result).length) throw new Error("No SRV peers");
  return result;
}
