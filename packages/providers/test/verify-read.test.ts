import type { PlanManifest } from "@rehearsal/contracts";
import { resolveScenario } from "@rehearsal/core";
import { happyPathBundle } from "@rehearsal/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readVerifierEffects } from "../src/verify-read";
import type { WorldConfig } from "../src/worlds";

const manifest = happyPathBundle().manifest;
const rehearsalId = "abcd1234";

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ERA_STRIPE_REHEARSAL_URL: "http://127.0.0.1:8103",
    ERA_STRIPE_PLANNING_URL: "http://127.0.0.1:8101",
    ERA_STRIPE_OPERATIONAL_URL: "http://127.0.0.1:8102",
    ERA_ZENDESK_REHEARSAL_URL: "http://127.0.0.1:8113",
    ERA_ZENDESK_PLANNING_URL: "http://127.0.0.1:8111",
    ERA_ZENDESK_OPERATIONAL_URL: "http://127.0.0.1:8112",
    ...overrides,
  };
}

function worlds(): { stripe: WorldConfig; zendesk: WorldConfig } {
  return {
    stripe: { baseUrl: "http://127.0.0.1:8103", tenant: "rh-abcd1234", tenantToken: "signed" },
    zendesk: { baseUrl: "http://127.0.0.1:8113", tenant: "rh-abcd1234", tenantToken: "signed" },
  };
}

