import type { Action, Attempt, World } from "@rehearsal/contracts";
import {
  type CreditAction,
  creditEffectMatches,
  type DispatchResult,
  noteBodyFor,
  operationMarker,
  type Preconditions,
  type PreparedRequest,
  type ProviderPort,
  type ReconcileResult,
  type ReplyAction,
  type ResolvedBindings,
  refundEffectMatches,
  replyCommentFor,
  type SummaryAction,
  summaryTextFor,
  type WorldContext,
} from "@rehearsal/core";
import { z } from "zod";
import { eraFetch, NO_REDIRECTS, REQUEST_TIMEOUT_MS, readText, withTimeout } from "./era";
import type { WorldConfig } from "./worlds";

/** The write half of a ProviderPort. T1 owns the read half (observe, query). */
export type ProviderWriter = Pick<
  ProviderPort,
  | "vendor"
  | "preconditions"
  | "preconditionsOf"
  | "idempotentResend"
  | "prepare"
  | "dispatch"
  | "reconcile"
>;

/** One operational (or planning) world a writer is bound to. Chosen by the server, never a URL from a plan. */
export interface WriteTarget {
  /** `rehearsal` only for an execution rehearsal's own disposable tenant (T3.15). */
  world: World | "rehearsal";
  config: WorldConfig;
  /** Value for the vendor's Authorization header. The simulators accept any bearer. */
  authorization: string;
  /** Per-request timeout; a timeout is an unknown outcome, never a rejection. */
  timeoutMs?: number;
  /**
   * `native` writes to a real Stripe **test-mode** account (T3.17, decision 0013 §7): plain HTTPS to
   * `config.baseUrl` with the bearer key, no Era tenant header. Only `stripeWriter` takes it, only
   * with an `sk_test_` key, never for an operational world, and only to the pinned account.
   */
  transport?: "era" | "native";
  /** The Stripe account a native writer may write to; checked before anything is journaled. */
  accountId?: string;
  /** Extra headers for a native request, e.g. a pinned `Stripe-Version`. */
  headers?: Record<string, string>;
  /** The fetch a native writer uses (tests stand in for Stripe). Defaults to the global one. */
  fetch?: typeof fetch;
}

/** One HTTP call through the target's transport: Era with its tenant credential, or native Stripe. */
function request(target: WriteTarget, path: string, init: RequestInit): Promise<Response> {
  if (target.transport !== "native") return eraFetch(target.config, path, init);
  const doFetch = target.fetch ?? fetch;
  return doFetch(`${target.config.baseUrl}${path}`, {
    ...init,
    headers: { ...target.headers, ...(init.headers as Record<string, string>) },
    ...NO_REDIRECTS,
  });
}

