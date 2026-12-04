#!/usr/bin/env node
/**
 * One-time database setup for the lite (Vercel + Neon) deployment.
 *
 *   npm run db:setup     (reads DATABASE_URL_UNPOOLED, else DATABASE_URL)
 *
 * 1. Applies db/schema.sql if the database is empty (no `companies` table yet).
 *    Safe to re-run: an already-set-up database is left untouched.
 * 2. Creates the platform super admin from SUPER_ADMIN_USERNAME /
 *    SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD, if those are set and no super
 *    admin exists yet.
 *
 * Reads .env.local / .env from apps/web if present (the vars can also just be
 * exported in the shell).
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import bcrypt from "bcryptjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const f of [".env.local", ".env"]) {
  const p = path.join(root, f);
  if (existsSync(p) && typeof process.loadEnvFile === "function") process.loadEnvFile(p);
}

// Schema changes go over the direct (non-pooled) connection when there is one —
// `neon env pull` writes it as DATABASE_URL_UNPOOLED; the app itself uses the
// pooled DATABASE_URL.
const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Copy your Neon connection string into apps/web/.env.local or export it.");
  process.exit(1);
}

const PLATFORM_COMPANY_ID = "00000000-0000-0000-0000-0000000000ff";
const sql = postgres(url, {
  max: 1,
  prepare: false,
  onnotice: () => {},
  ssl: /sslmode=require|neon\.tech/.test(url) ? "require" : false,
});

try {
  const [{ exists }] = await sql`SELECT to_regclass('public.companies') IS NOT NULL AS exists`;
  if (exists) {
    console.log("✓ Schema already present — skipping db/schema.sql");
  } else {
    const ddl = readFileSync(path.join(root, "db", "schema.sql"), "utf8");
    await sql.begin((tx) => tx.unsafe(ddl));
    console.log("✓ Applied db/schema.sql");
  }

  const { SUPER_ADMIN_USERNAME: u, SUPER_ADMIN_EMAIL: e, SUPER_ADMIN_PASSWORD: p } = process.env;
  const [existing] = await sql`SELECT username FROM users WHERE role = 'super_admin' LIMIT 1`;
  if (existing) {
    console.log(`✓ Super admin already exists (${existing.username})`);
  } else if (u && e && p) {
    if (p.length < 8) throw new Error("SUPER_ADMIN_PASSWORD must be at least 8 characters");
    await sql`INSERT INTO companies (id, name) VALUES (${PLATFORM_COMPANY_ID}, 'Qlens Platform') ON CONFLICT (id) DO NOTHING`;
    const hash = await bcrypt.hash(p, 10);
    await sql`
      INSERT INTO users (company_id, username, email, role, password_hash)
      VALUES (${PLATFORM_COMPANY_ID}, ${u.trim()}, ${e.trim().toLowerCase()}, 'super_admin', ${hash})`;
    console.log(`✓ Created super admin '${u.trim()}'`);
  } else {
    console.log("• No super admin yet — set SUPER_ADMIN_USERNAME / SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD and re-run to create one (optional).");
  }
  console.log("Done. Open the app and use “Get access” to register your company.");
} catch (err) {
  console.error("✗ Setup failed:", err.message ?? err);
  process.exitCode = 1;
} finally {
  await sql.end();
}
