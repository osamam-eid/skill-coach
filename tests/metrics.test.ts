import { describe, expect, test } from "bun:test";
import { computeDispositionMetrics, renderMetricsReport } from "../src/metrics.ts";
import type { LedgerEvent } from "../src/types.ts";

const NOW = new Date("2026-01-08T00:00:00.000Z");

function created(overrides: Partial<Extract<LedgerEvent, { type: "request_created" }>> = {}): LedgerEvent {
  return {
    type: "request_created",
    seq: 0,
    ts: "2026-01-07T00:00:00.000Z",
    requestId: "r1",
    toolName: "write",
    operation: "write",
    targetPaths: ["/x"],
    contentHash: "h1",
    expiresAt: "2026-01-07T01:00:00.000Z",
    ...overrides,
  };
}

describe("computeDispositionMetrics", () => {
  test("empty ledger yields zeroed counts and no median", () => {
    const metrics = computeDispositionMetrics([], { windowDays: 7, now: NOW });
    expect(metrics.created).toEqual({ total: 0, byDisposition: {}, byReasonClass: {} });
    expect(metrics.approved).toBe(0);
    expect(metrics.rejected).toBe(0);
    expect(metrics.expired).toBe(0);
    expect(metrics.consumed).toEqual({ total: 0, success: 0, failure: 0 });
    expect(metrics.medianMinutesToDecision).toBeUndefined();
    expect(metrics.windowEnd).toBe(NOW.toISOString());
  });

  test("counts a mixed event stream by outcome and buckets created events by disposition", () => {
    const events: LedgerEvent[] = [
      created({ requestId: "r1", ts: "2026-01-07T00:00:00.000Z" }),
      { type: "request_approved", seq: 1, ts: "2026-01-07T00:05:00.000Z", requestId: "r1", expiresAt: "2026-01-07T01:00:00.000Z" },
      { type: "request_finalized", seq: 2, ts: "2026-01-07T00:10:00.000Z", requestId: "r1", toolCallId: "tc1", outcome: "success" },

      created({ requestId: "r2", ts: "2026-01-07T02:00:00.000Z", disposition: "REVIEW", reason: "secret scan flagged for review: rule@path" }),
      { type: "request_rejected", seq: 4, ts: "2026-01-07T02:30:00.000Z", requestId: "r2", reason: "not needed" },

      created({ requestId: "r3", ts: "2026-01-07T03:00:00.000Z" }),
      { type: "request_expired", seq: 6, ts: "2026-01-07T04:00:00.000Z", requestId: "r3" },

      created({ requestId: "r4", ts: "2026-01-07T05:00:00.000Z" }),
      { type: "request_approved", seq: 8, ts: "2026-01-07T05:05:00.000Z", requestId: "r4", expiresAt: "2026-01-07T06:00:00.000Z" },
      { type: "request_finalized", seq: 9, ts: "2026-01-07T05:20:00.000Z", requestId: "r4", toolCallId: "tc4", outcome: "failure" },
    ];

    const metrics = computeDispositionMetrics(events, { windowDays: 7, now: NOW });
    expect(metrics.created.total).toBe(4);
    expect(metrics.created.byDisposition).toEqual({ none: 3, REVIEW: 1 });
    expect(metrics.approved).toBe(2);
    expect(metrics.rejected).toBe(1);
    expect(metrics.expired).toBe(1);
    expect(metrics.consumed).toEqual({ total: 2, success: 1, failure: 1 });
  });

  test("excludes events whose own timestamp falls outside the window, even when the request was created inside it", () => {
    const events: LedgerEvent[] = [
      created({ requestId: "r1", ts: "2026-01-01T00:00:00.000Z" }), // created 7 days before NOW, outside a 3-day window
      { type: "request_approved", seq: 1, ts: "2026-01-07T12:00:00.000Z", requestId: "r1", expiresAt: "2026-01-08T00:00:00.000Z" }, // approved inside a 3-day window
    ];
    const metrics = computeDispositionMetrics(events, { windowDays: 3, now: NOW });
    expect(metrics.created.total).toBe(0); // created event itself is outside the window
    expect(metrics.approved).toBe(1); // the approval event itself is inside the window
  });

  test("median minutes to decision: odd count uses the middle value", () => {
    const events: LedgerEvent[] = [
      created({ requestId: "r1", ts: "2026-01-07T00:00:00.000Z" }),
      { type: "request_rejected", seq: 1, ts: "2026-01-07T00:10:00.000Z", requestId: "r1", reason: "no" }, // 10 min

      created({ requestId: "r2", ts: "2026-01-07T00:00:00.000Z" }),
      { type: "request_approved", seq: 3, ts: "2026-01-07T00:20:00.000Z", requestId: "r2", expiresAt: "2026-01-08T00:00:00.000Z" }, // 20 min

      created({ requestId: "r3", ts: "2026-01-07T00:00:00.000Z" }),
      { type: "request_approved", seq: 5, ts: "2026-01-07T00:20:00.000Z", requestId: "r3", expiresAt: "2026-01-08T00:00:00.000Z" },
      { type: "request_finalized", seq: 6, ts: "2026-01-07T00:36:00.000Z", requestId: "r3", toolCallId: "tc3", outcome: "success" }, // 36 min (finalizedAt wins over approvedAt)
    ];
    const metrics = computeDispositionMetrics(events, { windowDays: 7, now: NOW });
    expect(metrics.medianMinutesToDecision).toBe(20);
  });

  test("median minutes to decision: even count averages the two middle values", () => {
    const events: LedgerEvent[] = [
      created({ requestId: "r1", ts: "2026-01-07T00:00:00.000Z" }),
      { type: "request_rejected", seq: 1, ts: "2026-01-07T00:10:00.000Z", requestId: "r1", reason: "no" }, // 10 min

      created({ requestId: "r2", ts: "2026-01-07T00:00:00.000Z" }),
      { type: "request_rejected", seq: 3, ts: "2026-01-07T00:30:00.000Z", requestId: "r2", reason: "no" }, // 30 min
    ];
    const metrics = computeDispositionMetrics(events, { windowDays: 7, now: NOW });
    expect(metrics.medianMinutesToDecision).toBe(20);
  });

  test("byReasonClass buckets the request's disposition reason text via reasonClass", () => {
    const events: LedgerEvent[] = [
      created({ requestId: "r1", ts: "2026-01-07T00:00:00.000Z", disposition: undefined, reason: undefined }),
      created({ requestId: "r2", ts: "2026-01-07T00:00:00.000Z", disposition: "SCAN_DEGRADED", reason: "secret scan degraded (walk_limit) — findings may be incomplete" }),
    ];
    const metrics = computeDispositionMetrics(events, { windowDays: 7, now: NOW });
    // Neither prose string matches any of `reasonClass`'s known short codes, so both fall
    // through to its documented fail-closed default bucket.
    expect(metrics.created.byReasonClass).toEqual({ classification_failure: 2 });
  });

  test("defaults to a 7-day window when windowDays is omitted", () => {
    const events: LedgerEvent[] = [created({ requestId: "r1", ts: "2026-01-01T12:00:00.000Z" })]; // exactly 6.5 days before NOW
    const metrics = computeDispositionMetrics(events, { now: NOW });
    expect(metrics.created.total).toBe(1);
    expect(metrics.windowStart).toBe(new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString());
  });
});

describe("renderMetricsReport", () => {
  test("renders every metric and an honest note when infoAllowCount is omitted", () => {
    const metrics = computeDispositionMetrics([], { now: NOW });
    const text = renderMetricsReport(metrics);
    expect(text).toContain("Skill Coach Disposition Metrics");
    expect(text).toContain("| Median minutes to decision | n/a |");
    expect(text).toContain("Not available");
  });

  test("renders the allow-info count when provided", () => {
    const metrics = computeDispositionMetrics([], { now: NOW });
    const text = renderMetricsReport(metrics, 42);
    expect(text).toContain("42 recorded");
  });
});