function assertTarget(target: WriteTarget, ctx: WorldContext) {
  if (ctx.world !== target.world || ctx.tenant !== target.config.tenant) {
    throw new Error(
      `writer is bound to ${target.world}/${target.config.tenant}, asked to write to ${ctx.world}/${ctx.tenant}`,
    );
  }
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * How a response maps to an outcome. Only a definite refusal is `rejected`: 429 (retryable, no
 * effect) and other 4xx (no effect). A 5xx may have committed, so it is `unknown`, like a lost
 * response; reconciliation decides, never a blind re-send.
 */
export function classifyResponse(
  status: number,
  body: unknown,
  retryAfter: string | null,
): DispatchResult {
  if (status >= 200 && status < 300) return { kind: "confirmed", status, body };
  if (status === 429) {
    const ms = retryAfterMs(retryAfter);
    return {
      kind: "rejected",
      status,
      body,
      retryable: true,
      ...(ms !== undefined && { retryAfterMs: ms }),
    };
  }
  if (status >= 500)
    return { kind: "unknown", error: `provider answered ${status}; effect unknown` };
  return { kind: "rejected", status, body, retryable: false };
}

/** Send the exact journaled bytes. Any transport failure after sending is an unknown outcome. */
async function send(target: WriteTarget, req: PreparedRequest): Promise<DispatchResult> {
  const headers: Record<string, string> = {
    ...req.headers,
    authorization: target.authorization,
    "content-type":
      req.encoding === "form" ? "application/x-www-form-urlencoded" : "application/json",
  };
  let res: Response;
  let text: string;
  try {
    res = await request(target, req.path, {
      method: req.method,
      headers,
      body: req.body,
      signal: AbortSignal.timeout(target.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    return { kind: "unknown", error: `transport: ${(err as Error).message}` };
  }
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Keep the raw text; a confirmed but unreadable body becomes unknown in the executor.
  }
  if ((body as { livemode?: unknown } | null)?.livemode === true) {
    // A live-mode answer means real money moved or might have: never confirm it, reconcile it.
    return { kind: "unknown", error: "the provider answered in live mode; refusing to confirm" };
  }
  return classifyResponse(res.status, body, res.headers.get("retry-after"));
}

/** GET through the bound tenant with the vendor auth; throws on a non-2xx (reconcile → indeterminate). */
async function readJson<T>(target: WriteTarget, path: string): Promise<T> {
  const limit = target.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const body = await withTimeout(`GET ${path}`, limit, async (signal) => {
    const res = await request(target, path, {
      headers: { authorization: target.authorization },
      signal,
    });
    if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
    return JSON.parse(await readText(res, signal)) as T;
  });
  if ((body as { livemode?: unknown } | null)?.livemode === true) {
    throw new Error(`GET ${path} answered in live mode`);
  }
  return body;
}

const MAX_PAGES = 50;
const RefundPage = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      status: z.string().min(1),
      amount: z.int().nonnegative(),
      currency: z.string().regex(/^[a-z]{3}$/),
      charge: z.string().min(1),
      metadata: z.record(z.string(), z.string()).optional(),
    }),
  ),
  has_more: z.boolean(),
});
const CommentPage = z.object({
  comments: z.array(
    z.object({
      id: z.union([z.number(), z.string()]).optional(),
      body: z.string(),
      public: z.boolean(),
    }),
  ),
  next_page: z.string().min(1).nullable(),
});
type Comment = z.infer<typeof CommentPage>["comments"][number];

/** Find the comment carrying `marker` across every page of a ticket's comments. */
async function findMarkedComment(
  target: WriteTarget,
  ticketId: string,
  marker: string,
): Promise<
  { kind: "found"; comment: Comment } | { kind: "absent" } | { kind: "unknown"; detail: string }
> {
  let path = `/api/v2/tickets/${encodeURIComponent(ticketId)}/comments.json`;
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    if (seen.has(path)) return { kind: "unknown", detail: "repeated comment cursor" };
    seen.add(path);
    const parsed = CommentPage.safeParse(await readJson<unknown>(target, path));
    if (!parsed.success) return { kind: "unknown", detail: "invalid comment page" };
    const body = parsed.data;
    const comment = body.comments.find((c) => c.body.includes(marker));
    if (comment) return { kind: "found", comment };
    if (body.next_page === null) return { kind: "absent" };
    let next: URL;
    try {
      next = new URL(body.next_page, target.config.baseUrl);
    } catch {
      return { kind: "unknown", detail: "invalid comment cursor" };
    }
    if (next.origin !== new URL(target.config.baseUrl).origin || body.comments.length === 0) {
      return { kind: "unknown", detail: "untrusted or empty comment page" };
    }
    path = `${next.pathname}${next.search}`;
  }
  return { kind: "unknown", detail: `more than ${MAX_PAGES} pages of comments` };
}

/**
 * Stripe refunds. Form-encoded in a fixed field order (the simulator fingerprints path + raw body
 * bytes), idempotency key = operation key, and the key also stored in metadata so a later read can
 * find the refund.
 */
/**
 * A native Stripe target is narrow (decision 0013, §7): a test-mode secret key, a pinned account,
 * and never an operational world, so it can't stand in for one or reuse a grant bound to it.
 */
function assertNativeTarget(target: WriteTarget): void {
  if (!/^Bearer sk_test_[A-Za-z0-9]+$/.test(target.authorization)) {
    throw new Error("a native Stripe writer needs a test-mode secret key (sk_test_…)");
  }
  if (target.world === "operational") {
    throw new Error("a native Stripe sandbox is never an operational world");
  }
  if (!target.accountId) throw new Error("a native Stripe writer needs a pinned account ID");
}

