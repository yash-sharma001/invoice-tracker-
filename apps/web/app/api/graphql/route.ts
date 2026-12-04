import { readFileSync } from "node:fs";
import path from "node:path";
import { graphql } from "graphql";
import { makeExecutableSchema } from "@graphql-tools/schema";
import { cookies } from "next/headers";
import { resolvers } from "@/server/resolvers";
import { requestContext, SESSION_COOKIE } from "@/server/auth";
import { verifyHS256 } from "@/server/jwt";
import { sessionSecret } from "@/server/session";
import { logSecurityEvent } from "@/server/audit";

/**
 * The browser's Apollo client posts the frontend's GraphQL operations here.
 * Every request needs a valid session cookie (set by /api/login); resolvers
 * then run plain SQL scoped to the session's company (server/resolvers.ts).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const typeDefs = readFileSync(path.join(process.cwd(), "graphql/schema.graphql"), "utf8");
const schema = makeExecutableSchema({ typeDefs, resolvers });

const unauthenticated = (message: string) =>
  Response.json({ errors: [{ message, extensions: { code: "UNAUTHENTICATED" } }] });

export async function POST(req: Request) {
  let body: { query?: string; variables?: Record<string, unknown>; operationName?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ errors: [{ message: "Empty or invalid request body" }] }, { status: 400 });
  }
  const { query, variables, operationName } = body;
  if (typeof query !== "string") {
    return Response.json({ errors: [{ message: "Missing GraphQL query" }] }, { status: 400 });
  }

  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return unauthenticated("Sign in to continue.");
  const claims = verifyHS256(token, sessionSecret());
  if (!claims) {
    logSecurityEvent("invalid_session", { reason: "bad_or_expired_token" });
    return unauthenticated("Your session has expired or is invalid — sign in again.");
  }

  const result = await requestContext.run({ claims }, () =>
    graphql({ schema, source: query, variableValues: variables, operationName }),
  );
  return Response.json(result);
}
