import { reserveRequest } from "./demo-limits.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { database, transaction } from "./database.ts";
import { seedRouting } from "./db/fixtures.ts";

export const sessionSeconds = 24 * 60 * 60;
export const cookieName = process.env.NODE_ENV === "production" ? "__Host-aplogs" : "aplogs_session";
const sourceIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

function cookieToken(request: NextRequest) {
  return request.cookies.get(cookieName)?.value;
}

export function isDemoMutation(request: NextRequest) {
  // A custom header keeps cross origin forms from creating sessions or replacing keys.
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (request.headers.get("x-aplogs-demo") !== "1" || (site && site !== "same-origin")) return false;
  // Next normalizes loopback addresses to localhost in nextUrl, but browsers send the original host.
  const host = request.headers.get("host") ?? request.nextUrl.host;
  return !origin || origin === `https://${host}` || origin === `${request.nextUrl.protocol}//${host}`;
}

export async function currentSession(request: NextRequest): Promise<string | null> {
  const token = cookieToken(request);
  if (!token || !/^aps_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const { rows } = await database().query(
    "SELECT id FROM demo_sessions WHERE token_hash = $1 AND expires_at > clock_timestamp()",
    [digest(token)],
  );
  const session = rows[0]?.id;
  if (session) await reserveRequest(request.method === "GET" ? "read" : "control", session);
  return session ?? null;
}

export async function createSession() {
  const id = randomUUID();
  const token = `aps_${randomBytes(32).toString("base64url")}`;
  return transaction(async (client) => {
    await reserveRequest("creation", "public", client);
    await client.query("DELETE FROM demo_request_windows WHERE resets_at <= statement_timestamp()");
    await client.query(`
      INSERT INTO demo_sessions (id, token_hash, expires_at)
      VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second')
    `, [id, digest(token), sessionSeconds]);
    await seedRouting(client, id);
    return { id, token };
  });
}

export async function issueSourceKey(sessionId: string, sourceId: string) {
  if (!sourceIdPattern.test(sourceId)) return null;
  const key = `apk_${randomBytes(32).toString("base64url")}`;
  const result = await database().query(`
    UPDATE sources s SET key_hash = $3
    FROM demo_sessions d
    WHERE s.session_id = d.id AND d.id = $1 AND s.id = $2 AND d.expires_at > clock_timestamp()
  `, [sessionId, sourceId, digest(key)]);
  return result.rowCount === 1 ? key : null;
}

export interface SourceScope {
  sessionId: string;
  sourceId: string;
}

export async function authenticateSource(request: NextRequest, sourceId: string): Promise<SourceScope | null> {
  const bearer = /^Bearer (apk_[A-Za-z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
  if (!sourceIdPattern.test(sourceId)) return null;

  const token = cookieToken(request);
  // A session can send from its own lab after reload. Explicit credentials always have to match.
  const demo = request.method === "POST" && token && !request.headers.has("authorization") && isDemoMutation(request);
  if (!bearer && !demo) return null;

  const { rows } = await database().query<{ session_id: string; id: string }>(`
    SELECT s.session_id, s.id
    FROM sources s JOIN demo_sessions d ON s.session_id = d.id
    WHERE s.id = $1 AND d.expires_at > clock_timestamp()
      AND (s.key_hash = $2 OR ($2::bytea IS NULL AND d.token_hash = $3))
      AND ($3::bytea IS NULL OR d.token_hash = $3)
  `, [sourceId, bearer ? digest(bearer[1]) : null, token === undefined ? null : digest(token)]);
  const source = rows[0];
  if (source) await reserveRequest(request.method === "POST" ? "ingress" : "read", source.session_id);
  return source ? { sessionId: source.session_id, sourceId: source.id } : null;
}