export function stripeWriter(target: WriteTarget): ProviderWriter {
  if (target.transport === "native") assertNativeTarget(target);
  const credits = stripeCreditWriter(target);
  let accountChecked = false;
  /** A native writer checks, before anything is journaled, that the key is the pinned account's. */
  const checkAccount = async () => {
    if (target.transport !== "native" || accountChecked) return;
    const account = await readJson<{ id?: unknown }>(target, "/v1/account");
    if (account.id !== target.accountId) {
      throw new Error(`the key belongs to account ${String(account.id)}, not the pinned one`);
    }
    accountChecked = true;
  };
  return {
    vendor: "stripe",
    // Same key + same bytes either creates the refund (or credit) once or replays the response.
    idempotentResend: (action: Action) =>
      action.kind === "stripe.refund.create" || action.kind === "stripe.customer.balanceCredit",
    // A credit checks the customer's currency first; Era takes any, Stripe doesn't.
    async preconditions(action: Action, ctx: WorldContext): Promise<Preconditions> {
      assertTarget(target, ctx);
      await checkAccount();
      return action.kind === "stripe.customer.balanceCredit"
        ? credits.preconditions(action, ctx)
        : {};
    },
    prepare(action: Action, _bindings: ResolvedBindings, operationKey: string): PreparedRequest {
      if (action.kind === "stripe.customer.balanceCredit") {
        return credits.prepare(action, operationKey);
      }
      if (action.kind !== "stripe.refund.create") throw new Error(`stripe can't ${action.kind}`);
      const body = new URLSearchParams([
        ["charge", action.args.chargeId],
        ["amount", String(action.args.amount.amountMinor)],
        ["reason", action.args.reason],
        ["metadata[rehearsal_op]", operationKey],
      ]).toString();
      return {
        method: "POST",
        path: "/v1/refunds",
        encoding: "form",
        body,
        headers: { "idempotency-key": operationKey },
      };
    },
    async dispatch(req: PreparedRequest, ctx: WorldContext) {
      assertTarget(target, ctx);
      const result = await send(target, req);
      // 409 here means the key is in use by a concurrent request that may still apply.
      if (result.kind === "rejected" && result.status === 409) {
        return { kind: "unknown", error: "idempotency key in use by a concurrent request" };
      }
      return result;
    },
    /** Find the refund by the operation key stored in its metadata, among all refunds of the charge. */
    async reconcile(attempt: Attempt, action: Action, ctx: WorldContext): Promise<ReconcileResult> {
      assertTarget(target, ctx);
      if (action.kind === "stripe.customer.balanceCredit") {
        return credits.reconcile(attempt, action, ctx);
      }
      if (action.kind !== "stripe.refund.create") throw new Error(`stripe can't ${action.kind}`);
      let path = `/v1/refunds?charge=${encodeURIComponent(action.args.chargeId)}&limit=100`;
      const seen = new Set<string>();
      for (let page = 0; page < MAX_PAGES; page++) {
        const parsed = RefundPage.safeParse(await readJson<unknown>(target, path));
        if (!parsed.success) return { kind: "indeterminate", detail: "invalid refund page" };
        const list = parsed.data;
        if (
          list.data.some((r) => seen.has(r.id)) ||
          new Set(list.data.map((r) => r.id)).size !== list.data.length
        )
          return { kind: "indeterminate", detail: "repeated refund cursor" };
        for (const refund of list.data) seen.add(refund.id);
        const refund = list.data.find((r) => r.metadata?.rehearsal_op === attempt.operationKey);
        if (refund) {
          const effect = {
            "refund.id": refund.id,
            "refund.status": refund.status,
            "refund.amount": refund.amount,
            charge: refund.charge,
            currency: refund.currency,
          };
          // A changed revision may be reconciling older content: correlate to the bytes
          // that were actually dispatched, then let the executor compare revisions.
          const sent = new URLSearchParams(attempt.request.body);
          const original = {
            ...action,
            args: {
              ...action.args,
              chargeId: sent.get("charge") ?? "",
              amount: { ...action.args.amount, amountMinor: Number(sent.get("amount")) },
            },
          };
          if (refund.status === "pending" || refund.status === "requires_action") {
            // Not settled yet: neither applied nor contradicted; a later read decides.
            return { kind: "indeterminate", detail: `the refund is ${refund.status}` };
          }
          if (!refundEffectMatches(original, effect)) {
            return {
              kind: "indeterminate",
              detail: "refund read contradicts the journaled operation",
              contradicts: true,
            };
          }
          return {
            kind: "applied",
            providerRef: { vendor: "stripe", kind: "refund", id: refund.id },
            effect,
          };
        }
        const last = list.data.at(-1);
        if (!list.has_more) return { kind: "not_applied" };
        if (!last) return { kind: "indeterminate", detail: "empty refund page with has_more" };
        path = `/v1/refunds?charge=${encodeURIComponent(action.args.chargeId)}&limit=100&starting_after=${encodeURIComponent(last.id)}`;
      }
      return { kind: "indeterminate", detail: `more than ${MAX_PAGES} pages of refunds` };
    },
  };
}

