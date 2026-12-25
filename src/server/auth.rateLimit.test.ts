// The sign-in limit is per client IP, so only a header the server's own proxy sets may name the client.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAuth } from "./auth";
import { type Config, parseConfig } from "./config";
import { freshDb } from "./testing";

const h = vi.hoisted(() => ({ cfg: undefined as unknown }));
vi.mock("./config", async (orig) => ({ ...(await orig<object>()), getConfig: () => h.cfg as Config }));

const env = { DATA_SOURCE: "google", GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "cs", BETTER_AUTH_SECRET: "x".repeat(32), APP_URL: "https://pulse.example.com" };

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production"); // the limiter is off in tests
  await freshDb();
});
afterEach(() => vi.unstubAllEnvs());

/** Eight wrong-password attempts; `ip` gives each one's headers. */
async function attempts(ip: (i: number) => Record<string, string>) {
  const out: number[] = [];
  for (let i = 0; i < 8; i++) {
    const res = await getAuth().handler(
      new Request("https://pulse.example.com/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://pulse.example.com", ...ip(i) },
        body: JSON.stringify({ email: "a@example.com", password: "wrong-password" }),
      }),
    );
    out.push(res.status);
  }
  return out;
}
const blocked = (s: number[]) => s.filter((x) => x === 429).length;

it("a made-up cf-connecting-ip doesn't start a new count", async () => {
  h.cfg = parseConfig(env);
  expect(blocked(await attempts((i) => ({ "cf-connecting-ip": `203.0.113.${i + 1}`, "x-forwarded-for": "198.51.100.7" })))).toBe(3);
});

it("CLIENT_IP_HEADER=cf-connecting-ip counts by Cloudflare's address, whatever x-forwarded-for says", async () => {
  h.cfg = parseConfig({ ...env, CLIENT_IP_HEADER: "cf-connecting-ip" });
  expect(blocked(await attempts((i) => ({ "cf-connecting-ip": "203.0.113.1", "x-forwarded-for": `198.51.100.${i + 1}` })))).toBe(3);
  expect(blocked(await attempts((i) => ({ "cf-connecting-ip": `203.0.113.${i + 10}` })))).toBe(0);
});
