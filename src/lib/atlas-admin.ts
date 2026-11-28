// ---------------------------------------------------------------------------
// Atlas Admin API — minimal client for pausing / resuming the ONE backend
// cluster configured via ATLAS_PROJECT_ID + ATLAS_CLUSTER_NAME.
//
// Deliberately narrow: the only operations exposed are
//   - GET   /groups/{projectId}/clusters/{clusterName}       (read state)
//   - PATCH /groups/{projectId}/clusters/{clusterName}       {paused: bool}
// so the (unauthenticated) app routes can't be used for anything else.
//
// Atlas programmatic API keys use HTTP Digest auth (RFC 2617, MD5, qop=auth),
// which Node's built-in fetch doesn't support — implemented here with
// node:crypto so no extra dependency is needed. Server-side only.
// ---------------------------------------------------------------------------
import { createHash, randomBytes } from "node:crypto";
import { env, hasAtlasAdmin } from "./env";

const REQUEST_TIMEOUT_MS = 30_000;

// ----- Digest auth (pure helpers, unit-tested) ------------------------------

export interface DigestChallenge {
  realm: string;
  nonce: string;
  qop?: string;
  opaque?: string;
  algorithm?: string;
}

/** Parse a `WWW-Authenticate: Digest ...` header. Returns null if not Digest. */
export function parseDigestChallenge(header: string | null): DigestChallenge | null {
  if (!header || !/^\s*Digest\s/i.test(header)) return null;
  const params: Record<string, string> = {};
  const re = /(\w+)=(?:"([^"]*)"|([^\s,]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header.replace(/^\s*Digest\s+/i, "")))) {
    params[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  if (!params.realm || !params.nonce) return null;
  return {
    realm: params.realm,
    nonce: params.nonce,
    qop: params.qop,
    opaque: params.opaque,
    algorithm: params.algorithm,
  };
}

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

