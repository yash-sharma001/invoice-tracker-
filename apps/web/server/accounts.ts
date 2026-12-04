/**
 * Companies, users, invites and passwords — the TypeScript port of
 * services/auth-service/app/users.py, with credentials stored here (bcrypt)
 * instead of in Keycloak. Every function takes company_id explicitly.
 */
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { sql } from "./db";
import { sendEmail } from "./email";

export const PLATFORM_COMPANY_ID = "00000000-0000-0000-0000-0000000000ff";
const ALLOWED_ROLES = new Set(["finance_user", "approver", "admin"]);
/** Active seats per company — also enforced by the users_seat_limit trigger. */
export const SEAT_LIMITS: Record<string, number> = { admin: 1, finance_user: 2, approver: 2 };
const SEAT_MSG = (role: string) => `no free ${role} seat — deactivate an existing ${role} first`;
const INVITE_TTL_DAYS = 7;
const MIN_PASSWORD_LENGTH = 8;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MINUTES = 15;

export interface User {
  id: string;
  company_id: string;
  username: string;
  email: string;
  role: string;
}

/** A user-facing validation problem (-> HTTP 400). */
export class AccountError extends Error {}

const pgCode = (e: unknown) => (e as { code?: string })?.code;

function checkPassword(password: string) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new AccountError(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
}

// ---- login -------------------------------------------------------------------

let DUMMY_HASH: string | undefined;

/** Verifies username + password. Locks the account for 15 minutes after 5
 * consecutive failures (Keycloak's brute-force protection used to do this).
 * Returns null on any failure — callers show one generic message. */
export async function authenticate(username: string, password: string): Promise<User | null> {
  const name = String(username ?? "").trim();
  if (!name || !password) return null;
  const [row] = await sql`
    SELECT u.id, u.company_id, u.username, u.email, u.role, u.password_hash, u.locked_until
    FROM users u JOIN companies c ON c.id = u.company_id
    WHERE lower(u.username) = lower(${name}) AND u.is_active AND c.status = 'active'
    LIMIT 1`;
  if (!row || !row.password_hash) {
    // Same cost as a real check, so response time doesn't reveal which usernames exist.
    DUMMY_HASH ??= await bcrypt.hash("not-a-real-password", 10);
    await bcrypt.compare(password, DUMMY_HASH);
    return null;
  }
  if (row.locked_until && new Date(row.locked_until) > new Date()) return null;
  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) {
    await sql`
      UPDATE users SET
        failed_logins = failed_logins + 1,
        locked_until = CASE WHEN failed_logins + 1 >= ${MAX_FAILED_LOGINS}
                            THEN now() + make_interval(mins => ${LOCKOUT_MINUTES}) END
      WHERE id = ${row.id}`;
    return null;
  }
  await sql`UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ${row.id}`;
  return { id: row.id, company_id: row.company_id, username: row.username, email: row.email, role: row.role };
}

/** Current role/company for an existing session (refresh) — null if the
 * user or company has since been deactivated. */
export async function lookupUser(username: string): Promise<User | null> {
  const [row] = await sql`
    SELECT u.id, u.company_id, u.username, u.email, u.role
    FROM users u JOIN companies c ON c.id = u.company_id
    WHERE u.username = ${username} AND u.is_active AND c.status = 'active' LIMIT 1`;
  return (row as User | undefined) ?? null;
}

// ---- users -------------------------------------------------------------------

export async function listUsers(companyId: string) {
  const rows = await sql`
    SELECT username, email, role, is_active FROM users WHERE company_id = ${companyId} ORDER BY created_at`;
  return rows.map((r) => ({ username: r.username, email: r.email, role: r.role, active: r.is_active }));
}

export async function setUserActive(companyId: string, username: string, active: boolean) {
  let rows;
  try {
    rows = await sql`
      UPDATE users SET is_active = ${active}
      WHERE company_id = ${companyId} AND username = ${username} AND role <> 'super_admin'
      RETURNING username, email, role, is_active`;
  } catch (e) {
    if (pgCode(e) === "23514") throw new AccountError("that role's seats are full — deactivate another user of the same role first");
    throw e;
  }
  const row = rows[0];
  if (!row) throw new AccountError(`user '${username}' not found`);
  return { username: row.username, email: row.email, role: row.role, active: row.is_active };
}

