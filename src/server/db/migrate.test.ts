// Start-up: migrations that never ran stop the server, and a database still starting is waited for.
import { DrizzleQueryError } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { freshDb } from "../testing";
import { checkMigrations, type Db, migrateDb } from "./index";

const h = vi.hoisted(() => ({ migrate: vi.fn() }));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate: h.migrate }));

it("names a listed migration that was never applied; passes when all were", async () => {
  const db = await freshDb({ install: false });
  await checkMigrations(db);
  await expect(checkMigrations(db, [{ tag: "0099_from_another_branch", when: 1 }])).rejects.toThrow("0099_from_another_branch");
});

it("waits for a database that isn't up yet, whose code drizzle wraps", async () => {
  const db: Db = await freshDb({ install: false });
  h.migrate.mockRejectedValueOnce(new DrizzleQueryError("create schema", [], Object.assign(new Error("connect"), { code: "ECONNREFUSED" }))).mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await migrateDb(db);
  expect(h.migrate).toHaveBeenCalledTimes(2);
});
