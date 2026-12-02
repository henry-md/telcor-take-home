import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { developmentDatabase } from "../src/lib/dev-db-cache.ts";

afterEach(() => mock.restoreAll());

function client() {
  return { $disconnect: mock.fn(async () => {}) };
}

test("normal application reloads reuse the same client and pool", () => {
  const cache = {};
  const schema = {};
  const adapter = {};
  const create = mock.fn(client);
  const first = developmentDatabase(cache, [schema, adapter, "database-a"], create);
  assert.equal(developmentDatabase(cache, [schema, adapter, "database-a"], create), first);
  assert.equal(create.mock.calls.length, 1);
  assert.equal(first.$disconnect.mock.calls.length, 0);
});

test("a regenerated Prisma constructor replaces a stale schema client", () => {
  const cache = {};
  const adapter = {};
  const first = developmentDatabase(cache, [{}, adapter, "database-a"], client);
  const next = developmentDatabase(cache, [{}, adapter, "database-a"], client);
  assert.notEqual(next, first);
  assert.equal(first.$disconnect.mock.calls.length, 1);
  assert.equal(cache.client, next);
});

test("connection or adapter changes replace the pool", () => {
  const cache = {};
  const schema = {};
  const adapter = {};
  const first = developmentDatabase(cache, [schema, adapter, "database-a"], client);
  const second = developmentDatabase(cache, [schema, adapter, "database-b"], client);
  const third = developmentDatabase(cache, [schema, {}, "database-b"], client);
  assert.notEqual(first, second);
  assert.notEqual(second, third);
  assert.equal(first.$disconnect.mock.calls.length, 1);
  assert.equal(second.$disconnect.mock.calls.length, 1);
});

test("an unversioned legacy client is retired rather than reused", () => {
  const legacy = client();
  const cache = { client: legacy };
  const next = developmentDatabase(cache, ["current-schema"], client);
  assert.notEqual(next, legacy);
  assert.equal(legacy.$disconnect.mock.calls.length, 1);
});

test("failed creation leaves the current client available", () => {
  const cache = {};
  const first = developmentDatabase(cache, ["schema-a"], client);
  assert.throws(() => developmentDatabase(cache, ["schema-b"], () => { throw new Error("Unavailable"); }));
  assert.equal(cache.client, first);
  assert.deepEqual(cache.identity, ["schema-a"]);
  assert.equal(first.$disconnect.mock.calls.length, 0);
});

test("retirement errors cannot expose connection configuration or reject the new client", async () => {
  const warning = mock.method(console, "warn", () => {});
  const previous = { $disconnect: async () => { throw new Error("private connection details"); } };
  const cache = { client: previous };
  const next = developmentDatabase(cache, ["new-schema"], client);
  await Promise.resolve();
  assert.equal(cache.client, next);
  assert.deepEqual(warning.mock.calls[0].arguments, ["A retired database connection pool could not be closed."]);
});