export async function createUser(
  companyId: string,
  username: string,
  password: string,
  role: string,
  email: string,
): Promise<User> {
  const name = String(username ?? "").trim();
  const mail = String(email ?? "").trim().toLowerCase();
  if (!name) throw new AccountError("username is required");
  if (!/^[A-Za-z0-9._@-]{3,64}$/.test(name)) {
    throw new AccountError("username must be 3–64 characters: letters, digits, . _ @ -");
  }
  checkPassword(password);
  if (!ALLOWED_ROLES.has(role) && role !== "super_admin") throw new AccountError(`unsupported role: ${role}`);
  if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new AccountError("email is not valid");

  const [taken] = await sql`SELECT 1 FROM users WHERE lower(username) = lower(${name})`;
  if (taken) throw new AccountError(`username '${name}' is already taken`);
  const hash = await bcrypt.hash(password, 10);
  try {
    const [row] = await sql`
      INSERT INTO users (company_id, username, email, role, password_hash)
      VALUES (${companyId}, ${name}, ${mail}, ${role}, ${hash})
      RETURNING id, company_id, username, email, role`;
    return row as User;
  } catch (e) {
    if (pgCode(e) === "23505") throw new AccountError(`email '${mail}' already has an account (or the username is taken)`);
    if (pgCode(e) === "23514") throw new AccountError(SEAT_MSG(role));
    throw e;
  }
}

/** Sign-up: a brand-new company plus its first (admin) user, atomically. */
export async function registerCompany(companyName: string, username: string, password: string, email: string) {
  const company = String(companyName ?? "").trim();
  if (!company) throw new AccountError("company name is required");
  checkPassword(password);
  return sql.begin(async (tx) => {
    const [c] = await tx`INSERT INTO companies (name) VALUES (${company}) RETURNING id, name`;
    const name = String(username ?? "").trim();
    const mail = String(email ?? "").trim().toLowerCase();
    if (!name || !/^[A-Za-z0-9._@-]{3,64}$/.test(name)) {
      throw new AccountError("username must be 3–64 characters: letters, digits, . _ @ -");
    }
    if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new AccountError("email is not valid");
    const [taken] = await tx`SELECT 1 FROM users WHERE lower(username) = lower(${name})`;
    if (taken) throw new AccountError(`username '${name}' is already taken`);
    const hash = await bcrypt.hash(password, 10);
    try {
      const [u] = await tx`
        INSERT INTO users (company_id, username, email, role, password_hash)
        VALUES (${c.id}, ${name}, ${mail}, 'admin', ${hash})
        RETURNING id, company_id, username, email, role`;
      return { company: c, user: u as User };
    } catch (e) {
      if (pgCode(e) === "23505") throw new AccountError(`email '${mail}' already has an account`);
      throw e;
    }
  });
}

// ---- invites -----------------------------------------------------------------

export async function createInvite(companyId: string, invitedBy: string, email: string, role: string, webUrl: string) {
  const mail = String(email ?? "").trim().toLowerCase();
  if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new AccountError("email is not valid");
  if (!ALLOWED_ROLES.has(role)) throw new AccountError(`unsupported role: ${role}`);
  // Pending invites hold a seat too, so they fail here rather than at sign-up.
  const [{ n }] = await sql`
    SELECT (SELECT count(*) FROM users WHERE company_id = ${companyId} AND role = ${role} AND is_active)
         + (SELECT count(*) FROM invites WHERE company_id = ${companyId} AND role = ${role}
              AND accepted_at IS NULL AND expires_at > now()) AS n`;
  if (Number(n) >= SEAT_LIMITS[role]) throw new AccountError(SEAT_MSG(role));
  const token = randomBytes(32).toString("base64url");
  await sql`
    INSERT INTO invites (company_id, email, role, token, invited_by, expires_at)
    VALUES (${companyId}, ${mail}, ${role}, ${token}, ${invitedBy},
            now() + make_interval(days => ${INVITE_TTL_DAYS}))`;
  const [company] = await sql`SELECT name FROM companies WHERE id = ${companyId}`;
  const link = `${webUrl.replace(/\/$/, "")}/accept-invite?token=${token}`;
  await sendEmail({
    to: mail,
    subject: `You're invited to ${company?.name ?? "your team"} on Qlens`,
    text: `You've been invited to join ${company?.name ?? "a team"} on Qlens.\n\nAccept your invite:\n${link}\n\nThis link expires in ${INVITE_TTL_DAYS} days.`,
  });
  return { email: mail, role, invite_link: link };
}

