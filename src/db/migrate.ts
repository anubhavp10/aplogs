import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { database } from "../database.ts";

const directory = new URL("./migrations/", import.meta.url);

export async function migrate(db: Pool) {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Two workers can overlap during a deploy, so only one gets to change the schema.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('aplogs.migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);
    const { rows } = await client.query("SELECT filename, checksum FROM schema_migrations ORDER BY filename");
    if (rows.length > files.length) throw new Error("Database has migrations missing from this build");

    for (const [i, filename] of files.entries()) {
      const sql = (await readFile(new URL(filename, directory), "utf8")).replaceAll("\r\n", "\n");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (i < rows.length) {
        if (rows[i].filename !== filename || rows[i].checksum !== checksum) {
          throw new Error(`Migration history differs at ${filename}`);
        }
        continue;
      }

      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)", [
        filename,
        checksum,
      ]);
    }
    await client.query("COMMIT");
    return files.slice(rows.length);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (import.meta.main) {
  const db = database();
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `Applied ${applied.join(", ")}` : "Schema is current");
  } finally {
    await db.end();
  }
}