/** Build the `Authorization: Digest ...` header value for one request. */
export function buildDigestAuthorization(opts: {
  username: string;
  password: string;
  method: string;
  uri: string; // path + query, e.g. /api/atlas/v2/groups/x/clusters/y
  challenge: DigestChallenge;
  cnonce?: string;
  nc?: string;
}): string {
  const { username, password, method, uri, challenge } = opts;
  const nc = opts.nc ?? "00000001";
  const cnonce = opts.cnonce ?? randomBytes(8).toString("hex");
  const ha1 = md5(`${username}:${challenge.realm}:${password}`);
  const ha2 = md5(`${method.toUpperCase()}:${uri}`);
  // Atlas advertises qop="auth"; fall back to legacy RFC 2069 if absent.
  const useQop = challenge.qop
    ?.split(",")
    .map((q) => q.trim())
    .includes("auth");
  const response = useQop
    ? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`)
    : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [
    `username="${username}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
  ];
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`);
  if (useQop) parts.push(`qop=auth`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  return `Digest ${parts.join(", ")}`;
}

// ----- Cluster state model (pure, unit-tested) ------------------------------

/**
 * UI-facing lifecycle phase:
 *  - running:  paused=false, stateName=IDLE  → DB usable, can pause
 *  - paused:   paused=true,  stateName=IDLE  → DB unavailable, can resume
 *  - resuming: paused=false, not IDLE        → resume (or other update) in flight
 *  - pausing:  paused=true,  not IDLE        → pause in flight
 */
export type ClusterPhase = "running" | "paused" | "resuming" | "pausing" | "unknown";

export interface ClusterSummary {
  name: string;
  paused: boolean | null;
  stateName: string | null;
  phase: ClusterPhase;
  tier: string | null;
  /** M0 / shared / Flex / serverless clusters cannot be paused or resumed. */
  supportsPause: boolean;
}

export function derivePhase(paused: unknown, stateName: unknown): ClusterPhase {
  if (typeof paused !== "boolean" || typeof stateName !== "string") return "unknown";
  const idle = stateName === "IDLE";
  if (paused) return idle ? "paused" : "pausing";
  return idle ? "running" : "resuming";
}

export function summarizeCluster(detail: any): ClusterSummary {
  const region = detail?.replicationSpecs?.[0]?.regionConfigs?.[0] ?? {};
  const tier: string | null =
    region?.electableSpecs?.instanceSize ?? detail?.providerSettings?.instanceSizeName ?? null;
  const provider: string = region?.providerName ?? detail?.providerSettings?.providerName ?? "";
  const shared =
    provider === "TENANT" ||
    provider === "FLEX" ||
    provider === "SERVERLESS" ||
    /^(M0|M2|M5|FLEX)$/i.test(tier ?? "");
  const paused = typeof detail?.paused === "boolean" ? detail.paused : null;
  const stateName = typeof detail?.stateName === "string" ? detail.stateName : null;
  return {
    name: String(detail?.name ?? env.atlasClusterName),
    paused,
    stateName,
    phase: derivePhase(paused, stateName),
    tier,
    supportsPause: !shared,
  };
}

// ----- Errors ---------------------------------------------------------------

export class AtlasAdminError extends Error {
  constructor(
    message: string,
    public status: number,
    public errorCode?: string,
    public detail?: string
  ) {
    super(message);
    this.name = "AtlasAdminError";
  }
}

/** Translate an Atlas error payload into an actionable message. */
export function describeAtlasError(status: number, errorCode?: string, detail?: string): string {
  switch (errorCode) {
    case "IP_ADDRESS_NOT_ON_ACCESS_LIST":
    case "ORG_REQUIRES_ACCESS_LIST":
      return "This machine's public IP isn't on the Atlas API key's access list. Add it in Atlas → Access Manager → API Keys.";
    case "CANNOT_PAUSE_RECENTLY_RESUMED_CLUSTER":
      return "Atlas doesn't allow pausing a cluster within 60 minutes of resuming it. Try again later.";
    case "CANNOT_UPDATE_PAUSED_CLUSTER":
      return "The cluster is paused — resume it first.";
    case "CLUSTER_NOT_FOUND":
      return `Cluster "${env.atlasClusterName}" not found in project ${env.atlasProjectId}. Check ATLAS_CLUSTER_NAME / ATLAS_PROJECT_ID.`;
  }
  if (status === 401) return "Atlas rejected the API key (401). Check ATLAS_ADMIN_PUBLIC_KEY / ATLAS_ADMIN_PRIVATE_KEY.";
  if (status === 403)
    return detail || "The Atlas API key lacks permission (403). It needs the Project Cluster Manager role.";
  return detail || `Atlas Admin API error (HTTP ${status}${errorCode ? `, ${errorCode}` : ""}).`;
}

// ----- HTTP -----------------------------------------------------------------

function clusterUrl(): URL {
  const base = env.atlasAdminApiBase.replace(/\/+$/, "");
  return new URL(
    `${base}/groups/${encodeURIComponent(env.atlasProjectId)}/clusters/${encodeURIComponent(
      env.atlasClusterName
    )}`
  );
}

async function atlasRequest(method: "GET" | "PATCH", body?: unknown): Promise<unknown> {
  if (!hasAtlasAdmin()) {
    throw new AtlasAdminError(
      "Atlas Admin API is not configured (set ATLAS_ADMIN_PUBLIC_KEY, ATLAS_ADMIN_PRIVATE_KEY, ATLAS_PROJECT_ID, ATLAS_CLUSTER_NAME).",
      503,
      "NOT_CONFIGURED"
    );
  }
  const url = clusterUrl();
  const headers: Record<string, string> = {
    Accept: `application/vnd.atlas.${env.atlasAdminApiVersion}+json`,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const payload = body === undefined ? undefined : JSON.stringify(body);

  const send = (authorization?: string) =>
    fetch(url, {
      method,
      headers: authorization ? { ...headers, Authorization: authorization } : headers,
      body: payload,
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

  // Digest handshake: unauthenticated probe → 401 challenge → signed retry.
  let res = await send();
  if (res.status === 401) {
    const challenge = parseDigestChallenge(res.headers.get("www-authenticate"));
    if (challenge) {
      res = await send(
        buildDigestAuthorization({
          username: env.atlasAdminPublicKey,
          password: env.atlasAdminPrivateKey,
          method,
          uri: url.pathname + url.search,
          challenge,
        })
      );
    }
  }

  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { detail: text.slice(0, 300) };
  }
  if (!res.ok) {
    throw new AtlasAdminError(
      describeAtlasError(res.status, json?.errorCode, json?.detail),
      res.status,
      json?.errorCode,
      json?.detail
    );
  }
  return json;
}

export async function getClusterSummary(): Promise<ClusterSummary> {
  return summarizeCluster(await atlasRequest("GET"));
}

/** Pause (true) or resume (false) the configured cluster. */
export async function setClusterPaused(paused: boolean): Promise<ClusterSummary> {
  return summarizeCluster(await atlasRequest("PATCH", { paused }));
}
