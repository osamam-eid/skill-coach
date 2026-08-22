// Pure, read-only aggregation over `ledger.ts`'s append-only event log
// (`LedgerEvent[]`) for `/coach metrics`. No filesystem access here —
// `index.ts` reads events via `Ledger#readEvents()` and passes them in.
//
// Every count below is windowed on the OCCURRENCE time of the specific
// event that produced it (a request's own `createdAt` for the "created"
// bucket, its `approvedAt` for the approved count, and so on) rather than
// on when the request was originally created. That makes each bucket
// answer "how many requests reached this state during the window", which
// is what a rolling disposition report is for — a request created nine
// days ago that was approved yesterday still counts as an approval in a
// 7-day window.

import { reasonClass } from "./block-report";
import type { LedgerEvent } from "./types";

interface ReplayedRequest {
  createdAt: string;
  disposition?: "REVIEW" | "SCAN_DEGRADED";
  reason?: string;
  approvedAt?: string;
  rejectedAt?: string;
  expiredAt?: string;
  finalizedAt?: string;
  outcome?: "success" | "failure";
}

/**
 * Replays raw ledger events into one record per requestId, tracking only
 * the timestamps and fields `computeDispositionMetrics` needs. Unlike
 * `Ledger#materialize`, this never throws on a duplicate or orphaned
 * event — a metrics read must degrade (skip the malformed entry), never
 * fail the whole report, since it is display-only and never a decision
 * input.
 */
