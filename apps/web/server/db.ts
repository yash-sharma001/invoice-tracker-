/**
 * The one Postgres connection (Neon in production, any Postgres locally).
 * Replaces Hasura: every query is plain SQL through `sql`, and EVERY query
 * on a business table must filter by company_id explicitly — there is no
 * row-level permission layer underneath any more.
 *
 * Rows come back snake_case, exactly like Hasura returned them, so the
 * mappers in server/mappers.ts are reused unchanged:
 *   - numeric      -> string   (mappers already num() them)
 *   - date         -> "YYYY-MM-DD" string
 *   - timestamptz  -> ISO-8601 string
 */
import postgres from "postgres";

const url = process.env.DATABASE_URL;

const asString = (oid: number) => ({
  to: oid,
  from: [oid],
  serialize: (x: unknown) => String(x),
  parse: (x: string) => x,
});

// postgres.js only connects on the first real query, so building SQL fragments
// at import time (e.g. during `next build`) is fine without a URL; a query
// then fails with a host name that says what's wrong.
const MISSING = "postgres://unset@DATABASE_URL-is-not-set.invalid:5432/none";

function connect() {
  if (!url) console.error("DATABASE_URL is not set — database queries will fail.");
  return postgres(url || MISSING, {
    // Serverless: few connections per instance; Neon's pooled endpoint
    // (-pooler host) multiplexes them. prepare:false keeps it pgbouncer-safe.
    max: Number(process.env.DB_POOL_MAX ?? 5),
    prepare: false,
    idle_timeout: 20,
    connect_timeout: 15,
    ssl: url && /sslmode=require|neon\.tech/.test(url) ? "require" : false,
    types: {
      date: asString(1082),
      timestamp: { ...asString(1114), parse: (x: string) => new Date(x + "Z").toISOString() },
      timestamptz: { ...asString(1184), parse: (x: string) => new Date(x).toISOString() },
    },
    onnotice: () => {},
  });
}

type Sql = ReturnType<typeof connect>;

// Created on first use (so `next build` never needs DATABASE_URL) and reused
// across hot reloads in dev and across invocations of a warm serverless instance.
const g = globalThis as unknown as { __sql?: Sql };
const client = (): Sql => (g.__sql ??= connect());

/** Use as a tagged template — sql`select ... where company_id = ${id}` — or
 * sql.begin(...), sql.unsafe(...), sql(rows) like the postgres.js client. */
export const sql: Sql = new Proxy(function () {} as unknown as Sql, {
  apply: (_t, _this, args) => (client() as any)(...args),
  get: (_t, prop) => {
    const v = (client() as any)[prop];
    return typeof v === "function" ? v.bind(client()) : v;
  },
});
