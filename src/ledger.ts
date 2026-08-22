/**
 * Append-only JSONL event store backing the human-approval workflow for
 * protected mutations. No network or provider access — pure local
 * filesystem persistence with pure dependency injection (directory + clock)
 * for testability.
 *
 * Storage layout: `<dir>/ledger.jsonl`, one JSON-encoded {@link LedgerEvent}
 * per line. The directory is created/enforced at mode 0700, the file at
 * mode 0600. `GrantRequest` read models are derived by replaying events;
 * `scanPayload` / raw tool content is never persisted here — only
 * toolName, operation, targetPaths, and contentHash.
 */

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { resolveAgentDir } from "./path-guard.ts";
import type { GrantRequest, GrantStatus, LedgerEvent, TargetIdentity } from "./types.ts";

export type LedgerErrorCode =
  | "not_found"
  | "not_pending"
  | "not_approved"
  | "rejected"
  | "expired"
  | "already_reserved"
  | "already_consumed"
  | "not_reserved"
  | "already_finalized";

/** Thrown for expected, control-flow-relevant invalid state transitions. */
export class LedgerStateError extends Error {
  readonly code: LedgerErrorCode;
  readonly requestStatus?: GrantStatus;

  constructor(code: LedgerErrorCode, message: string, requestStatus?: GrantStatus) {
    super(message);
    this.name = "LedgerStateError";
    this.code = code;
    this.requestStatus = requestStatus;
  }
}

/** Thrown for unexpected storage/parsing failures — always fail closed. */
export class LedgerIntegrityError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "LedgerIntegrityError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface CreateRequestInput {
  toolName: string;
  operation: string;
  targetPaths: string[];
  contentHash: string;
  /** See `GrantRequest.proposalId`. Optional — threaded through from the caller (`guard.ts#EvaluateContext.proposalId`) when the mutation's target was linked to a draft proposal. */
  proposalId?: string;
  /** See `GrantRequest.verifiedCombinedHash`. Optional — threaded through from `guard.ts#verifyProposalContentBinding`'s proof when the mutation payload was verified against a sealed evaluated candidate. */
  verifiedCombinedHash?: string;
  /** See `GrantRequest.targetIdentities`. Optional — threaded through from `guard.ts#evaluateToolCall`'s captured `(dev, ino)` identity per target path when it mints a grant. */
  targetIdentities?: Record<string, TargetIdentity>;
  /** See `GrantRequest.disposition`. Optional — set by `guard.ts#evaluateToolCall`'s secrets gate when a pending grant was minted for a `SCAN_DEGRADED` or `REVIEW` secret-scan outcome rather than an ordinary approval-required mutation. Absent for every non-secrets-gate pending request. */
  disposition?: "REVIEW" | "SCAN_DEGRADED";
  /** See `GrantRequest.reason`. Optional — human-readable detail accompanying `disposition` (e.g. the error kinds that degraded the scan, or a summary of the REVIEW-severity findings). Never contains raw secret material or matched text. */
  reason?: string;
}

export interface ListFilter {
  status?: GrantStatus[];
  toolName?: string;
  toolCallId?: string;
  requestId?: string;
}

export interface LedgerOptions {
  /** State directory. Defaults to `<agentDir>/coach`. */
  dir?: string;
  /** Injectable clock for deterministic tests. */
  clock?: () => Date;
  /** Pending-request window in milliseconds. Defaults to 10 minutes. */
  requestTtlMs?: number;
  /** Approved-grant window in milliseconds. Defaults to 10 minutes. */
  approvalTtlMs?: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

function matchKey(toolName: string, operation: string, targetPaths: string[]): string {
  return `${toolName}\u0000${operation}\u0000${[...targetPaths].sort().join("\u0001")}`;
}

export class Ledger {
  private readonly dir: string;
  private readonly file: string;
  private readonly clock: () => Date;
  private readonly requestTtlMs: number;
  private readonly approvalTtlMs: number;

  constructor(options?: LedgerOptions) {
    this.dir = options?.dir ?? join(resolveAgentDir(), "coach");
    this.file = join(this.dir, "ledger.jsonl");
    this.clock = options?.clock ?? (() => new Date());
    this.requestTtlMs = options?.requestTtlMs ?? DEFAULT_TTL_MS;
    this.approvalTtlMs = options?.approvalTtlMs ?? DEFAULT_TTL_MS;
  }