function replayForMetrics(events: LedgerEvent[]): Map<string, ReplayedRequest> {
  const requests = new Map<string, ReplayedRequest>();
  for (const event of events) {
    if (event.type === "request_created") {
      if (requests.has(event.requestId)) continue;
      requests.set(event.requestId, { createdAt: event.ts, disposition: event.disposition, reason: event.reason });
      continue;
    }
    const request = requests.get(event.requestId);
    if (!request) continue;
    switch (event.type) {
      case "request_approved":
        request.approvedAt = event.ts;
        break;
      case "request_rejected":
        request.rejectedAt = event.ts;
        break;
      case "request_finalized":
        request.finalizedAt = event.ts;
        request.outcome = event.outcome;
        break;
      case "request_expired":
        request.expiredAt = event.ts;
        break;
    }
  }
  return requests;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface DispositionMetrics {
  windowStart: string;
  windowEnd: string;
  created: {
    total: number;
    byDisposition: Record<string, number>;
    byReasonClass: Record<string, number>;
  };
  approved: number;
  rejected: number;
  expired: number;
  consumed: {
    total: number;
    success: number;
    failure: number;
  };
  /** Minutes between a request's `createdAt` and its latest resolution (`finalizedAt` ?? `approvedAt` ?? `rejectedAt`), median over every request whose resolution fell inside the window. `undefined` when no request resolved in the window. */
  medianMinutesToDecision?: number;
}

export interface ComputeDispositionMetricsOptions {
  /** Size of the trailing window ending at `now`. Defaults to 7. */
  windowDays?: number;
  /** Defaults to `new Date()`. Inject for deterministic tests. */
  now?: Date;
}

export function computeDispositionMetrics(events: LedgerEvent[], options?: ComputeDispositionMetricsOptions): DispositionMetrics {
  const windowDays = options?.windowDays ?? 7;
  const windowEnd = options?.now ?? new Date();
  const windowEndMs = windowEnd.getTime();
  const windowStartMs = windowEndMs - windowDays * 24 * 60 * 60 * 1000;
  const inWindow = (ts: string | undefined): ts is string => {
    if (ts === undefined) return false;
    const ms = Date.parse(ts);
    return ms >= windowStartMs && ms <= windowEndMs;
  };

  const requests = replayForMetrics(events);

  const created: DispositionMetrics["created"] = { total: 0, byDisposition: {}, byReasonClass: {} };
  let approved = 0;
  let rejected = 0;
  let expired = 0;
  let consumedSuccess = 0;
  let consumedFailure = 0;
  const decisionMinutes: number[] = [];

  for (const request of requests.values()) {
    if (inWindow(request.createdAt)) {
      created.total++;
      const dispositionKey = request.disposition ?? "none";
      created.byDisposition[dispositionKey] = (created.byDisposition[dispositionKey] ?? 0) + 1;
      const reasonKey = reasonClass(request.reason ?? "");
      created.byReasonClass[reasonKey] = (created.byReasonClass[reasonKey] ?? 0) + 1;
    }
    if (inWindow(request.approvedAt)) approved++;
    if (inWindow(request.rejectedAt)) rejected++;
    if (inWindow(request.expiredAt)) expired++;
    if (inWindow(request.finalizedAt)) {
      if (request.outcome === "success") consumedSuccess++;
      else if (request.outcome === "failure") consumedFailure++;
    }

    const decisionAt = request.finalizedAt ?? request.approvedAt ?? request.rejectedAt;
    if (inWindow(decisionAt)) {
      decisionMinutes.push((Date.parse(decisionAt) - Date.parse(request.createdAt)) / 60000);
    }
  }

  return {
    windowStart: new Date(windowStartMs).toISOString(),
    windowEnd: windowEnd.toISOString(),
    created,
    approved,
    rejected,
    expired,
    consumed: { total: consumedSuccess + consumedFailure, success: consumedSuccess, failure: consumedFailure },
    medianMinutesToDecision: median(decisionMinutes),
  };
}

function formatCountTable(title: string, counts: Record<string, number>): string[] {
  const keys = Object.keys(counts).sort();
  if (keys.length === 0) return [`### ${title}`, "", "(none)", ""];
  return [`### ${title}`, "", "| Key | Count |", "| --- | --- |", ...keys.map((key) => `| ${key} | ${counts[key]} |`), ""];
}

/**
 * Renders `DispositionMetrics` as Markdown for `/coach metrics`, plain or
 * via the Plannotator `--report` path. `infoAllowCount` is the current
 * `readAllowInfoCount()` value; omit it when the host has not wired the
 * allow-info recorder so the report says so honestly instead of showing a
 * misleading zero.
 */
export function renderMetricsReport(metrics: DispositionMetrics, infoAllowCount?: number): string {
  const lines: string[] = [
    "## Skill Coach Disposition Metrics",
    "",
    `Window: ${metrics.windowStart} to ${metrics.windowEnd}`,
    "",
    "| Metric | Count |",
    "| --- | --- |",
    `| Created | ${metrics.created.total} |`,
    `| Approved | ${metrics.approved} |`,
    `| Rejected | ${metrics.rejected} |`,
    `| Expired | ${metrics.expired} |`,
    `| Consumed (success) | ${metrics.consumed.success} |`,
    `| Consumed (failure) | ${metrics.consumed.failure} |`,
    `| Median minutes to decision | ${metrics.medianMinutesToDecision === undefined ? "n/a" : metrics.medianMinutesToDecision.toFixed(1)} |`,
    "",
    ...formatCountTable("Created by disposition", metrics.created.byDisposition),
    ...formatCountTable("Created by reason class", metrics.created.byReasonClass),
    "### Allow decisions on INFO-only secret findings",
    "",
  ];
  if (infoAllowCount === undefined) {
    lines.push(
      "Not available — this host has not wired the allow-info recorder, or no allow-info.jsonl exists yet.",
      "",
    );
  } else {
    lines.push(
      `${infoAllowCount} recorded (retention-bounded to the newest lines on disk).`,
      "This count only reflects allow decisions recorded since the allow-info recorder shipped — it does not reconstruct history from before that.",
      "",
    );
  }
  lines.push(
    "Note: \"Created by reason class\" buckets the free-form disposition explanation text via `reasonClass`, which is designed for `guard.ts`'s short reason codes, not this prose — most REVIEW/SCAN_DEGRADED creates will land in `classification_failure` here rather than a more specific bucket. This is an honest reflection of what `reasonClass` actually recognizes, not a bug.",
  );
  return lines.join("\n");
}
