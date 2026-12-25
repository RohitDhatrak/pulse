import { EventEmitter } from "node:events";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { type Db, errorText } from "./db";
import { withUserLock } from "./worker";

/** A pool whose one client can be dropped mid-run, as a server closing the connection does. */
function droppingPool() {
  let dropped = false;
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(async () => {
      if (dropped) throw new Error("Client has encountered a connection error and is not queryable");
      return { rows: [{ ok: true }] };
    }),
    release: vi.fn(),
  });
  const pool = Object.assign(Object.create(pg.Pool.prototype), { connect: async () => client });
  const drop = () => {
    dropped = true;
    client.emit("error", new Error("Connection terminated unexpectedly")); // throws with no listener
  };
  return { db: { $client: pool } as unknown as Db, client, drop };
}

describe("withUserLock on a dropped connection", () => {
  it("finishes the run and discards the connection", async () => {
    const { db, client, drop } = droppingPool();
    expect(await withUserLock(db, 1, async () => drop())).toBe(true);
    expect(client.release).toHaveBeenCalledWith(expect.objectContaining({ message: "Connection terminated unexpectedly" }));
  });

  it("keeps the run's own error", async () => {
    const { db, drop } = droppingPool();
    await expect(withUserLock(db, 1, async () => (drop(), Promise.reject(new Error("boom"))))).rejects.toThrow("boom");
  });

  it("returns a healthy connection to the pool", async () => {
    const { db, client } = droppingPool();
    await withUserLock(db, 1, async () => {});
    expect(client.release).toHaveBeenCalledWith(undefined);
  });
});

it("errorText adds the cause's code and message", () => {
  const cause = Object.assign(new Error("terminating connection"), { code: "57P01" });
  expect(errorText(new Error("Failed query: select 1", { cause }))).toBe("Failed query: select 1\ncause: 57P01 terminating connection");
  expect(errorText(new Error("boom"))).toBe("boom");
});
