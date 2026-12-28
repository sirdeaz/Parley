import { describe, expect, it } from "vitest";
import { initialHermes, hermesEndpoint, hermesRouteCommand, hermesSetupPrompt, httpBase } from "./templates";

const gateway = { ...initialHermes, gateway: "https://hermes.example/gateway/" };
describe("Hermes guide", () => {
  it("uses the default or dedicated gateway path, and binds multiplexed routes to a profile", () => {
    expect(hermesEndpoint(gateway).url).toBe("https://hermes.example/gateway/webhooks/parley");
    const dedicated = { ...gateway, topology: "dedicated" as const, profile: "luke" };
    expect(hermesEndpoint(dedicated).url).toBe("https://hermes.example/gateway/webhooks/parley");
    expect(hermesRouteCommand(dedicated, "whsec_TEST")).toContain("hermes -p 'luke' webhook subscribe 'parley'");
    const multiplex = { ...gateway, topology: "multiplex" as const, profile: "luke", route: "broker" };
    expect(hermesEndpoint(multiplex).url).toBe("https://hermes.example/gateway/p/luke/webhooks/broker");
    expect(hermesRouteCommand(multiplex, "whsec_TEST")).toContain("hermes webhook subscribe 'broker' --route-profile 'luke'");
  });
  it("rejects malformed or credential-bearing addresses, missing profiles and unsafe route names", () => {
    for (const address of ["", "ftp://h", "https://user:pass@h", "https://h?token=x", "https://h#x"]) {
      expect(httpBase(address)).toBeNull();
      expect(hermesEndpoint({ ...gateway, gateway: address }).url).toBeNull();
    }
    expect(hermesEndpoint({ ...gateway, topology: "multiplex", profile: "" }).url).toBeNull();
    expect(hermesEndpoint({ ...gateway, route: "x/../y" }).url).toBeNull();
    expect(hermesRouteCommand({ ...gateway, profile: "bad';", topology: "dedicated" }, "whsec_TEST")).toBeNull();
  });
  it("generates a non-secret prompt and treats the ping as a no-op, not a real message", () => {
    const prompt = hermesSetupPrompt(gateway, "https://parley.example/");
    expect(prompt).toContain("https://parley.example/mcp");
    expect(prompt).toContain("Parley auto-approval governs delivery");
    expect(prompt).not.toContain("whsec_TEST");
    expect(prompt).not.toContain("pty_TEST");
    expect(hermesRouteCommand(gateway, "whsec_TEST")).toContain("msg_test");
    expect(hermesRouteCommand(gateway, "whsec_TEST")).not.toContain("{payload}");
    expect(hermesSetupPrompt(gateway, "https://user:secret@parley.example")).toBeNull();
  });
});
