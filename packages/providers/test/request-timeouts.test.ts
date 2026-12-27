import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type {
  Action,
  Attempt,
  EntityRef,
  PlanManifest,
  QueryPredicate,
} from "@rehearsal/contracts";
import { createReadGuard } from "@rehearsal/core";
import { happyPathBundle } from "@rehearsal/testkit";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ProviderReader,
  REQUEST_TIMEOUT_MS,
  readVerifierEffects,
  rehearsalWorkerWorlds,
  stripeReader,
  stripeWriter,
  TENANT_TOKEN_ROUTE,
  type WorldConfig,
  workerWorlds,
  zendeskReader,
  zendeskWriter,
} from "../src";

// A real loopback server: a mocked fetch can't show whether a limit also covers the answer's body.
type Fault = "silent" | "half a body" | "dropped mid-body";
const FAULTS: Fault[] = ["silent", "half a body", "dropped mid-body"];

let server: Server;
let base: string;
let fault: { path: RegExp; kind: Fault; times: number } | null = null;
let delayMs: (path: string) => number = () => 0;
let answer: (path: string, params: URLSearchParams) => unknown = () => ({});
let seen: string[] = [];

function broken(res: ServerResponse, kind: Fault, text: string) {
  if (kind === "silent") return;
  res.writeHead(200, { "content-length": Buffer.byteLength(text) });
  res.write(text.slice(0, text.length / 2));
  if (kind === "dropped mid-body") setTimeout(() => res.destroy(), 5);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url ?? "", "http://x");
    seen.push(url.pathname);
    const text = JSON.stringify(answer(url.pathname, url.searchParams));
    if (fault && fault.times > 0 && fault.path.test(url.pathname)) {
      fault.times--;
      return broken(res, fault.kind, text);
    }
    setTimeout(() => res.end(text), delayMs(url.pathname));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Every limit asked for, in ms. Each one really fires after `LIMIT` ms, so tests don't wait 10 s. */
const LIMIT = 300;
let limits: number[] = [];
beforeEach(() => {
  fault = null;
  delayMs = () => 0;
  answer = era;
  seen = [];
  limits = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(ms);
    return real(LIMIT);
  });
});
afterEach(() => vi.restoreAllMocks());

const CHARGE = {
  id: "ch_1",
  customer: "cus_1",
  amount: 4210,
  amount_refunded: 0,
  currency: "cad",
  status: "succeeded",
  invoice: "in_1",
  created: 1_788_300_000,
};
const TICKET = { id: 7, priority: "normal", status: "open", requester_id: 9, external_id: null };

function era(path: string): unknown {
  if (path === "/v1/charges") return { data: [CHARGE], has_more: false };
  if (path === "/v1/charges/ch_1") return CHARGE;
  if (path === "/v1/customers/cus_1") return { id: "cus_1", currency: "cad" };
  if (path.endsWith("/balance_transactions")) return { data: [], has_more: false };
  if (path === "/api/v2/tickets/7.json") return { ticket: TICKET };
  if (path.endsWith("/requested.json")) return { tickets: [TICKET], next_page: null, count: 1 };
  if (path.endsWith("/comments.json")) return { comments: [], next_page: null };
  if (path.startsWith("/api/v2/tickets/")) return { ticket: { priority: "high", status: "open" } };
  if (path === "/v1/refunds") return { data: [], has_more: false };
  if (path.startsWith("/internal/")) {
    return {
      token: "jwt",
      expiresAt: Date.now() + 3_600_000,
      tenant: "rh-abcd1234",
      baseUrl: base,
    };
  }
  return {};
}

const WORLD = { world: "operational", tenant: "t" } as const;
function readers(config: WorldConfig = { baseUrl: base, tenant: "t", tenantToken: "jwt" }) {
  const target = {
    world: "operational",
    config,
    authorization: "Bearer x",
    timeoutMs: REQUEST_TIMEOUT_MS,
  } as const;
  return { stripe: stripeReader(target), zendesk: zendeskReader(target) };
}

const charge: EntityRef = { vendor: "stripe", kind: "charge", id: "ch_1" };
const customer: EntityRef = { vendor: "stripe", kind: "customer", id: "cus_1" };
const ticket: EntityRef = { vendor: "zendesk", kind: "ticket", id: "7" };
const charges: QueryPredicate = {
  kind: "stripe.charges.byCustomerInWindow",
  customerId: "cus_1",
  createdGte: "2026-09-01T00:00:00Z",
  createdLt: "2026-10-01T00:00:00Z",
};
const tickets: QueryPredicate = { kind: "zendesk.tickets.byRequester", requesterId: "9" };