const ticketPath = (id: string) => `/api/v2/tickets/${encodeURIComponent(id)}.json`;

/** The `updated_stamp` a journaled Zendesk body was prepared with, if any. */
function stampIn(body: string): Preconditions {
  try {
    const stamp = (JSON.parse(body) as { ticket?: { updated_stamp?: unknown } }).ticket
      ?.updated_stamp;
    return typeof stamp === "string" ? { updated_stamp: stamp } : {};
  } catch {
    return {};
  }
}

/**
 * Zendesk ticket writes over REST. A field patch is guarded with `safe_update` + the
 * `updated_stamp` read just before (a native guard with a documented 1-second limit). A private
 * note always sends `public: false` explicitly, because REST defaults comments to public. A public
 * reply goes through `zendeskReplyWriter`.
 */
export function zendeskWriter(target: WriteTarget): ProviderWriter {
  const replies = zendeskReplyWriter(target);
  return {
    vendor: "zendesk",
    async preconditions(action: Action, ctx: WorldContext): Promise<Preconditions> {
      assertTarget(target, ctx);
      if (action.kind !== "zendesk.ticket.patchFields") return {};
      const { ticketId } = action.args;
      const limit = target.timeoutMs ?? REQUEST_TIMEOUT_MS;
      const { ticket } = await withTimeout(`GET ticket ${ticketId}`, limit, async (signal) => {
        const res = await eraFetch(target.config, ticketPath(ticketId), {
          headers: { authorization: target.authorization },
          signal,
        });
        if (!res.ok) throw new Error(`GET ticket ${ticketId} → ${res.status}`);
        return JSON.parse(await readText(res, signal)) as { ticket?: { updated_at?: unknown } };
      });
      if (typeof ticket?.updated_at !== "string") throw new Error("ticket has no updated_at");
      return { updated_stamp: ticket.updated_at };
    },
    preconditionsOf(request: Attempt["request"]): Preconditions {
      return stampIn(request.body);
    },
    prepare(
      action: Action,
      bindings: ResolvedBindings,
      operationKey: string,
      pre: Preconditions = {},
    ): PreparedRequest {
      if (action.kind === "zendesk.ticket.patchFields") {
        const stamp = pre.updated_stamp;
        if (!stamp) throw new Error("guarded patch needs an updated_stamp precondition");
        // Explicit key order keeps the bytes deterministic.
        const ticket: Record<string, unknown> = {};
        if (action.args.set.priority !== undefined) ticket.priority = action.args.set.priority;
        if (action.args.set.status !== undefined) ticket.status = action.args.set.status;
        ticket.safe_update = true;
        ticket.updated_stamp = stamp;
        return {
          method: "PUT",
          path: ticketPath(action.args.ticketId),
          encoding: "json",
          body: JSON.stringify({ ticket }),
          headers: {},
        };
      }
      if (action.kind === "zendesk.ticket.appendPrivateNote") {
        const body = noteBodyFor(action, bindings, operationKey);
        return {
          method: "PUT",
          path: ticketPath(action.args.ticketId),
          encoding: "json",
          body: JSON.stringify({ ticket: { comment: { body, public: false } } }),
          headers: {},
        };
      }
      if (action.kind === "zendesk.ticket.appendPublicReply") {
        return replies.prepare(action, operationKey);
      }
      throw new Error(`zendesk can't ${action.kind}`);
    },
    async dispatch(req: PreparedRequest, ctx: WorldContext) {
      assertTarget(target, ctx);
      return send(target, req);
    },
    async reconcile(attempt: Attempt, action: Action, ctx: WorldContext): Promise<ReconcileResult> {
      assertTarget(target, ctx);
      if (
        action.kind === "stripe.refund.create" ||
        action.kind === "stripe.customer.balanceCredit" ||
        action.kind === "slack.message.postSummary"
      ) {
        throw new Error(`zendesk can't ${action.kind}`);
      }
      if (action.kind === "zendesk.ticket.appendPublicReply") {
        return replies.reconcile(attempt, action, ctx);
      }
      const ref = { vendor: "zendesk", kind: "ticket", id: action.args.ticketId } as const;
      if (action.kind === "zendesk.ticket.appendPrivateNote") {
        // The note carries its operation marker; look for it across every page of comments.
        const found = await findMarkedComment(
          target,
          action.args.ticketId,
          operationMarker(attempt.operationKey),
        );
        if (found.kind === "found") return { kind: "applied", providerRef: ref, effect: {} };
        if (found.kind === "absent") return { kind: "not_applied" };
        return { kind: "indeterminate", detail: found.detail };
      }
      if (action.kind === "zendesk.ticket.patchFields") {
        const { ticket } = await readJson<{ ticket: Record<string, unknown> }>(
          target,
          ticketPath(action.args.ticketId),
        );
        const observed = {
          priority: ticket.priority,
          status: ticket.status,
          updated_at: ticket.updated_at,
        };
        const ours = Object.entries(action.args.set).every(
          ([field, value]) => value === undefined || ticket[field] === value,
        );
        if (ours) return { kind: "applied", providerRef: ref, effect: observed };
        // Untouched since the read our guarded write was based on: it never landed.
        if (stampIn(attempt.request.body).updated_stamp === ticket.updated_at)
          return { kind: "not_applied" };
        return {
          kind: "indeterminate",
          detail:
            "ticket changed since our read and doesn't hold our values; can't tell whose write won",
        };
      }
      return { kind: "indeterminate", detail: "unsupported zendesk action" };
    },
  };
}

