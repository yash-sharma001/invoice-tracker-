import { AsyncLocalStorage } from "node:async_hooks";
import { GraphQLError } from "graphql";
import type { Claims } from "./jwt";
import { logSecurityEvent } from "./audit";

/** httpOnly cookie the session JWT is kept in — set/read only by the api/* routes. */
export const SESSION_COOKIE = "it_session";

/** Per-request store for the verified JWT claims (set by app/api/graphql/route.ts). */
export const requestContext = new AsyncLocalStorage<{ claims: Claims | null }>();

export const currentClaims = (): Claims | null =>
  requestContext.getStore()?.claims ?? null;

/** The signed-in caller's company_id — every SQL query in server/resolvers.ts filters by it. */
export function myCompanyId(): string | null {
  return currentClaims()?.companyId || null;
}

/** Gate a resolver on role. No session at all is rejected too. */
export function requireRole(...roles: string[]): void {
  const claims = currentClaims();
  if (!claims) {
    throw new GraphQLError("Sign in to continue.", { extensions: { code: "UNAUTHENTICATED" } });
  }
  if (!roles.includes(claims.role)) {
    logSecurityEvent(
      "forbidden_role",
      { user: claims.user, role: claims.role, requiredRoles: roles },
      claims.companyId || null,
    );
    throw new GraphQLError(`Needs role: ${roles.join(" or ")} (you are ${claims.role})`, {
      extensions: { code: "FORBIDDEN" },
    });
  }
}