/** A refund, a credit and a ticket patch whose evidence is what this server really answers. */
async function planned() {
  const { stripe, zendesk } = readers();
  const cutoff = "2026-10-01T00:00:00Z";
  const observations = [
    { ...(await stripe.observe(charge, WORLD)), id: "o_charge" },
    { ...(await stripe.observe(customer, WORLD)), id: "o_customer" },
    { ...(await zendesk.observe(ticket, WORLD)), id: "o_ticket" },
  ];
  const queryObservations = [
    { ...(await stripe.query(charges, cutoff, WORLD)), id: "q_charges" },
    { ...(await zendesk.query(tickets, cutoff, WORLD)), id: "q_tickets" },
  ];
  const [refund, patch] = happyPathBundle().manifest.actions;
  const manifest = { ...happyPathBundle().manifest, observations, queryObservations };
  const money = { chargeId: "ch_1", amount: { amountMinor: 4210, currency: "cad" } };
  const actions = {
    refund: {
      ...refund,
      evidence: ["o_charge"],
      queryEvidence: ["q_charges"],
      args: { ...refund?.args, ...money },
    },
    refundByCharge: {
      ...refund,
      evidence: ["o_charge", "o_customer"],
      queryEvidence: [],
      args: { ...refund?.args, ...money },
    },
    patch: {
      ...patch,
      evidence: ["o_ticket"],
      queryEvidence: ["q_tickets"],
      args: { ...patch?.args, ticketId: "7" },
    },
  } as unknown as Record<"refund" | "refundByCharge" | "patch", Action>;
  const guard = createReadGuard({
    providers: readers() as never,
    worlds: { stripe: WORLD, zendesk: WORLD },
    clock: { now: () => new Date() },
  });
  return {
    check: (name: keyof typeof actions) =>
      guard(actions[name], {
        manifest: manifest as PlanManifest,
        confirmedReceipts: [],
        priorRemedies: [],
      }),
  };
}

describe("a guard read that never finishes holds its step", () => {
  it.each(["refund", "refundByCharge", "patch"] as const)(
    "admits the %s while every read answers",
    async (name) => {
      const { check } = await planned();
      expect(await check(name)).toBeNull();
    },
  );

  const reads = [
    ["the charge list", "refund", /^\/v1\/charges$/],
    ["one charge", "refundByCharge", /^\/v1\/charges\/ch_1$/],
    ["the customer", "refundByCharge", /^\/v1\/customers\/cus_1$/],
    ["the balance credits", "refund", /balance_transactions$/],
    ["the ticket", "patch", /tickets\/7\.json$/],
    ["the ticket list", "patch", /requested\.json$/],
  ] as const;
  it.each(reads.flatMap((r) => FAULTS.map((f) => [...r, f] as const)))(
    "%s (%s): %s %s",
    async (_what, name, path, kind) => {
      const { check } = await planned();
      fault = { path, kind, times: 1 };
      limits = [];
      expect(await check(name)).toMatchObject({ kind: "evidence_unavailable" });
      expect(fault.times).toBe(0);
      expect(new Set(limits)).toEqual(new Set([REQUEST_TIMEOUT_MS]));
    },
  );

  it("names the request that ran out of time", async () => {
    const { check } = await planned();
    fault = { path: /tickets\/7\.json$/, kind: "half a body", times: 1 };
    expect(await check("patch")).toEqual({
      kind: "evidence_unavailable",
      evidenceId: "o_ticket",
      detail: "re-read failed: GET /api/v2/tickets/7.json: no complete answer within 10 s",
    });
  });

  it.each(["a guard read", "a patch's precondition read", "a reconcile read"])(
    "still ends when garbage is collected while a body is being read: %s",
    async (what) => {
      // Node drops fetch's link to its signal here, so the signal alone left many of these waiting
      // out the 300 s default.
      setFlagsFromString("--expose_gc");
      const collect = setInterval(runInNewContext("gc") as () => void, 10);
      fault = { path: /./, kind: "half a body", times: 40 };
      const target = {
        world: "operational",
        config: { baseUrl: base, tenant: "t", tenantToken: "jwt" },
        authorization: "Bearer x",
      } as const;
      const [refund, patch] = happyPathBundle().manifest.actions as [Action, Action];
      const read = async (): Promise<unknown> => {
        if (what === "a guard read") return readers().zendesk.observe(ticket, WORLD);
        if (what === "a reconcile read") {
          return stripeWriter(target).reconcile({} as Attempt, refund, WORLD);
        }
        return zendeskWriter(target).preconditions?.(patch, WORLD);
      };
      try {
        const settled = await Promise.allSettled(Array.from({ length: 40 }, read));
        for (const r of settled) {
          expect(r).toMatchObject({
            status: "rejected",
            reason: { message: expect.stringMatching(/^GET .*: no complete answer within 10 s$/) },
          });
        }
        expect(new Set(limits)).toEqual(new Set([REQUEST_TIMEOUT_MS]));
      } finally {
        clearInterval(collect);
      }
    },
  );

  it("limits each page, not the whole list: a long account on a slow network is read whole", async () => {
    const pages = 8;
    delayMs = () => LIMIT / 3;
    answer = (_path, params) => {
      const n = Number(params.get("starting_after")?.slice(3) ?? 0) + 1;
      return { data: [{ ...CHARGE, id: `ch_${n}` }], has_more: n < pages };
    };
    const started = performance.now();
    const read = await readers().stripe.query(charges, "2026-10-01T00:00:00Z", WORLD);
    expect(performance.now() - started).toBeGreaterThan(LIMIT);
    expect(read).toMatchObject({ complete: true });
    expect(read.matchingIds).toHaveLength(pages);
  });
});

