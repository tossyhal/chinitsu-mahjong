import { describe, expect, it } from "vitest";
import gateway from "./index";

describe("gateway", () => {
  it("responds to a health request", async () => {
    const response = await gateway.fetch(new Request("http://localhost/api/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("rejects other methods on the health endpoint", async () => {
    const response = await gateway.fetch(
      new Request("http://localhost/api/health", { method: "POST" }),
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  it("does not report unknown paths as healthy", async () => {
    const response = await gateway.fetch(new Request("http://localhost/api/unknown"));

    expect(response.status).toBe(404);
  });
});
