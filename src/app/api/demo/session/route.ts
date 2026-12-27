import { DemoLimit } from "../../../../demo-limits.ts";
import { type NextRequest, NextResponse } from "next/server.js";
import { cookieName, createSession, currentSession, isDemoMutation, sessionSeconds } from "../../../../auth.ts";
import { database } from "../../../../database.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

async function sessionResponse(request: NextRequest, create: boolean) {
  try {
    const existing = await currentSession(request);
    if (!existing && !create) return Response.json({ error: "Session required" }, { status: 401, headers });
    const fresh = existing ? null : await createSession();
    const { rows } = await database().query(`
      SELECT d.expires_at, s.id, s.name, s.key_hash IS NOT NULL AS has_key,
        (
          SELECT json_object_agg(dest.receiver, dest.mode ORDER BY dest.receiver DESC)
          FROM subscriptions sub
          JOIN destinations dest ON (sub.session_id, sub.destination_id) = (dest.session_id, dest.id)
          WHERE sub.session_id = s.session_id AND sub.source_id = s.id
        ) AS modes
      FROM demo_sessions d JOIN sources s ON s.session_id = d.id
      WHERE d.id = $1 AND d.expires_at > clock_timestamp() AND s.name = 'Demo Store'
    `, [existing ?? fresh?.id]);
    const row = rows[0];
    if (!row) return Response.json({ error: "Session unavailable" }, { status: 401, headers });

    const response = NextResponse.json({
      expiresAt: row.expires_at,
      source: { id: row.id, name: row.name, hasKey: row.has_key },
      receivers: Object.keys(row.modes ?? {}),
      receiverModes: row.modes ?? {},
    }, { headers, status: fresh ? 201 : 200 });
    if (fresh) {
      response.cookies.set(cookieName, fresh.token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        path: "/",
        maxAge: sessionSeconds,
      });
    }
    return response;
  } catch (cause) {
    if (cause instanceof DemoLimit) return cause.response();
    return Response.json({ error: "Demo unavailable" }, { status: 503, headers });
  }
}

export function GET(request: NextRequest) {
  return sessionResponse(request, false);
}

export function POST(request: NextRequest) {
  if (!isDemoMutation(request)) return Response.json({ error: "Invalid request" }, { status: 403, headers });
  return sessionResponse(request, true);
}