export async function acceptInvite(token: string, username: string, password: string): Promise<User> {
  const [invite] = await sql`SELECT * FROM invites WHERE token = ${String(token ?? "")}`;
  if (!invite) throw new AccountError("invite not found");
  if (invite.accepted_at) throw new AccountError("invite already used");
  if (new Date(invite.expires_at) < new Date()) throw new AccountError("invite has expired");
  const user = await createUser(invite.company_id, username, password, invite.role, invite.email);
  await sql`UPDATE invites SET accepted_at = now() WHERE id = ${invite.id}`;
  return user;
}

// ---- platform (super_admin) --------------------------------------------------

/** Idempotent: creates the first super admin if none exists (db:setup / env). */
export async function bootstrapSuperAdmin(username: string, email: string, password: string) {
  const [exists] = await sql`SELECT 1 FROM users WHERE role = 'super_admin' LIMIT 1`;
  if (exists) return false;
  await sql`INSERT INTO companies (id, name) VALUES (${PLATFORM_COMPANY_ID}, 'Qlens Platform') ON CONFLICT (id) DO NOTHING`;
  await createUser(PLATFORM_COMPANY_ID, username, password, "super_admin", email);
  return true;
}

export async function platformOverview() {
  const [c] = await sql`
    SELECT count(*) FILTER (WHERE status = 'active')::int AS active,
           count(*) FILTER (WHERE status = 'suspended')::int AS suspended,
           count(*) FILTER (WHERE status = 'deleted')::int AS deleted
    FROM companies WHERE id <> ${PLATFORM_COMPANY_ID}`;
  const [u] = await sql`SELECT count(*)::int AS n FROM users WHERE is_active AND role <> 'super_admin'`;
  const [i] = await sql`SELECT count(*)::int AS n, COALESCE(sum(amount), 0) AS total FROM invoices`;
  const signups = await sql`
    SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month, count(*)::int AS n
    FROM companies WHERE id <> ${PLATFORM_COMPANY_ID} GROUP BY 1 ORDER BY 1 DESC LIMIT 12`;
  return {
    companies: { active: c.active, suspended: c.suspended, deleted: c.deleted },
    users: u.n,
    invoices: i.n,
    invoice_volume: Number(i.total),
    signups_by_month: [...signups].reverse().map((s) => ({ month: s.month, n: s.n })),
  };
}

export async function platformCompanies() {
  const rows = await sql`
    SELECT c.id, c.name, c.status, c.created_at,
      (SELECT count(*)::int FROM users u WHERE u.company_id = c.id AND u.is_active) AS users,
      (SELECT count(*)::int FROM invoices i WHERE i.company_id = c.id) AS invoices,
      (SELECT COALESCE(sum(amount), 0) FROM invoices i WHERE i.company_id = c.id) AS volume,
      (SELECT max(created_at) FROM invoices i WHERE i.company_id = c.id) AS last_activity,
      (SELECT username FROM users u WHERE u.company_id = c.id AND u.role = 'admin' AND u.is_active LIMIT 1) AS admin
    FROM companies c WHERE c.id <> ${PLATFORM_COMPANY_ID} ORDER BY c.created_at DESC`;
  return rows.map((r) => ({ ...r, volume: Number(r.volume) }));
}

export async function setCompanyStatus(companyId: string, status: string) {
  if (!["active", "suspended", "deleted"].includes(status)) throw new AccountError("bad status");
  const rows = await sql`
    UPDATE companies SET status = ${status}, deleted_at = CASE WHEN ${status} = 'deleted' THEN now() END
    WHERE id = ${companyId} AND id <> ${PLATFORM_COMPANY_ID} RETURNING id`;
  if (!rows.length) throw new AccountError("company not found");
}

export async function deleteUser(companyId: string, username: string) {
  const rows = await sql`
    DELETE FROM users WHERE company_id = ${companyId} AND username = ${username} AND role <> 'super_admin'
    RETURNING username`;
  if (!rows.length) throw new AccountError(`user '${username}' not found`);
}

export async function transferAdmin(companyId: string, newAdmin: string) {
  await sql.begin(async (tx) => {
    const [u] = await tx`
      SELECT id, role FROM users WHERE company_id = ${companyId} AND username = ${newAdmin} AND role <> 'super_admin'`;
    if (!u) throw new AccountError(`user '${newAdmin}' not found`);
    if (u.role === "admin") throw new AccountError("that user is already the admin");
    await tx`UPDATE users SET is_active = false WHERE company_id = ${companyId} AND role = 'admin' AND is_active`;
    await tx`UPDATE users SET role = 'admin', is_active = true WHERE id = ${u.id}`;
  });
}