/** The write side of `zendesk.ticket.appendPublicReply` (T3.11); `zendeskWriter` routes replies here. */
export interface ZendeskReplyWriter {
  vendor: "zendesk";
  prepare(action: ReplyAction, operationKey: string): PreparedRequest;
  dispatch(req: PreparedRequest, ctx: WorldContext): Promise<DispatchResult>;
  reconcile(attempt: Attempt, action: ReplyAction, ctx: WorldContext): Promise<ReconcileResult>;
}

/**
 * Public customer replies. The comment is the approved body (re-rendered from its template and
 * checked byte for byte) plus the operation marker, sent with explicit `public: true`. Zendesk has
 * no exactly-once append, so there is no idempotent re-send: an unknown outcome is resolved by
 * reading the ticket's comments for the marker, and the found comment must be exactly what was
 * sent and public.
 */
export function zendeskReplyWriter(target: WriteTarget): ZendeskReplyWriter {
  return {
    vendor: "zendesk",
    prepare(action, operationKey) {
      return {
        method: "PUT",
        path: ticketPath(action.args.ticketId),
        encoding: "json",
        body: JSON.stringify({
          ticket: { comment: { body: replyCommentFor(action, operationKey), public: true } },
        }),
        headers: {},
      };
    },
    async dispatch(req, ctx) {
      assertTarget(target, ctx);
      return send(target, req);
    },
    async reconcile(attempt, action, ctx) {
      assertTarget(target, ctx);
      const found = await findMarkedComment(
        target,
        action.args.ticketId,
        operationMarker(attempt.operationKey),
      );
      if (found.kind === "absent") return { kind: "not_applied" };
      if (found.kind === "unknown") return { kind: "indeterminate", detail: found.detail };
      let sent: unknown;
      try {
        sent = (JSON.parse(attempt.request.body) as { ticket?: { comment?: { body?: unknown } } })
          .ticket?.comment?.body;
      } catch {
        return { kind: "indeterminate", detail: "journaled reply request is unreadable" };
      }
      if (found.comment.body !== sent || !found.comment.public) {
        return {
          kind: "indeterminate",
          detail: "a comment carries this reply's marker but isn't the public text that was sent",
        };
      }
      return {
        kind: "applied",
        providerRef: { vendor: "zendesk", kind: "ticket", id: action.args.ticketId },
        effect: {
          ...(found.comment.id !== undefined && { "comment.id": String(found.comment.id) }),
          public: true,
        },
      };
    },
  };
}

