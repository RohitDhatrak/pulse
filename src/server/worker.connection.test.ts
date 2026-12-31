import { EventEmitter } from "node:events";
import { DrizzleQueryError } from "drizzle-orm";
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
  // The lock's own pool is made from this one's options; both hand out this client.
  vi.spyOn(pg.Pool.prototype, "connect").mockImplementation(async () => client);
  const pool = new pg.Pool();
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

describe("withUserLock with many runs", () => {
  it("never holds the app pool's connections, runs four at once and lets the rest wait; a live pull gives up instead", async () => {
    const free: ((c: unknown) => void)[] = [];
    let out = 0;
    // A pool of `max` connections, as pg's: connect() waits while all are out.
    vi.spyOn(pg.Pool.prototype, "connect").mockImplementation(async function (this: pg.Pool) {
      expect(this.options.max).toBe(4);
      const client = Object.assign(new EventEmitter(), {
        query: async () => ({ rows: [{ ok: true }] }),
        release: () => {
          out--;
          free.shift()?.(undefined);
        },
      });
      if (out >= 4) await new Promise((r) => free.push(r));
      out++;
      return client;
    } as never);
    vi.spyOn(pg.Pool.prototype, "totalCount", "get").mockImplementation(() => out);
    vi.spyOn(pg.Pool.prototype, "idleCount", "get").mockImplementation(() => 0);
    const db = { $client: new pg.Pool({ max: 10 }) } as unknown as Db;
    let going = 0;
    let most = 0;
    const run = async () => {
      most = Math.max(most, ++going);
      await new Promise((r) => setTimeout(r, 20));
      going--;
    };
    const all = Array.from({ length: 10 }, (_, i) => withUserLock(db, i, run));
    await new Promise((r) => setTimeout(r, 5));
    expect(await withUserLock(db, 99, run, { queue: false })).toBe(false);
    expect(await Promise.all(all)).toEqual(Array(10).fill(true));
    expect(most).toBe(4);
    vi.restoreAllMocks();
  });
});

it("errorText leaves out a failed query's values, in the message and in Postgres's own", () => {
  const cause = Object.assign(new Error('invalid input syntax for type integer: "71.5"'), { code: "22P02" });
  const text = errorText(new DrizzleQueryError("insert into daily_metrics values ($1)", ["71.5"], cause));
  expect(text).toBe("Failed query: insert into daily_metrics values ($1)\ncause: 22P02");
});

it("errorText adds the cause's code and message", () => {
  const cause = Object.assign(new Error("terminating connection"), { code: "57P01" });
  expect(errorText(new Error("Failed query: select 1", { cause }))).toBe("Failed query: select 1\ncause: 57P01 terminating connection");
  expect(errorText(new Error("boom"))).toBe("boom");
});
