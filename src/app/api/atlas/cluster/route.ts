import { NextRequest, NextResponse } from "next/server";
import { hasAtlasAdmin, env } from "@/lib/env";
import {
  AtlasAdminError,
  getClusterSummary,
  setClusterPaused,
} from "@/lib/atlas-admin";

// Atlas Admin API calls need node:crypto (digest auth) and must never be cached.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(e: unknown) {
  if (e instanceof AtlasAdminError) {
    return NextResponse.json(
      { configured: hasAtlasAdmin(), error: e.message, errorCode: e.errorCode ?? null },
      { status: e.status >= 400 && e.status < 600 ? e.status : 502 }
    );
  }
  const msg = (e as Error)?.name === "TimeoutError"
    ? "Timed out contacting the Atlas Admin API."
    : (e as Error)?.message || "Atlas Admin API request failed.";
  return NextResponse.json({ configured: hasAtlasAdmin(), error: msg }, { status: 502 });
}

/** Current state of the backend cluster (for the header control). */
export async function GET() {
  if (!hasAtlasAdmin()) {
    // Not an error: the control is simply hidden when not configured.
    return NextResponse.json({ configured: false });
  }
  try {
    const cluster = await getClusterSummary();
    return NextResponse.json({ configured: true, projectId: env.atlasProjectId, cluster });
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * Body: { "action": "resume" | "pause" } — the ONLY two operations allowed.
 * No admin token by design: the blast radius is limited to toggling the
 * paused flag of the single configured cluster.
 */
export async function POST(req: NextRequest) {
  let action: unknown;
  try {
    action = (await req.json())?.action;
  } catch {
    action = undefined;
  }
  if (action !== "resume" && action !== "pause") {
    return NextResponse.json(
      { error: 'Invalid action. Expected {"action": "resume"} or {"action": "pause"}.' },
      { status: 400 }
    );
  }
  if (!hasAtlasAdmin()) {
    return NextResponse.json(
      { configured: false, error: "Atlas Admin API is not configured." },
      { status: 503 }
    );
  }
  try {
    const current = await getClusterSummary();
    if (!current.supportsPause) {
      return NextResponse.json(
        {
          configured: true,
          cluster: current,
          error: `Cluster tier ${current.tier ?? "(unknown)"} doesn't support pause/resume.`,
        },
        { status: 409 }
      );
    }
    // Idempotent no-ops: don't send a PATCH that wouldn't change anything.
    if (action === "resume" && current.paused === false) {
      return NextResponse.json({ configured: true, cluster: current, noop: true });
    }
    if (action === "pause" && current.paused === true) {
      return NextResponse.json({ configured: true, cluster: current, noop: true });
    }
    const cluster = await setClusterPaused(action === "pause");
    console.log(
      `[atlas-admin] ${action} requested for cluster ${env.atlasClusterName} → state=${cluster.stateName}`
    );
    return NextResponse.json({ configured: true, cluster });
  } catch (e) {
    return errorResponse(e);
  }
}
