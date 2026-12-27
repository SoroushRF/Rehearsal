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
  mintTenantToken,
  type ProviderReader,
  REQUEST_TIMEOUT_MS,
  readText,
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
/** Broken answers whose connection is still open. */
const open = new Set<ServerResponse>();

function broken(res: ServerResponse, kind: Fault, text: string) {
  open.add(res);
  res.on("close", () => open.delete(res));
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

/** Every limit asked for, in ms. Each one really fires after `fires` ms, so tests don't wait 10 s. */
let fires = 300;
let limits: number[] = [];
beforeEach(() => {
  fault = null;
  delayMs = () => 0;
  answer = era;
  seen = [];
  fires = 300;
  open.clear();
  limits = [];
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    limits.push(ms);
    return real(fires);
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
  if (path === "/token") return { access_token: "jwt", expires_in: 3600 };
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

  it("limits each page, not the whole list: a long account on a slow network is read whole", async () => {
    const pages = 8;
    fires = 1000;
    delayMs = () => 200;
    answer = (_path, params) => {
      const n = Number(params.get("starting_after")?.slice(3) ?? 0) + 1;
      return { data: [{ ...CHARGE, id: `ch_${n}` }], has_more: n < pages };
    };
    const started = performance.now();
    const read = await readers().stripe.query(charges, "2026-10-01T00:00:00Z", WORLD);
    expect(performance.now() - started).toBeGreaterThan(fires);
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

  it.each(FAULTS)("fails the operator's own mint too: %s", async (kind) => {
    const world = { baseUrl: base, tenant: "t" };
    fault = { path: /^\/token$/, kind, times: 1 };
    await expect(mintTenantToken(world, "admin")).rejects.toThrow(
      kind === "dropped mid-body" ? /./ : "POST /token: no complete answer within 10 s",
    );
    expect(limits).toEqual([REQUEST_TIMEOUT_MS]);
    expect(await mintTenantToken(world, "admin")).toMatchObject({ token: "jwt" });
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
    fires = 2000;
    delayMs = () => 1200; // each fits its own limit; together they wouldn't fit one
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
      // Any one of them may meet the fault: the order of these reads is not promised.
      const all = Object.values<{ ok: boolean }>(got[kind]);
      const failed = all.filter((r) => !r.ok);
      expect(failed).toHaveLength(1);
      expect(all.length).toBeGreaterThan(1);
      if (f !== "dropped mid-body") {
        expect(failed[0]).toMatchObject({ detail: expect.stringMatching(/^GET .*within 10 s$/) });
      }
    },
  );
});

describe("a body that never finishes, after its headers arrived and garbage was collected", () => {
  // Node drops fetch's link to its signal here: `res.json()` alone then waits out the 300 s default.
  // The signals fire by hand, so a slow machine can't reach the limit before the headers.
  const target = () => ({
    world: "operational" as const,
    config: { baseUrl: base, tenant: "t", tenantToken: "jwt" },
    authorization: "Bearer x",
  });
  const [refund, patch] = happyPathBundle().manifest.actions as [Action, Action];
  const requests: Record<string, () => Promise<unknown> | undefined> = {
    "a guard read": () => readers().zendesk.observe(ticket, WORLD),
    "a native guard read": () =>
      stripeReader({ ...target(), transport: "native", timeoutMs: REQUEST_TIMEOUT_MS }).observe(
        charge,
        WORLD,
      ),
    "a patch's precondition read": () => zendeskWriter(target()).preconditions?.(patch, WORLD),
    "a reconcile read": () => stripeWriter(target()).reconcile({} as Attempt, refund, WORLD),
    "a worker's mint": () => token(workerWorlds("executor", workerEnv()).stripe),
    "the operator's mint": () => mintTenantToken(target().config, "admin"),
  };

  afterEach(() => vi.unstubAllGlobals());

  it.each(Object.keys(requests))(
    "fails and closes its connection: %s",
    async (what) => {
      const count = 20;
      const controllers: AbortController[] = [];
      vi.mocked(AbortSignal.timeout).mockImplementation(() => {
        const controller = new AbortController();
        controllers.push(controller);
        return controller.signal;
      });
      let headers = 0;
      const real = fetch;
      vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
        const res = await real(...args);
        headers++;
        return res;
      });
      fault = { path: /./, kind: "half a body", times: count };
      const settled = Promise.allSettled(Array.from({ length: count }, () => requests[what]?.()));

      await vi.waitFor(() => expect(headers).toBe(count), 10_000);
      expect(open.size).toBe(count);
      setFlagsFromString("--expose_gc");
      const gc = runInNewContext("gc") as () => void;
      for (let i = 0; i < 10; i++) {
        gc();
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(open.size).toBe(count);

      for (const c of controllers) c.abort(new DOMException("too slow", "TimeoutError"));
      for (const r of await settled) {
        expect(r).toMatchObject({
          status: "rejected",
          reason: { message: expect.stringMatching(/no complete answer within 10 s$/) },
        });
      }
      await vi.waitFor(() => expect(open.size).toBe(0), 10_000);
    },
    30_000,
  );

  it("never returns the part that had arrived", async () => {
    const controller = new AbortController();
    const body = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("12")) });
    const read = readText(new Response(body), controller.signal);
    controller.abort(new Error("too slow"));
    await expect(read).rejects.toThrow("too slow");
  });

  it("still reads a character that arrives in two chunks", async () => {
    const bytes = new TextEncoder().encode("é");
    const body = new ReadableStream({
      start(c) {
        for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    });
    expect(await readText(new Response(body), new AbortController().signal)).toBe("é");
  });
});
