import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { database } from "./database.ts";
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
  return rows[0]?.id ?? null;
}

export async function createSession() {
  const id = randomUUID();
  const token = `aps_${randomBytes(32).toString("base64url")}`;
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO demo_sessions (id, token_hash, expires_at)
      VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second')
    `, [id, digest(token), sessionSeconds]);
    await seedRouting(client, id);
    await client.query("COMMIT");
    return { id, token };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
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

export async function authenticateSource(request: NextRequest, sourceId: string) {
  const bearer = /^Bearer (apk_[A-Za-z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
  if (!bearer || !sourceIdPattern.test(sourceId)) return null;

  const token = cookieToken(request);
  const { rows } = await database().query<{ session_id: string; id: string }>(`
    SELECT s.session_id, s.id
    FROM sources s JOIN demo_sessions d ON s.session_id = d.id
    WHERE s.id = $1 AND s.key_hash = $2 AND d.expires_at > clock_timestamp()
      AND ($3::bytea IS NULL OR d.token_hash = $3)
  `, [sourceId, digest(bearer[1]), token === undefined ? null : digest(token)]);
  const source = rows[0];
  return source ? { sessionId: source.session_id, sourceId: source.id } : null;
}
