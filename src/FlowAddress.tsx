import type { ActiveConnection } from "./api";

export function connectionEndpoint({ host, ip, port }: Pick<ActiveConnection, "host" | "ip" | "port">) {
  const address = host || ip;
  if (!address) return port ? "Порт " + port : "Нет адреса";
  const ipv6 = address.includes(":") && !address.startsWith("[");
  return (ipv6 ? "[" + address + "]" : address) + (port ? ":" + port : "");
}

/** Leave the port and IPv6 closing bracket visible even when the host is shortened. */
export function FlowAddress({ endpoint }: { endpoint: string }) {
  const suffix = endpoint.match(/\]?:\d+$/)?.[0] ?? "";
  const host = endpoint.slice(0, endpoint.length - suffix.length);
  return <span className="flow-address" dir="ltr"><span>{host}</span>{suffix}</span>;
}