  private ensureStateDir(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: DIR_MODE });
      chmodSync(this.dir, DIR_MODE);
    } catch (err) {
      throw new LedgerIntegrityError(`failed to prepare coach state directory "${this.dir}": ${(err as Error).message}`, {
        cause: err,
      });
    }
  }

  /** Read and parse every event currently on disk, in append order. */
  private readRawEvents(): LedgerEvent[] {
    if (!existsSync(this.file)) return [];
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      throw new LedgerIntegrityError(`failed to read ledger file "${this.file}": ${(err as Error).message}`, { cause: err });
    }
    const lines = raw.split("\n").filter((line) => line.trim().length > 0);
    const events: LedgerEvent[] = [];
    for (let i = 0; i < lines.length; i++) {
      try {
        events.push(JSON.parse(lines[i]!) as LedgerEvent);
      } catch (err) {
        throw new LedgerIntegrityError(`corrupt ledger entry at line ${i + 1} of "${this.file}": ${(err as Error).message}`, {
          cause: err,
        });
      }
    }
    return events;
  }

  /** Append one event to disk, fsync'd, with restrictive permissions. */
  private appendEvent(event: LedgerEvent): void {
    this.ensureStateDir();
    const line = `${JSON.stringify(event)}\n`;
    let fd: number;
    try {
      fd = openSync(this.file, "a", FILE_MODE);
    } catch (err) {
      throw new LedgerIntegrityError(`failed to open ledger file "${this.file}": ${(err as Error).message}`, { cause: err });
    }
    try {
      writeSync(fd, line, null, "utf8");
      fsyncSync(fd);
    } catch (err) {
      throw new LedgerIntegrityError(`failed to append to ledger file "${this.file}": ${(err as Error).message}`, {
        cause: err,
      });
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(this.file, FILE_MODE);
    } catch (err) {
      throw new LedgerIntegrityError(`failed to set permissions on ledger file "${this.file}": ${(err as Error).message}`, {
        cause: err,
      });
    }
  }

  /** Replay all events into a materialized map of requestId -> GrantRequest. */
  private materialize(events: LedgerEvent[]): Map<string, GrantRequest> {
    const map = new Map<string, GrantRequest>();
    for (const event of events) {
      if (event.type === "request_created") {
        // A second `request_created` for a requestId already materialized
        // would otherwise silently overwrite (Map#set) the first grant
        // request's entire history — the exact same class of "duplicate
        // key silently shadows an earlier entry" defect the fixture-layer
        // shadowing bug demonstrated elsewhere. `requestId` is minted once
        // per request via `randomUUID()`, so a genuine duplicate here can
        // only mean ledger.jsonl corruption/tampering (e.g. a duplicated
        // append) — fail loud rather than quietly reporting a truncated
        // grant-request list.
        if (map.has(event.requestId)) {
          throw new LedgerIntegrityError(
            `ledger has two "request_created" events for the same requestId "${event.requestId}" — refusing to silently drop the earlier grant request`,
          );
        }
        map.set(event.requestId, {
          id: event.requestId,
          toolName: event.toolName,
          operation: event.operation,
          targetPaths: event.targetPaths,
          contentHash: event.contentHash,
          status: "pending",
          createdAt: event.ts,
          expiresAt: event.expiresAt,
          proposalId: event.proposalId,
          verifiedCombinedHash: event.verifiedCombinedHash,
          targetIdentities: event.targetIdentities,
          disposition: event.disposition,
          reason: event.reason,
        });
        continue;
      }
      const existing = map.get(event.requestId);
      if (!existing) {
        throw new LedgerIntegrityError(
          `ledger event "${event.type}" references unknown requestId "${event.requestId}"`,
        );
      }
      switch (event.type) {
        case "request_approved":
          existing.status = "approved";
          existing.approvedAt = event.ts;
          existing.expiresAt = event.expiresAt;
          break;
        case "request_rejected":
          existing.status = "rejected";
          existing.rejectedAt = event.ts;
          existing.rejectionReason = event.reason;
          break;
        case "request_reserved":
          existing.status = "reserved";
          existing.toolCallId = event.toolCallId;
          existing.reservedAt = event.ts;
          break;
        case "request_finalized":
          existing.status = event.outcome === "failure" ? "failed" : "consumed";
          existing.toolCallId = event.toolCallId;
          existing.finalizedAt = event.ts;
          existing.outcome = event.outcome;
          break;
        case "request_expired":
          existing.status = "expired";
          existing.expiredAt = event.ts;
          break;
      }
    }
    return map;
  }

  /**
   * Load current state, appending `request_expired` events for any pending
   * request whose TTL has elapsed. Returns the fully up-to-date event list
   * and materialized map (post-expiry).
   */
  private loadFresh(now: Date): { events: LedgerEvent[]; state: Map<string, GrantRequest> } {
    let events = this.readRawEvents();
    let state = this.materialize(events);

    const nowMs = now.getTime();
    let seq = events.length;
    let expiredAny = false;
    for (const request of state.values()) {
      if ((request.status === "pending" || request.status === "approved") && Date.parse(request.expiresAt) <= nowMs) {
        const expiredEvent: LedgerEvent = {
          type: "request_expired",
          seq,
          ts: now.toISOString(),
          requestId: request.id,
        };
        this.appendEvent(expiredEvent);
        seq++;
        expiredAny = true;
      }
    }

    if (expiredAny) {
      events = this.readRawEvents();
      state = this.materialize(events);
    }

    return { events, state };
  }

  /**
   * Read-only, public view of every ledger event, including any
   * `request_expired` events materialized by TTL-elapsed checks up to now
   * — the same idempotent expiry side effect `list()` already performs on
   * every call. Intended for read-only aggregation (e.g. disposition
   * metrics in `metrics.ts`) that needs raw events rather than the
   * materialized `GrantRequest` view `list()` returns.
   */
  readEvents(): LedgerEvent[] {
    const { events } = this.loadFresh(this.clock());
    return events;
  }

  createRequest(input: CreateRequestInput): GrantRequest {
    const now = this.clock();
    const { events, state } = this.loadFresh(now);
    const key = matchKey(input.toolName, input.operation, input.targetPaths);

    for (const request of state.values()) {
      if (
        request.status === "pending" &&
        request.contentHash === input.contentHash &&
        matchKey(request.toolName, request.operation, request.targetPaths) === key
      ) {
        return request;
      }
    }

    const id = randomUUID();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + this.requestTtlMs).toISOString();
    const event: LedgerEvent = {
      type: "request_created",
      seq: events.length,
      ts: nowIso,
      requestId: id,
      toolName: input.toolName,
      operation: input.operation,
      targetPaths: [...input.targetPaths],
      contentHash: input.contentHash,
      expiresAt,
      proposalId: input.proposalId,
      verifiedCombinedHash: input.verifiedCombinedHash,
      targetIdentities: input.targetIdentities,
      disposition: input.disposition,
      reason: input.reason,
    };
    this.appendEvent(event);
    return {
      id,
      toolName: input.toolName,
      operation: input.operation,
      targetPaths: [...input.targetPaths],
      contentHash: input.contentHash,
      status: "pending",
      createdAt: nowIso,
      expiresAt,
      proposalId: input.proposalId,
      verifiedCombinedHash: input.verifiedCombinedHash,
      targetIdentities: input.targetIdentities,
      disposition: input.disposition,
      reason: input.reason,
    };
  }

  approve(requestId: string): GrantRequest {
    const now = this.clock();
    const { events, state } = this.loadFresh(now);
    const request = state.get(requestId);
    if (!request) throw new LedgerStateError("not_found", `no grant request "${requestId}"`);
    if (request.status !== "pending") {
      throw new LedgerStateError(
        request.status === "expired" ? "expired" : "not_pending",
        `grant request "${requestId}" is "${request.status}", not pending`,
        request.status,
      );
    }
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + this.approvalTtlMs).toISOString();
    this.appendEvent({ type: "request_approved", seq: events.length, ts: nowIso, requestId, expiresAt });
    request.status = "approved";
    request.approvedAt = nowIso;
    request.expiresAt = expiresAt;
    return request;
  }

  reject(requestId: string, reason?: string): GrantRequest {
    const now = this.clock();
    const { events, state } = this.loadFresh(now);
    const request = state.get(requestId);
    if (!request) throw new LedgerStateError("not_found", `no grant request "${requestId}"`);
    if (request.status !== "pending") {
      throw new LedgerStateError(
        request.status === "expired" ? "expired" : "not_pending",
        `grant request "${requestId}" is "${request.status}", not pending`,
        request.status,
      );
    }
    const nowIso = now.toISOString();
    this.appendEvent({ type: "request_rejected", seq: events.length, ts: nowIso, requestId, reason });
    request.status = "rejected";
    request.rejectedAt = nowIso;
    request.rejectionReason = reason;
    return request;
  }

  reserve(requestId: string, toolCallId: string): GrantRequest {
    const now = this.clock();
    const { events, state } = this.loadFresh(now);
    const request = state.get(requestId);
    if (!request) throw new LedgerStateError("not_found", `no grant request "${requestId}"`);

    if (request.status === "reserved" && request.toolCallId === toolCallId) return request; // idempotent retry
    if (request.status === "reserved") {
      throw new LedgerStateError("already_reserved", `grant request "${requestId}" was already used by another tool call`);
    }
    if (request.status === "consumed" || request.status === "failed") {
      // A grant's one authorized attempt is terminal on either outcome — a
      // failed attempt does not make the same grant reusable. The caller
      // must request fresh approval for a retry (see evaluateToolCall).
      throw new LedgerStateError(
        "already_consumed",
        `grant request "${requestId}" already completed its one authorized attempt ("${request.status}") and cannot be reserved again`,
      );
    }
    if (request.status === "pending") throw new LedgerStateError("not_approved", `grant request "${requestId}" is not approved`);
    if (request.status === "rejected") throw new LedgerStateError("rejected", `grant request "${requestId}" was rejected`);
    if (request.status === "expired") throw new LedgerStateError("expired", `grant request "${requestId}" has expired`);

    // Claim the grant with an exclusive filesystem create before appending
    // the reservation event. This closes the cross-process race where two
    // OMP sessions could both read the same approved state before either
    // append became visible. A crash may leave the empty claim behind; that
    // intentionally fails closed rather than making the grant reusable.
    this.ensureStateDir();
    const claimPath = join(this.dir, `grant-${requestId}.claim`);
    let claimFd: number | undefined;
    try {
      claimFd = openSync(claimPath, "wx", FILE_MODE);
      fsyncSync(claimFd);
      closeSync(claimFd);
      claimFd = undefined;
      chmodSync(claimPath, FILE_MODE);
    } catch (err) {
      if (claimFd !== undefined) closeSync(claimFd);
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new LedgerStateError("already_reserved", `grant request "${requestId}" already has an atomic claim`);
      }
      throw new LedgerIntegrityError(`failed to claim grant request "${requestId}": ${(err as Error).message}`, {
        cause: err,
      });
    }

    const nowIso = now.toISOString();
    this.appendEvent({ type: "request_reserved", seq: events.length, ts: nowIso, requestId, toolCallId });
    request.status = "reserved";
    request.toolCallId = toolCallId;
    request.reservedAt = nowIso;
    return request;
  }

  finalize(toolCallId: string, outcome: "success" | "failure"): GrantRequest {
    const now = this.clock();
    const { events, state } = this.loadFresh(now);

    let reserved: GrantRequest | undefined;
    let alreadyFinalized: GrantRequest | undefined;
    for (const request of state.values()) {
      if (request.toolCallId !== toolCallId) continue;
      if (request.status === "reserved") reserved = request;
      else if (request.status === "consumed" || request.status === "failed") alreadyFinalized = request;
    }

    if (!reserved) {
      if (alreadyFinalized) {
        throw new LedgerStateError("already_finalized", `tool call "${toolCallId}" was already finalized`);
      }
      throw new LedgerStateError("not_reserved", `no reserved grant request for tool call "${toolCallId}"`);
    }

    const nowIso = now.toISOString();
    this.appendEvent({
      type: "request_finalized",
      seq: events.length,
      ts: nowIso,
      requestId: reserved.id,
      toolCallId,
      outcome,
    });
    reserved.status = outcome === "failure" ? "failed" : "consumed";
    reserved.finalizedAt = nowIso;
    reserved.outcome = outcome;
    return reserved;
  }

  get(requestId: string): GrantRequest | undefined {
    const { state } = this.loadFresh(this.clock());
    return state.get(requestId);
  }

  list(filter?: ListFilter): GrantRequest[] {
    const { state } = this.loadFresh(this.clock());
    let results = [...state.values()];
    if (filter?.status) {
      const statuses = filter.status;
      results = results.filter((r) => statuses.includes(r.status));
    }
    if (filter?.toolName) results = results.filter((r) => r.toolName === filter.toolName);
    if (filter?.toolCallId) results = results.filter((r) => r.toolCallId === filter.toolCallId);
    if (filter?.requestId) results = results.filter((r) => r.id === filter.requestId);
    results.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return results;
  }
}

export function createLedger(options?: LedgerOptions): Ledger {
  return new Ledger(options);
}