describe("rehearsal verifier reads (T4.12)", () => {
  const calls: { url: string; init?: RequestInit }[] = [];

  afterEach(() => {
    calls.length = 0;
    vi.unstubAllGlobals();
  });

  function stub(handler: (url: string) => Response | Promise<Response>) {
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Promise.resolve(handler(String(url)));
    });
  }

  it("lists a finished refund page and does not call a shared world", async () => {
    stub((url) => {
      if (url.includes("/v1/refunds")) {
        return Response.json({
          data: [
            {
              id: "re_1",
              status: "succeeded",
              amount: 4210,
              currency: "cad",
              charge: "ch_fixture_001",
            },
          ],
          has_more: false,
        });
      }
      if (url.includes("/comments.json")) {
        return Response.json({ comments: [], next_page: null });
      }
      if (url.includes("/tickets/")) {
        return Response.json({ ticket: { priority: "high", status: "open" } });
      }
      return new Response("no", { status: 500 });
    });
    const reads = await readVerifierEffects({
      manifest,
      rehearsalId,
      scenario: { id: "clean", version: 1 },
      worlds: worlds(),
      env: env(),
    });
    const refund = reads.refunds.ch_fixture_001;
    expect(refund?.ok).toBe(true);
    if (!refund?.ok) return;
    expect(refund.value.complete).toBe(true);
    expect(refund.value.refunds).toEqual([
      {
        id: "re_1",
        status: "succeeded",
        amountMinor: 4210,
        currency: "cad",
        chargeId: "ch_fixture_001",
      },
    ]);
    expect(calls.some((call) => call.url.startsWith("http://127.0.0.1:8103/v1/refunds"))).toBe(
      true,
    );
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("x-sim-tenant")).toBe("signed");
  });

  it("reports a failed refund page instead of an empty list", async () => {
    stub((url) =>
      url.includes("/v1/refunds?charge=ch_fixture_001")
        ? new Response("down", { status: 500 })
        : Response.json(
            url.includes("/comments")
              ? { comments: [], next_page: null }
              : url.includes("/tickets/")
                ? { ticket: { priority: "high", status: "open" } }
                : { data: [], has_more: false },
          ),
    );
    const reads = await readVerifierEffects({
      manifest,
      rehearsalId,
      scenario: { id: "clean", version: 1 },
      worlds: worlds(),
      env: env(),
    });
    expect(reads.refunds.ch_fixture_001).toEqual({
      ok: false,
      detail: expect.stringContaining("500"),
    });
  });

  it("refuses a live-mode page and a page that claims more rows than it returned", async () => {
    stub((url) =>
      Response.json(
        url.includes("ch_fixture_001")
          ? { data: [], has_more: false, livemode: true }
          : { data: [], has_more: true },
      ),
    );
    const reads = await readVerifierEffects({
      manifest: refundsOnly(manifest),
      rehearsalId,
      scenario: { id: "clean", version: 1 },
      worlds: worlds(),
      env: env(),
    });
    expect(reads.refunds.ch_fixture_001?.ok).toBe(false);
    if (reads.refunds.ch_fixture_001?.ok === false) {
      expect(reads.refunds.ch_fixture_001.detail).toContain("live mode");
    }
    expect(reads.refunds.ch_fixture_002?.ok).toBe(false);
    if (reads.refunds.ch_fixture_002?.ok === false) {
      expect(reads.refunds.ch_fixture_002.detail).toContain("empty refund page");
    }
  });

  it("does not fetch when the bound URL is a shared world", async () => {
    stub(() => Response.json({ data: [], has_more: false }));
    const reads = await readVerifierEffects({
      manifest,
      rehearsalId,
      scenario: { id: "clean", version: 1 },
      worlds: {
        stripe: { baseUrl: "http://127.0.0.1:8102", tenant: "rh-abcd1234" },
        zendesk: { baseUrl: "http://127.0.0.1:8112", tenant: "rh-abcd1234" },
      },
      env: env(),
    });
    expect(calls).toEqual([]);
    expect(reads.refunds.ch_fixture_001?.ok).toBe(false);
    expect(reads.tickets["5531"]?.ok).toBe(false);
  });

  it("keeps a charge the server returned outside the window", async () => {
    const bound = resolveScenario(manifest, { id: "benign_nonmatching_change", version: 1 });
    if (!bound.ok) throw new Error(bound.reason);
    const control = bound.scenario.effects.find((effect) => effect.kind === "query_membership");
    if (control?.kind !== "query_membership") throw new Error("missing control");
    stub((url) => {
      if (url.includes("/v1/charges?")) {
        return Response.json({
          data: [{ id: control.chargeId, customer: "cus_fixture_001", created: 0 }],
          has_more: false,
        });
      }
      if (url.includes("/v1/refunds")) return Response.json({ data: [], has_more: false });
      if (url.includes("/comments.json")) return Response.json({ comments: [], next_page: null });
      return Response.json({ ticket: { priority: "high", status: "open" } });
    });
    const reads = await readVerifierEffects({
      manifest,
      rehearsalId,
      scenario: { id: "benign_nonmatching_change", version: 1 },
      worlds: worlds(),
      env: env(),
    });
    expect(reads.queries[control.queryId]).toEqual({
      ok: true,
      value: { complete: true, matchingIds: [control.chargeId] },
    });
  });

  it("reads each record once, a few at a time, and gives each its own answer in any order", async () => {
    let now = 0;
    let most = 0;
    // Twelve cases, each with a refund, a credit and a patch, a note and a reply on one ticket.
    const plan = everyKind(12);
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input);
      calls.push({ url });
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, Math.random() * 8));
      now--;
      const id = /(?:ch_|cus_|tickets\/70)0?(\w+)/.exec(url)?.[1] ?? "";
      if (/_3\b|\/7003/.test(url)) return new Response("down", { status: 503 });
      if (url.includes("/v1/refunds")) {
        const row = { id: `re_${id}`, status: "succeeded", amount: 1, currency: "cad" };
        return Response.json({ data: [{ ...row, charge: `ch_${id}` }], has_more: false });
      }
      if (url.includes("/balance_transactions")) {
        const row = { id: `cb_${id}`, amount: -1, currency: "cad", type: "adjustment" };
        return Response.json({ data: [row], has_more: false });
      }
      if (url.includes("/comments.json")) {
        return Response.json({
          comments: [{ body: `note ${id}`, public: false }],
          next_page: null,
        });
      }
      if (url.includes("conversations.history")) {
        return Response.json({ ok: true, messages: [{ text: "a &amp; b" }], has_more: false });
      }
      return Response.json({ ticket: { priority: id, status: "open" } });
    });
    const reads = await readVerifierEffects({
      manifest: plan,
      rehearsalId,
      scenario: { id: "clean", version: 1 },
      worlds: {
        ...worlds(),
        slack: { baseUrl: "http://127.0.0.1:8123", tenant: "rh-abcd1234", tenantToken: "signed" },
      },
      env: env({
        ERA_SLACK_REHEARSAL_URL: "http://127.0.0.1:8123",
        ERA_SLACK_PLANNING_URL: "http://127.0.0.1:8121",
        ERA_SLACK_OPERATIONAL_URL: "http://127.0.0.1:8122",
      }),
    });
    expect(calls).toHaveLength(12 * 4 + 1);
    expect(new Set(calls.map((call) => call.url)).size).toBe(calls.length);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
    for (let i = 1; i <= 12; i++) {
      const ticket = String(7000 + i);
      const four = [
        reads.refunds[`ch_${i}`],
        reads.credits[`cus_${i}`],
        reads.tickets[ticket],
        reads.comments[ticket],
      ];
      if (i === 3) {
        expect(four).toEqual([
          { ok: false, detail: "GET /v1/refunds?charge=ch_3&limit=100 → 503" },
          { ok: false, detail: "GET /v1/customers/cus_3/balance_transactions?limit=100 → 503" },
          { ok: false, detail: "GET /api/v2/tickets/7003.json → 503" },
          { ok: false, detail: "GET /api/v2/tickets/7003/comments.json → 503" },
        ]);
        continue;
      }
      expect(four).toMatchObject([
        { ok: true, value: { refunds: [{ id: `re_${i}`, chargeId: `ch_${i}` }] } },
        { ok: true, value: { credits: [{ id: `cb_${i}` }] } },
        { ok: true, value: { priority: String(i), status: "open" } },
        { ok: true, value: { complete: true, comments: [{ body: `note ${i}` }] } },
      ]);
    }
    expect(reads.slack.C_BILLING).toEqual({
      ok: true,
      value: { complete: true, texts: ["a & b"] },
    });
  });

  it("does not treat a Slack page that says there is more history as the whole channel", async () => {
    stub(() => Response.json({ ok: true, messages: [], has_more: true }));
    const reads = await readVerifierEffects({
      manifest: slackOnly(manifest),
      rehearsalId,
      scenario: { id: "clean", version: 1 },
      worlds: {
        ...worlds(),
        slack: { baseUrl: "http://127.0.0.1:8123", tenant: "rh-abcd1234", tenantToken: "signed" },
      },
      env: env({
        ERA_SLACK_REHEARSAL_URL: "http://127.0.0.1:8123",
        ERA_SLACK_PLANNING_URL: "http://127.0.0.1:8121",
        ERA_SLACK_OPERATIONAL_URL: "http://127.0.0.1:8122",
      }),
    });
    expect(reads.slack.C_BILLING).toEqual({
      ok: false,
      detail: "more Slack history but no cursor",
    });
  });
});