const workerEnv = () => ({
  REHEARSAL_API_URL: base,
  EXECUTOR_WORKER_SECRET: "s",
  ERA_STRIPE_OPERATIONAL_URL: base,
  ERA_ZENDESK_OPERATIONAL_URL: base,
});
const MINT = new RegExp(TENANT_TOKEN_ROUTE);
const token = (config: WorldConfig) => (config.tenantToken as { get(): Promise<string> }).get();

describe("a tenant-token mint that never finishes", () => {
  it.each(FAULTS)("fails closed and is asked for again on the next use: %s", async (kind) => {
    const { stripe } = workerWorlds("executor", workerEnv());
    fault = { path: MINT, kind, times: 1 };
    await expect(token(stripe)).rejects.toThrow(/no valid Era tenant token: /);
    expect(limits).toEqual([REQUEST_TIMEOUT_MS]);
    expect(await token(stripe)).toBe("jwt");
    expect(seen).toEqual([TENANT_TOKEN_ROUTE, TENANT_TOKEN_ROUTE]);
  });

  it.each(FAULTS)("fails a rehearsal worker's mint closed too: %s", async (kind) => {
    const { zendesk } = rehearsalWorkerWorlds("abcd1234", {
      REHEARSAL_API_URL: base,
      REHEARSAL_WORKER_SECRET: "s",
      ERA_STRIPE_REHEARSAL_URL: base,
      ERA_ZENDESK_REHEARSAL_URL: base,
    });
    fault = { path: /rehearsal-tenant-token$/, kind, times: 1 };
    await expect(token(zendesk)).rejects.toThrow(/no valid Era tenant token: /);
    expect(limits).toEqual([REQUEST_TIMEOUT_MS]);
    expect(await token(zendesk)).toBe("jwt");
  });

  const read = (reader: ProviderReader) => reader.observe(charge, WORLD);
  const bound = (clock?: { now(): Date }) => {
    const { stripe } = workerWorlds("executor", workerEnv(), { clock });
    return readers({ ...stripe, tenant: "t" }).stripe;
  };

  it("sends no read without a token, and says the token is what was missing", async () => {
    fault = { path: MINT, kind: "silent", times: 1 };
    await expect(read(bound())).rejects.toThrow(
      "tenant token for GET /v1/charges/ch_1: no complete answer within 10 s",
    );
    expect(seen).toEqual([TENANT_TOKEN_ROUTE]);
  });

  it("doesn't charge a slow mint to the read that waited for it", async () => {
    delayMs = () => LIMIT * 0.7; // each fits its own limit; together they wouldn't fit one
    await expect(read(bound())).resolves.toMatchObject({ entity: charge });
  });

  it("fails the read when a refresh hangs, even with the old token still valid", async () => {
    let now = Date.now();
    const stripe = bound({ now: () => new Date(now) });
    await read(stripe);
    now += 3_600_000 - 60_000; // a minute of life left: inside the refresh margin
    fault = { path: MINT, kind: "silent", times: 1 };
    seen = [];
    await expect(read(stripe)).rejects.toThrow(/no complete answer within 10 s/);
    expect(seen).toEqual([TENANT_TOKEN_ROUTE]);
    await expect(read(stripe)).resolves.toMatchObject({ entity: charge });
  });
});

describe("a verifier read that never finishes", () => {
  const { manifest } = happyPathBundle();
  const reads = () => {
    const config = { baseUrl: base, tenant: "rh-abcd1234", tenantToken: "jwt" };
    return readVerifierEffects({
      manifest,
      rehearsalId: "abcd1234",
      scenario: { id: "clean", version: 1 },
      worlds: { stripe: config, zendesk: config },
      env: { ERA_STRIPE_REHEARSAL_URL: base, ERA_ZENDESK_REHEARSAL_URL: base },
    });
  };

  it.each(
    (["refunds", "tickets", "comments"] as const).flatMap((k) =>
      FAULTS.map((f) => [k, f] as const),
    ),
  )(
    "is a failed read, never an empty list, and the rest are still read: %s, %s",
    async (kind, f) => {
      const path = {
        refunds: /refunds$/,
        tickets: /tickets\/\d+\.json$/,
        comments: /comments\.json$/,
      };
      fault = { path: path[kind], kind: f, times: 1 };
      const got = await reads();
      expect(fault.times).toBe(0);
      expect(new Set(limits)).toEqual(new Set([REQUEST_TIMEOUT_MS]));
      const [first, ...rest] = Object.values(got[kind]);
      expect(first).toMatchObject({ ok: false });
      expect(rest.length).toBeGreaterThan(0);
      for (const r of rest) expect(r).toMatchObject({ ok: true });
      if (f !== "dropped mid-body") {
        expect(first).toMatchObject({ detail: expect.stringMatching(/^GET .*within 10 s$/) });
      }
    },
  );
});