const BalanceTransactionPage = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      amount: z.number(),
      currency: z.string(),
      customer: z.string(),
      type: z.string(),
      metadata: z.record(z.string(), z.string()).nullable().optional(),
    }),
  ),
  has_more: z.boolean(),
});

/** The write side of `stripe.customer.balanceCredit` (T3.12). `stripeWriter` routes credits here. */
export interface StripeCreditWriter {
  vendor: "stripe";
  idempotentResend(action: CreditAction): boolean;
  preconditions(action: CreditAction, ctx: WorldContext): Promise<Preconditions>;
  prepare(action: CreditAction, operationKey: string): PreparedRequest;
  dispatch(req: PreparedRequest, ctx: WorldContext): Promise<DispatchResult>;
  reconcile(attempt: Attempt, action: CreditAction, ctx: WorldContext): Promise<ReconcileResult>;
}

/**
 * Customer balance credits: a negative customer balance transaction, form-encoded in a fixed
 * order, with the operation key as the idempotency key and in metadata (T1.19 showed Era replays
 * the same key and bytes and refuses other bytes). Era takes any currency, Stripe doesn't, so the
 * customer's currency is checked before the credit is prepared.
 */
export function stripeCreditWriter(target: WriteTarget): StripeCreditWriter {
  const path = (customerId: string) =>
    `/v1/customers/${encodeURIComponent(customerId)}/balance_transactions`;
  return {
    vendor: "stripe",
    idempotentResend: () => true,
    async preconditions(action, ctx) {
      assertTarget(target, ctx);
      const customer = await readJson<{ currency?: unknown }>(
        target,
        `/v1/customers/${encodeURIComponent(action.args.customerId)}`,
      );
      // A customer without a currency takes the first balance transaction's, as Stripe does.
      if (customer.currency !== null && customer.currency !== undefined) {
        if (customer.currency !== action.args.amount.currency) {
          throw new Error(
            `customer ${action.args.customerId} is in ${String(customer.currency)}, the credit is in ${action.args.amount.currency}`,
          );
        }
      }
      return {};
    },
    prepare(action, operationKey) {
      if (
        !Number.isInteger(action.args.amount.amountMinor) ||
        action.args.amount.amountMinor <= 0
      ) {
        throw new Error("a balance credit must be a positive integer amount");
      }
      // An empty value would unset the tag and bring back an untagged credit.
      if (action.args.chargeId.trim().length === 0) {
        throw new Error("a balance credit must name the charge it remedies");
      }
      const body = new URLSearchParams([
        ["amount", String(-action.args.amount.amountMinor)],
        ["currency", action.args.amount.currency],
        // The charge this credit remedies, so a refund of it counts as the same remedy (T4.10).
        ["metadata[charge]", action.args.chargeId],
        ["metadata[rehearsal_op]", operationKey],
      ]).toString();
      return {
        method: "POST",
        path: path(action.args.customerId),
        encoding: "form",
        body,
        headers: { "idempotency-key": operationKey },
      };
    },
    async dispatch(req, ctx) {
      assertTarget(target, ctx);
      const result = await send(target, req);
      // 409 here means the key is in use by a concurrent request that may still apply.
      if (result.kind === "rejected" && result.status === 409) {
        return { kind: "unknown", error: "idempotency key in use by a concurrent request" };
      }
      return result;
    },
    /** Find the credit by the operation key in its metadata, among all the customer's transactions. */
    async reconcile(attempt, action, ctx) {
      assertTarget(target, ctx);
      let page = `${path(action.args.customerId)}?limit=100`;
      const seen = new Set<string>();
      for (let n = 0; n < MAX_PAGES; n++) {
        const parsed = BalanceTransactionPage.safeParse(await readJson<unknown>(target, page));
        if (!parsed.success)
          return { kind: "indeterminate", detail: "invalid balance transaction page" };
        const list = parsed.data;
        if (
          list.data.some((t) => seen.has(t.id)) ||
          new Set(list.data.map((t) => t.id)).size !== list.data.length
        ) {
          return { kind: "indeterminate", detail: "repeated balance transaction cursor" };
        }
        for (const t of list.data) seen.add(t.id);
        const tx = list.data.find((t) => t.metadata?.rehearsal_op === attempt.operationKey);
        if (tx) {
          const effect = {
            "credit.id": tx.id,
            "credit.amount": tx.amount,
            "credit.type": tx.type,
            "credit.charge": tx.metadata?.charge ?? "",
            customer: tx.customer,
            currency: tx.currency,
          };
          // Correlate to the bytes that were actually dispatched (a revision may differ).
          const sent = new URLSearchParams(attempt.request.body);
          const original: CreditAction = {
            ...action,
            args: {
              ...action.args,
              chargeId: sent.get("metadata[charge]") ?? "",
              amount: {
                amountMinor: -Number(sent.get("amount")),
                currency: sent.get("currency") ?? "",
              },
            },
          };
          if (!creditEffectMatches(original, effect)) {
            return {
              kind: "indeterminate",
              detail: "credit read contradicts the journaled operation",
              contradicts: true,
            };
          }
          return {
            kind: "applied",
            providerRef: { vendor: "stripe", kind: "customer_balance_transaction", id: tx.id },
            effect,
          };
        }
        const last = list.data.at(-1);
        if (!list.has_more) return { kind: "not_applied" };
        if (!last)
          return { kind: "indeterminate", detail: "empty balance transaction page with has_more" };
        page = `${path(action.args.customerId)}?limit=100&starting_after=${encodeURIComponent(last.id)}`;
      }
      return {
        kind: "indeterminate",
        detail: `more than ${MAX_PAGES} pages of balance transactions`,
      };
    },
  };
}