function refundsOnly(source: PlanManifest): PlanManifest {
  return {
    ...source,
    actions: source.actions.filter((action) => action.kind === "stripe.refund.create"),
  };
}

function slackOnly(source: PlanManifest): PlanManifest {
  const refund = source.actions.find((action) => action.kind === "stripe.refund.create");
  if (!refund) throw new Error("no refund");
  return {
    ...source,
    actions: [
      {
        id: "summary_001",
        caseId: refund.caseId,
        obligationId: refund.obligationId,
        dependsOn: [refund.id],
        requiredRole: "support_lead",
        evidence: [],
        queryEvidence: [],
        compensation: "irreversible",
        protection: "no_atomic_guard",
        rationale: "test",
        kind: "slack.message.postSummary",
        args: {
          channelId: "C_BILLING",
          template: { id: "run-summary", version: 1 },
          bindings: {
            incidentId: "INC-BILL-0927",
            refunded: { $count: "outcomes", stepIds: [refund.id], outcomes: ["confirmed"] },
            held: { $count: "outcomes", stepIds: [refund.id], outcomes: ["held"] },
          },
        },
      },
    ],
  };
}

/** `n` cases that write every kind of record; a case's note and reply share its patched ticket. */
function everyKind(n: number): PlanManifest {
  const [summary] = slackOnly(manifest).actions;
  const step = (kind: string, id: string, args: unknown) =>
    ({ ...summary, id, kind, args }) as unknown as PlanManifest["actions"][number];
  return {
    ...manifest,
    actions: [
      ...Array.from({ length: n }, (_, k) => k + 1).flatMap((i) => {
        const ticketId = String(7000 + i);
        return [
          step("stripe.refund.create", `refund_${i}`, { chargeId: `ch_${i}` }),
          step("stripe.customer.balanceCredit", `credit_${i}`, { customerId: `cus_${i}` }),
          step("zendesk.ticket.patchFields", `patch_${i}`, { ticketId }),
          step("zendesk.ticket.appendPrivateNote", `note_${i}`, { ticketId }),
          step("zendesk.ticket.appendPublicReply", `reply_${i}`, { ticketId }),
        ];
      }),
      summary as PlanManifest["actions"][number],
    ],
  };
}
