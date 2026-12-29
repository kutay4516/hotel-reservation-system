import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Pool } = pg;
const here = path.dirname(fileURLToPath(import.meta.url));
const pool = new Pool({ connectionString: process.env.DATABASE_URL || "postgres://hotel_app:local-only-change-this@localhost:5432/hotel_reservations" });
const schema = fs.readFileSync(path.join(here, "schema.sql"), "utf8");
await pool.query(schema);
await pool.end();
console.log("PostgreSQL schema is ready.");