/** `chat.postMessage` errors Slack documents as a refusal with nothing posted. */
const SLACK_REFUSALS = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "msg_too_long",
  "no_text",
  "too_many_attachments",
  "restricted_action",
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "missing_scope",
  "invalid_arguments",
  "invalid_arg_name",
  "invalid_charset",
  "invalid_form_data",
  "invalid_post_type",
  "missing_post_type",
]);

const SlackHistory = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  messages: z
    .array(z.object({ ts: z.string(), text: z.string().optional(), bot_id: z.string().optional() }))
    .optional(),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});

/** Slack's text escaping: `&`, `<` and `>` come back as entities. */
function unescapeSlack(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** The write side of `slack.message.postSummary` (T3.10). `slackProviderWriter` wraps it for `executeRun`. */
export interface SlackWriter {
  vendor: "slack";
  prepare(action: SummaryAction, resolved: ResolvedBindings, operationKey: string): PreparedRequest;
  dispatch(req: PreparedRequest, ctx: WorldContext): Promise<DispatchResult>;
  reconcile(attempt: Attempt, action: SummaryAction, ctx: WorldContext): Promise<ReconcileResult>;
}

/**
 * Slack summary posts over the Web API (`chat.postMessage`). Slack doesn't deduplicate posts (not
 * even on `client_msg_id`), so there is no idempotent re-send: a post whose outcome is unknown is
 * resolved by reading `conversations.history` for its operation marker, and the executor never
 * re-sends it on a negative read. Slack answers a refusal with HTTP 200 and `ok: false`.
 */
export function slackWriter(target: WriteTarget): SlackWriter {
  return {
    vendor: "slack",
    prepare(action, resolved, operationKey) {
      return {
        method: "POST",
        path: "/api/chat.postMessage",
        encoding: "json",
        body: JSON.stringify({
          channel: action.args.channelId,
          text: summaryTextFor(action, resolved, operationKey),
        }),
        headers: {},
      };
    },
    async dispatch(req, ctx) {
      assertTarget(target, ctx);
      const result = await send(target, req);
      if (result.kind !== "confirmed") return result;
      const body = result.body as { ok?: unknown; error?: unknown; ts?: unknown };
      if (body?.ok === true && typeof body.ts === "string") return result;
      if (body?.ok === false && body.error === "ratelimited") {
        return { kind: "rejected", status: 429, body, retryable: true };
      }
      if (body?.ok === false && typeof body.error === "string" && SLACK_REFUSALS.has(body.error)) {
        // A definite refusal: Slack documents these as nothing posted.
        return { kind: "rejected", status: 400, body, retryable: false };
      }
      // Anything else (internal_error, fatal_error, an unknown code, no ok/ts) may have posted:
      // reconcile by reading, never treat it as refused.
      return {
        kind: "unknown",
        error: `Slack answered ${body?.ok === false ? String(body.error) : "2xx without ok/ts"}; post unknown`,
      };
    },
    async reconcile(attempt, action, ctx) {
      assertTarget(target, ctx);
      const marker = operationMarker(attempt.operationKey);
      let sent: string;
      try {
        sent = String((JSON.parse(attempt.request.body) as { text?: unknown }).text);
      } catch {
        return { kind: "indeterminate", detail: "journaled Slack request is unreadable" };
      }
      // No `oldest` window: message timestamps come from the provider's clock (Era's is simulated),
      // so a window from ours could hide the very post we look for. Page the whole history.
      const base = `/api/conversations.history?channel=${encodeURIComponent(action.args.channelId)}&limit=200`;
      let path = base;
      const cursors = new Set<string>();
      /** A message carrying the marker that isn't our exact post (a quote, a forward, an edit). */
      let lookalike = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const parsed = SlackHistory.safeParse(await readJson<unknown>(target, path));
        if (!parsed.success) return { kind: "indeterminate", detail: "invalid Slack history page" };
        const history = parsed.data;
        if (!history.ok) {
          return { kind: "indeterminate", detail: `Slack history: ${history.error ?? "not ok"}` };
        }
        for (const m of history.messages ?? []) {
          if (!m.text?.includes(marker)) continue;
          // Ours is a bot post with exactly the journaled text (Slack escapes &, < and >).
          if (m.bot_id !== undefined && unescapeSlack(m.text) === sent) {
            return {
              kind: "applied",
              providerRef: { vendor: "slack", kind: "message", id: m.ts },
              effect: { "message.ts": m.ts, channel: action.args.channelId },
            };
          }
          lookalike = true;
        }
        const next = history.response_metadata?.next_cursor;
        if (!history.has_more) {
          // Something carries our marker but isn't our post: whether ours exists can't be told.
          return lookalike
            ? {
                kind: "indeterminate",
                detail: "only messages that aren't this exact post carry its marker",
              }
            : { kind: "not_applied" };
        }
        if (!next) return { kind: "indeterminate", detail: "more Slack history but no cursor" };
        if (cursors.has(next)) return { kind: "indeterminate", detail: "repeated Slack cursor" };
        cursors.add(next);
        path = `${base}&cursor=${encodeURIComponent(next)}`;
      }
      return { kind: "indeterminate", detail: `more than ${MAX_PAGES} pages of Slack history` };
    },
  };
}

