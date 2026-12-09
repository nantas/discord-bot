import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const ddl = readFileSync(new URL("./pre-v2-events.sql", import.meta.url), "utf8");
const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const fixtureValues: Record<string, Record<string, SQLInputValue>> = {
  event_cursor: { singleton: 1, consumerId: "fixture", persisted: 7, acknowledged: 5 },
  event_inbox: { pointer: "{}", status: "pending" },
  event_pr_broadcasts: { status: "sent" },
  bucket_entry_outbox: { ready: 1, payload: JSON.stringify({ text: "legacy searchable entry", eventTime: "2026-01-01T00:00:00Z" }) },
  transactions: { envelope: "{}", observed: "{}", object_kind: "issue", status: "queued" },
  runner_cleanup_queue: { role: "primary", mode: "close" },
  worktree_cleanup_queue: { status: "pending" },
  dialogue_turns: { status: "queued" },
  ledger_revision: { singleton: 1 },
};
const valuesByType: Record<string, SQLInputValue> = { TEXT: "fixture", INTEGER: 1, REAL: 1, BLOB: Buffer.from("fixture") };

/** Seed one row per ordinary table, recursively following the schema's foreign keys. */
function seedForeignKeys(db: DatabaseSync, tables: readonly string[]) {
  const pending = new Set(tables);
  const seeded = new Map<string, Record<string, SQLInputValue>>();
  function seed(table: string): Record<string, SQLInputValue> {
    const existing = seeded.get(table);
    if (existing) return existing;
    assert.ok(pending.delete(table), `Missing or cyclic parent table: ${table}`);
    const columns = db.prepare(`PRAGMA table_info(${identifier(table)})`).all();
    const row = new Map<string, SQLInputValue>();
    for (const column of columns) {
      const name = String(column.name);
      const override = fixtureValues[table]?.[name];
      if (override !== undefined) row.set(name, override);
      else if (column.pk || (column.notnull && column.dflt_value === null)) {
        const value = valuesByType[String(column.type)];
        assert.notEqual(value, undefined, `Missing fixture value for ${table}.${name}`);
        row.set(name, value);
      }
    }
    for (const fk of db.prepare(`PRAGMA foreign_key_list(${identifier(table)})`).all()) {
      assert.equal(typeof fk.to, "string", `Fixture needs an explicit referenced column on ${table}.${fk.from}`);
      const parent = seed(String(fk.table));
      const value = parent[String(fk.to)];
      assert.notEqual(value, undefined, `Missing parent value for ${table}.${fk.from}`);
      row.set(String(fk.from), value);
    }
    db.prepare(`INSERT INTO ${identifier(table)} (${[...row.keys()].map(identifier).join(", ")})
      VALUES (${[...row.keys()].map(() => "?").join(", ")})`).run(...row.values());
    const inserted = db.prepare(`SELECT * FROM ${identifier(table)}`).get();
    assert.ok(inserted);
    seeded.set(table, inserted);
    return inserted;
  }
  for (const table of tables) seed(table);
}

export function populatePreV2Events(path: string): void {
  using db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  db.exec(ddl);
  const tables = db.prepare("PRAGMA table_list").all().filter(row => row.schema === "main" && !String(row.name).startsWith("sqlite_"));
  const ordinary = tables.filter(row => row.type === "table").map(row => String(row.name));
  assert.equal(ordinary.length, 39);
  assert.equal(tables.length, 45); // 39 application tables, one FTS5 virtual table and its five shadow tables.
  db.exec("BEGIN");
  seedForeignKeys(db, ordinary);
  db.exec("COMMIT");
  assert.equal(db.prepare("SELECT count(*) AS count FROM bucket_entry_fts WHERE bucket_entry_fts MATCH 'searchable'").get()?.count, 1);
  for (const { name } of tables) {
    assert.ok(Number(db.prepare(`SELECT count(*) AS count FROM ${identifier(String(name))}`).get()?.count) >= 1, `${name} must be populated`);
  }
  assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
}
