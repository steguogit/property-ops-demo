"use client";

// ---------------------------------------------------------------------------
// Atlas cluster control (header). Shows the backend cluster's state and offers
// ▶ Resume / ⏸ Pause via the app's /api/atlas/cluster route (Atlas Admin API).
// Hidden entirely when the Admin API isn't configured on the server.
//
// Polling: every 15s while a pause/resume is in flight (Atlas takes ~5–10 min),
// every 60s otherwise so external changes (e.g. paused from the Atlas UI) show.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useToast } from "@/lib/toast";

type Phase = "running" | "paused" | "resuming" | "pausing" | "unknown";

interface ClusterSummary {
  name: string;
  paused: boolean | null;
  stateName: string | null;
  phase: Phase;
  tier: string | null;
  supportsPause: boolean;
}

interface ClusterResponse {
  configured: boolean;
  cluster?: ClusterSummary;
  error?: string;
  noop?: boolean;
}

const FAST_POLL_MS = 15_000;
const SLOW_POLL_MS = 60_000;

function fmtElapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export default function ClusterControl({
  onBecameRunning,
}: {
  /** Called when the cluster transitions into "running" (e.g. resume done). */
  onBecameRunning?: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const onRunningRef = useRef(onBecameRunning);
  onRunningRef.current = onBecameRunning;

  const [configured, setConfigured] = useState<boolean | null>(null);
  const [cluster, setCluster] = useState<ClusterSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [transitionStart, setTransitionStart] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const prevPhase = useRef<Phase | null>(null);
  const warnedPaused = useRef(false);

  const applyCluster = useCallback(
    (c: ClusterSummary) => {
      const prev = prevPhase.current;
      prevPhase.current = c.phase;
      setCluster(c);
      const transitioning = c.phase === "resuming" || c.phase === "pausing";
      setTransitionStart((s) => (transitioning ? s ?? Date.now() : null));

      if (prev && prev !== c.phase) {
        if (c.phase === "running") {
          toastRef.current.success(t("cluster.ready"), t("cluster.readyMsg"));
          onRunningRef.current?.();
        } else if (c.phase === "paused" && prev === "pausing") {
          toastRef.current.info(t("cluster.nowPaused"));
        }
      }
      if (c.phase === "paused" && !warnedPaused.current) {
        warnedPaused.current = true;
        toastRef.current.push({
          kind: "warn",
          title: t("cluster.pausedNotice"),
          message: t("cluster.pausedNoticeMsg"),
          duration: 12000,
        });
      }
    },
    [t]
  );

  const refresh = useCallback(async () => {
    try {
      const r = await fetch("/api/atlas/cluster", { cache: "no-store" });
      const data: ClusterResponse = await r.json();
      setConfigured(data.configured);
      if (data.cluster) applyCluster(data.cluster);
      else if (data.error) setCluster(null);
    } catch {
      // Network blip — keep the last known state; next poll retries.
    }
  }, [applyCluster]);

  // Initial load + adaptive polling.
  const phase = cluster?.phase;
  const transitioning = phase === "resuming" || phase === "pausing";
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!configured) return;
    const id = setInterval(refresh, transitioning ? FAST_POLL_MS : SLOW_POLL_MS);
    return () => clearInterval(id);
  }, [configured, transitioning, refresh]);
  // 1s ticker for the elapsed-time readout while transitioning.
  useEffect(() => {
    if (!transitioning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [transitioning]);

  async function act(action: "resume" | "pause") {
    if (!cluster) return;
    if (
      action === "pause" &&
      !window.confirm(t("cluster.confirmPause", { name: cluster.name }))
    ) {
      return;
    }
    setBusy(true);
    try {
      const r = await fetch("/api/atlas/cluster", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data: ClusterResponse = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      if (data.cluster) {
        setTransitionStart(Date.now());
        applyCluster(data.cluster);
      }
      if (!data.noop) {
        if (action === "resume") {
          toast.push({
            kind: "info",
            title: t("cluster.resumeStarted"),
            message: t("cluster.resumeStartedMsg"),
            duration: 8000,
          });
        } else {
          toast.info(t("cluster.pauseStarted"));
        }
      }
    } catch (e) {
      // Use push (not toast.error) so Atlas Admin errors aren't rewritten into
      // the generic "couldn't reach the database" message.
      toast.push({
        kind: "error",
        title: t("cluster.actionFailed"),
        message: (e as Error).message,
      });
    } finally {
      setBusy(false);
    }
  }

  if (!configured) return null;

  const elapsed = transitionStart ? fmtElapsed(now - transitionStart) : "";
  const label =
    phase === "running"
      ? t("cluster.running")
      : phase === "paused"
      ? t("cluster.paused")
      : phase === "resuming"
      ? t("cluster.resuming", { elapsed })
      : phase === "pausing"
      ? t("cluster.pausing", { elapsed })
      : t("cluster.unknown");
  const cls =
    phase === "running" ? "ok" : phase === "paused" || !phase || phase === "unknown" ? "bad" : "warn";
  const tip = cluster
    ? t("cluster.tip", {
        name: cluster.name,
        tier: cluster.tier ?? "?",
        state: `${cluster.stateName ?? "?"}${cluster.paused ? " (paused)" : ""}`,
      }) + (transitioning ? `\n${t("cluster.tipTransition")}` : "")
    : t("cluster.statusFailed");

  const canAct = !!cluster?.supportsPause && !busy && !transitioning;

  return (
    <div className="cluster-control" title={tip}>
      <span className={`pill ${cls} cluster-state`}>
        <span className={`cluster-dot ${transitioning ? "pulse" : ""}`} aria-hidden />
        {label}
      </span>
      {phase === "paused" && (
        <button
          className="pill cluster-btn resume"
          onClick={() => act("resume")}
          disabled={!canAct}
        >
          {busy ? "…" : t("cluster.resume")}
        </button>
      )}
      {phase === "running" && (
        <button
          className="pill cluster-btn pause"
          onClick={() => act("pause")}
          disabled={!canAct}
        >
          {busy ? "…" : t("cluster.pause")}
        </button>
      )}
    </div>
  );
}