/** `slackWriter` as the executor's writer: it posts run summaries and refuses anything else. */
export function slackProviderWriter(target: WriteTarget): ProviderWriter {
  const slack = slackWriter(target);
  const summary = (action: Action) => {
    if (action.kind !== "slack.message.postSummary") throw new Error(`slack can't ${action.kind}`);
    return action;
  };
  return {
    vendor: "slack",
    prepare: (action, resolved, operationKey) =>
      slack.prepare(summary(action), resolved, operationKey),
    dispatch: (req, ctx) => slack.dispatch(req, ctx),
    reconcile: (attempt, action, ctx) => slack.reconcile(attempt, summary(action), ctx),
  };
}

/** Join T1's read half with this write half into one ProviderPort. */
export function withWriter(
  read: Pick<ProviderPort, "observe" | "query">,
  write: ProviderWriter,
): ProviderPort {
  return { ...write, observe: read.observe, query: read.query };
}

/** Until T1's read adapters land: a port whose reads refuse loudly instead of guessing. */
export function writeOnly(write: ProviderWriter): ProviderPort {
  const refuse = async (): Promise<never> => {
    throw new Error(`${write.vendor} read side is not wired yet (T1.3)`);
  };
  return withWriter({ observe: refuse, query: refuse }, write);
}
