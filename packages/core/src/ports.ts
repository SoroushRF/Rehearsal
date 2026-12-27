import type {
  Action,
  Attempt,
  AttemptState,
  EntityRef,
  ImpactRequest,
  ImpactResponse,
  ObjectBinding,
  Observation,
  PlanManifest,
  QueryObservation,
  QueryPredicate,
  Receipt,
  RunEvent,
  Vendor,
  World,
} from "@rehearsal/contracts";

/**
 * The five frozen ports. Implementations live in other packages (providers, db, planner,
 * memory, impact-service); fakes live in @rehearsal/testkit.
 */

export interface Clock {
  now(): Date;
}

export interface WorldContext {
  /** `rehearsal` only for an execution rehearsal's disposable tenant; operational admission refuses it. */
  world: World | "rehearsal";
  tenant: string;
}

/** Exact bytes to send. Persisted in the journal before dispatch and reused verbatim on retry. */
export interface PreparedRequest {
  method: Attempt["request"]["method"];
  path: string;
  encoding: Attempt["request"]["encoding"];
  body: string;
  headers: Record<string, string>;
}

export type DispatchResult =
  | { kind: "confirmed"; status: number; body: unknown }
  | { kind: "rejected"; status: number; body: unknown; retryable: boolean; retryAfterMs?: number }
  /** Transport failed after the request may have reached the provider. Never blindly retry. */
  | { kind: "unknown"; error: string };

/**
 * What an authoritative read says about an attempt whose outcome is unknown.
 * `applied.effect` uses the same keys a confirmed response would (e.g. `refund.id`).
 */
export type ReconcileResult =
  | { kind: "applied"; providerRef: EntityRef; effect: Record<string, unknown> }
  | { kind: "not_applied" }
  | {
      kind: "indeterminate";
      detail: string;
      /** The read found the operation's effect, but it contradicts what was sent (say, a refund
       * of another amount or one that failed). Never "applied"; a read-back holds on it. */
      contradicts?: boolean;
    };

/** Resolved values for an action's ResultRefs, from confirmed predecessor receipts. */
export type ResolvedBindings = ReadonlyMap<string, string | number>;

/**
 * Values read immediately before preparing a write, e.g. Zendesk's `updated_stamp` for a guarded
 * update. They become part of the request bytes, so they are journaled with it.
 */
export type Preconditions = Readonly<Record<string, string>>;

export interface ProviderPort {
  readonly vendor: Vendor;
  observe(entity: EntityRef, ctx: WorldContext): Promise<Observation>;
  /** Must enumerate every page; set `complete: false` if it could not. */
  query(predicate: QueryPredicate, cutoff: string, ctx: WorldContext): Promise<QueryObservation>;
  /** Optional read the write depends on. Throwing holds the step; nothing is sent. */
  preconditions?(action: Action, ctx: WorldContext): Promise<Preconditions>;
  /**
   * Recover the preconditions a journaled request was prepared with (e.g. the stamp inside a
   * Zendesk body), so the executor can compare content without a fresh read.
   */
  preconditionsOf?(request: Attempt["request"]): Preconditions;
  /** Pure: the same inputs always produce the same bytes. */
  prepare(
    action: Action,
    bindings: ResolvedBindings,
    operationKey: string,
    preconditions?: Preconditions,
  ): PreparedRequest;
  dispatch(request: PreparedRequest, ctx: WorldContext): Promise<DispatchResult>;
  /**
   * True when re-sending the identical bytes after an unknown outcome can't apply the effect twice,
   * because the provider dedupes them (e.g. a Stripe idempotency key). Never true for appends.
   */
  idempotentResend?(action: Action): boolean;
  /** Resolve an unknown outcome through authoritative reads, never by re-sending. */
  reconcile(attempt: Attempt, action: Action, ctx: WorldContext): Promise<ReconcileResult>;
}

export interface SettleTransition {
  attemptId: string;
  from: AttemptState;
  to: AttemptState;
  patch?: Partial<Pick<Attempt, "providerStatus" | "error" | "dispatchedAt" | "settledAt">>;
}

export interface SettleStep {
  /** Applied in order, before `transition` (e.g. earlier unknown attempts → reconciled). */
  transitions?: SettleTransition[];
  transition?: SettleTransition;
  bindings: ObjectBinding[];
  receipt: Receipt;
}

/**
 * A journal's answer to `prepared → dispatched` once the run it writes for has ended: the attempt
 * stays prepared and must not be sent. The executor treats it as a cancel seen before that send.
 * Only a rehearsal's journal throws it; an operational run is stopped by its cancel and its grant.
 */
export class DispatchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DispatchRefused";
  }
}

export interface JournalPort {
  /** Persist intent + exact request BEFORE dispatch. */
  prepareAttempt(attempt: Attempt): Promise<void>;
  /**
   * Compare-and-set transition; throws if the attempt is not in `from`, and may throw
   * `DispatchRefused` on `prepared → dispatched`.
   */
  transition(
    attemptId: string,
    from: AttemptState,
    to: AttemptState,
    patch?: Partial<Pick<Attempt, "providerStatus" | "error" | "dispatchedAt" | "settledAt">>,
  ): Promise<Attempt>;
  attemptsFor(planHash: string, actionId: string): Promise<Attempt[]>;
  /** Every attempt with this operation key (any plan revision), ordered by attemptNo. */
  attemptsForKey(operationKey: string): Promise<Attempt[]>;
  /**
   * Atomically settle a step: an optional compare-and-set transition, its write-once result
   * bindings and its receipt. All or nothing, so a crash can't leave a confirmed attempt without
   * the receipt and bindings later steps depend on.
   */
  settle(step: SettleStep): Promise<void>;
  recordReceipt(receipt: Receipt): Promise<void>;
  /** Receipts recorded for one plan hash, oldest first. */
  receiptsFor(planHash: string): Promise<Receipt[]>;
  bind(binding: ObjectBinding): Promise<void>;
  bindings(planHash: string): Promise<ObjectBinding[]>;
  appendEvent(runId: string, type: string, payload: unknown): Promise<RunEvent>;
  /**
   * Receipts this run recorded since it last finished (its `step.receipt` events after its last
   * `run.finished`), oldest first: the passes that stopped on an error and are being retried. A
   * retry uses it to skip a receipt it would only repeat. Optional: without it every pass writes.
   */
  runReceipts?(runId: string): Promise<Receipt[]>;
}

export interface PlannerInput {
  orgId: string;
  incidentId: string;
  planId: string;
}

export interface PlannerPort {
  plan(input: PlannerInput): Promise<PlanManifest>;
}

export interface Precedent {
  id: string;
  version: number;
  statement: string;
  author: { userId: string; role: string };
}

export interface PrecedentPort {
  recall(caseKey: string): Promise<{ precedents: Precedent[]; traceId: string | null }>;
}

export interface ImpactPort {
  classify(request: ImpactRequest): Promise<ImpactResponse>;
}

/** Core mode: no memory service. */
export const noPrecedents: PrecedentPort = {
  recall: async () => ({ precedents: [], traceId: null }),
};

/** Core mode: the impact model always abstains, so execution never depends on it. */
export const alwaysAbstain: ImpactPort = {
  classify: async () => ({
    label: "abstain",
    score: null,
    modelRevision: "always-abstain",
    evidenceRefs: [],
  }),
};
