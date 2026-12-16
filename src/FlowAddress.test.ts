import { describe, expect, it } from "vitest";
import { connectionEndpoint } from "./FlowAddress";

describe("connection endpoints", () => {
  it("uses the host when available and preserves IPv6 port boundaries", () => {
    const ip = "2001:db8::1";
    expect(connectionEndpoint({ host: "example.org", ip, port: 443 })).toBe("example.org:443");
    expect(connectionEndpoint({ host: "", ip, port: 443 })).toBe("[2001:db8::1]:443");
    expect(connectionEndpoint({ host: "[" + ip + "]", ip, port: 443 })).toBe("[2001:db8::1]:443");
  });

  it("does not print an empty address or port zero", () => {
    expect(connectionEndpoint({ host: "example.org", ip: "", port: 0 })).toBe("example.org");
    expect(connectionEndpoint({ host: "", ip: "", port: 0 })).toBe("Нет адреса");
    expect(connectionEndpoint({ host: "", ip: "", port: 53 })).toBe("Порт 53");
  });
});
