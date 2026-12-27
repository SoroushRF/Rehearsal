import { createHash, randomUUID } from "node:crypto";
import { type Action, PlanManifest, Receipt } from "@rehearsal/contracts";
import { createDb, type Db, migrateDb, schema } from "@rehearsal/db";
import { happyPathBundle } from "@rehearsal/testkit";
import { asc, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { changedBy } from "../src/company";

/**
 * `changedBy` as it was before it became one statement: every receipt and run in full, one query per
 * plan, all of it through the contracts. The only change is the receipt and run ID in each sort,
 * which the original left to chance when two rows had the same time.
 */
async function changedByPerPlan(db: Db, orgId: string): Promise<Record<string, string>> {
  const { runs, stepReceipts, planVersions } = schema;
  const rows = await db
    .select()
    .from(stepReceipts)
    .where(eq(stepReceipts.orgId, orgId))
    .orderBy(asc(stepReceipts.recordedAt), asc(stepReceipts.id));
  const runRows = await db
    .select()
    .from(runs)
    .where(eq(runs.orgId, orgId))
    .orderBy(asc(runs.createdAt), asc(runs.id));
  const runOf = new Map(runRows.map((r) => [`${r.planHash}|${r.approvalId}`, r.id]));
  const changed: Record<string, string> = {};
  for (const row of rows) {
    const receipt = Receipt.safeParse(row.receipt);
    if (!receipt.success || receipt.data.outcome !== "confirmed") continue;
    const runId = runOf.get(`${row.planHash}|${receipt.data.approvalId}`);
    if (!runId) continue;
    const [plan] = await db
      .select()
      .from(planVersions)
      .where(eq(planVersions.planHash, row.planHash));
    const manifest = plan && plan.orgId === orgId ? PlanManifest.safeParse(plan.manifest) : null;
    const byId = new Map(manifest?.success ? manifest.data.actions.map((a) => [a.id, a]) : []);
    const action = byId.get(row.actionId);
    if (!action) continue;
    if (action.kind === "stripe.refund.create") changed[action.args.chargeId] = runId;
    else if (action.kind === "stripe.customer.balanceCredit")
      changed[action.args.customerId] = runId;
    else if (action.kind !== "slack.message.postSummary") changed[action.args.ticketId] = runId;
    else if (receipt.data.providerRef?.vendor === "slack")
      changed[receipt.data.providerRef.id] = runId;
  }
  return changed;
}

// Needs a real Postgres: `pnpm infra:up` then `DB_TESTS=1 pnpm --filter @rehearsal/api test`.
describe.skipIf(!process.env.DB_TESTS)("changedBy (real Postgres)", () => {
  const url = process.env.DATABASE_URL ?? "postgres://rehearsal:rehearsal@localhost:5432/rehearsal";
  const db = createDb(url);
  beforeAll(() => migrateDb(db));

  const base = happyPathBundle().manifest;
  const refund = base.actions.find((a) => a.kind === "stripe.refund.create");
  if (refund?.kind !== "stripe.refund.create") throw new Error("fixture plan changed");

  /** One action of each kind that writes `target`. */
  const ACTIONS: ((id: string, target: string) => Action)[] = [
    (id, chargeId) => ({ ...refund, id, args: { ...refund.args, chargeId } }),
    (id, customerId) => ({
      ...refund,
      id,
      kind: "stripe.customer.balanceCredit",
      args: { customerId, chargeId: `ch_of_${customerId}`, amount: refund.args.amount },
    }),
    (id, ticketId) => ({
      ...refund,
      id,
      kind: "zendesk.ticket.patchFields",
      args: { ticketId, set: { priority: "high" }, before: { priority: "low" } },
    }),
    (id, ticketId) => ({
      ...refund,
      id,
      kind: "zendesk.ticket.appendPrivateNote",
      args: { ticketId, public: false, template: { id: "t", version: 1 }, bindings: {} },
    }),
    (id, ticketId) => ({
      ...refund,
      id,
      kind: "zendesk.ticket.appendPublicReply",
      compensation: "irreversible",
      protection: "no_atomic_guard",
      args: {
        ticketId,
        public: true,
        template: { id: "t", version: 1 },
        values: {},
        body: "Sorry.",
      },
    }),
    (id) => ({
      ...refund,
      id,
      kind: "slack.message.postSummary",
      compensation: "irreversible",
      protection: "no_atomic_guard",
      args: { channelId: "C1", template: { id: "t", version: 1 }, bindings: {} },
    }),
  ];

  /** Stored as given, valid or not. `changedBy` only looks the hash up, so any unique one does. */
  async function storeManifest(orgId: string, manifest: unknown, planId = `plan_${randomUUID()}`) {
    const hash = createHash("sha256").update(randomUUID()).digest("hex");
    await db
      .insert(schema.planVersions)
      .values({ orgId, planId, revision: 1, planHash: hash, manifest });
    return hash;
  }

  const storePlan = (orgId: string, actions: unknown, planId?: string) =>
    storeManifest(orgId, { ...base, orgId, planId: planId ?? "plan", actions }, planId);

  async function storeRun(orgId: string, hash: string, approvalId: string, createdAt: Date) {
    const id = `run_${randomUUID()}`;
    await db.insert(schema.runs).values({
      id,
      orgId,
      planId: "plan",
      revision: 1,
      planHash: hash,
      approvalId,
      requestedBy: "user_1",
      state: "completed",
      createdAt,
    });
    return id;
  }

  const at = (second: number) => new Date(Date.UTC(2026, 9, 25, 12, 0, second));

  const receiptOf = (planHash: string, actionId: string, more: Partial<Receipt> = {}): Receipt => ({
    id: `rc_${randomUUID()}`,
    actionId,
    planHash,
    approvalId: "grant_1",
    outcome: "confirmed",
    providerRef: null,
    observedEffect: {},
    protection: "best_effort_reread",
    holdReason: null,
    limitations: [],
    recordedAt: at(0).toISOString(),
    ...more,
  });

  const storeReceipts = (
    orgId: string,
    rows: { planHash: string; actionId: string; receipt: unknown; second?: number }[],
  ) =>
    db.insert(schema.stepReceipts).values(
      rows.map(({ second = 0, ...r }) => ({
        ...r,
        id: `rc_${randomUUID()}`,
        orgId,
        recordedAt: at(second),
      })),
    );

  it("finds the same records as one query per plan, on random history", async () => {
    // A small fixed-seed generator (mulberry32), so a failure repeats.
    let seed = 20261025;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const int = (n: number) => Math.floor(random() * n);
    const pick = <T>(from: readonly T[]): T => from[int(from.length)] as T;
    let marked = 0;
    for (let round = 0; round < 12; round++) {
      // Two orgs that share plan, action, approval and record IDs; few of each, so they collide.
      const orgs = [`org_${randomUUID()}`, `org_${randomUUID()}`];
      const plans: { orgId: string; hash: string }[] = [];
      for (const orgId of orgs) {
        for (let p = 0; p < 1 + int(4); p++) {
          const actions = Array.from({ length: 1 + int(9) }, (_, i) =>
            // Now and then a repeated action ID: the last one counts.
            pick(ACTIONS)(`step_${random() < 0.1 ? 0 : i}`, `rec_${int(6)}`),
          );
          const hash = await storePlan(orgId, actions, `plan_${p}`);
          plans.push({ orgId, hash });
          // None, one or several runs of a plan, some admitted at the same instant.
          for (let r = 0; r < int(5); r++)
            await storeRun(orgId, hash, `grant_${int(2)}`, at(int(3)));
        }
      }
      for (const orgId of orgs) {
        const rows = Array.from({ length: int(300) }, () => {
          // Any plan, the other org's too.
          const { hash } = pick(plans);
          const actionId = `step_${int(9)}`;
          const receipt = receiptOf(hash, actionId, {
            approvalId: `grant_${int(4) % 3}`,
            outcome: random() < 0.7 ? "confirmed" : pick(["held", "rejected", "compensated"]),
            providerRef: pick([
              null,
              { vendor: "slack", kind: "message", id: `ts_${int(4)}` },
              { vendor: "stripe", kind: "refund", id: "re_1" },
            ]),
          });
          return { planHash: hash, actionId, receipt, second: int(5) };
        });
        if (rows.length) await storeReceipts(orgId, rows);
      }
      for (const orgId of orgs) {
        const changed = await changedBy(db, orgId);
        expect(changed).toEqual(await changedByPerPlan(db, orgId));
        marked += Object.keys(changed).length;
      }
    }
    expect(marked).toBeGreaterThan(50); // the rounds did not all come out empty
  }, 60_000);

  it("reads receipts, runs and plans of this org only", async () => {
    const [mine, other] = [`org_${randomUUID()}`, `org_${randomUUID()}`];
    // Another org's plan, with a run and a receipt that wrongly name this org.
    const theirs = await storePlan(other, [ACTIONS[0]?.("step", "ch_theirs")]);
    await storeRun(mine, theirs, "grant_1", at(0));
    // This org's plan, run only by the other org.
    const notRun = await storePlan(mine, [ACTIONS[0]?.("step", "ch_not_run")]);
    await storeRun(other, notRun, "grant_1", at(0));
    // This org's plan and run, with the only receipt in the other org.
    const noReceipt = await storePlan(mine, [ACTIONS[0]?.("step", "ch_no_receipt")]);
    await storeRun(mine, noReceipt, "grant_1", at(0));
    const row = (hash: string) => ({
      planHash: hash,
      actionId: "step",
      receipt: receiptOf(hash, "step"),
    });
    await storeReceipts(mine, [row(theirs), row(notRun)]);
    await storeReceipts(other, [row(noReceipt)]);
    expect(await changedBy(db, mine)).toEqual({});
    expect(await changedBy(db, other)).toEqual({});
  });

  it("the last of several receipts wins, and the higher ID on a tie", async () => {
    const orgId = `org_${randomUUID()}`;
    const written = [];
    for (const [id, second] of [
      ["b", 5],
      ["c", 5],
      ["a", 5],
      ["z", 1],
    ] as const) {
      const hash = await storePlan(orgId, [ACTIONS[0]?.("step", "ch_1")]);
      const runId = await storeRun(orgId, hash, "grant_1", at(0));
      written.push({ id: `rc_${id}_${orgId}`, hash, second, runId });
    }
    await db.insert(schema.stepReceipts).values(
      written.map((w) => ({
        id: w.id,
        orgId,
        planHash: w.hash,
        actionId: "step",
        receipt: receiptOf(w.hash, "step"),
        recordedAt: at(w.second),
      })),
    );
    expect(await changedBy(db, orgId)).toEqual({ ch_1: written[1]?.runId });
  });

  it("skips malformed stored rows without failing or marking a wrong record", async () => {
    const orgId = `org_${randomUUID()}`;
    const good = await storePlan(orgId, [
      ACTIONS[0]?.("step", "ch_good"),
      ACTIONS[5]?.("post", ""),
    ]);
    const runId = await storeRun(orgId, good, "grant_1", at(0));
    const bad = (args: unknown, more: object = {}) => ({ ...refund, id: "step", args, ...more });
    const brokenActions: unknown[] = [
      null,
      5,
      "actions",
      {},
      { 0: bad({ chargeId: "ch_bad" }) },
      [],
      [null, 5, "step", [], {}, [["step"]]],
      [bad(null), bad("chargeId"), bad([]), bad({})],
      [bad({ chargeId: 5 })],
      [bad({ chargeId: "" })],
      [bad({ chargeId: null })],
      [bad({ chargeId: { id: "ch_bad" } })],
      [bad({ ticketId: 7 }, { kind: "zendesk.ticket.patchFields" })],
      [bad({ chargeId: "ch_bad" }, { kind: "stripe.charge.delete" })],
      [bad({ chargeId: "ch_bad" }, { kind: null })],
      [bad({ chargeId: "ch_bad" }, { id: null })],
    ];
    for (const actions of brokenActions) {
      const hash = await storePlan(orgId, actions);
      await storeRun(orgId, hash, "grant_1", at(0));
      await storeReceipts(orgId, [
        { planHash: hash, actionId: "step", receipt: receiptOf(hash, "step"), second: 9 },
      ]);
    }
    // Manifests that are not objects at all.
    for (const manifest of [5, "plan", [], [{ actions: [bad({ chargeId: "ch_bad" })] }]]) {
      const hash = await storeManifest(orgId, manifest);
      await storeRun(orgId, hash, "grant_1", at(0));
      await storeReceipts(orgId, [
        { planHash: hash, actionId: "step", receipt: receiptOf(hash, "step"), second: 9 },
      ]);
    }
    const ok = receiptOf(good, "step");
    const post = (providerRef: unknown) => ({ ...receiptOf(good, "post"), providerRef });
    await storeReceipts(orgId, [
      { planHash: good, actionId: "step", receipt: ok },
      ...[
        5,
        "confirmed",
        [],
        [ok],
        {},
        { ...ok, outcome: ["confirmed"] },
        { ...ok, approvalId: null },
        { ...ok, approvalId: { id: "grant_1" } },
      ].map((receipt) => ({ planHash: good, actionId: "step", receipt, second: 9 })),
      ...[
        "slack",
        ["slack"],
        { vendor: "slack" },
        { vendor: "slack", kind: "message", id: "" },
        { vendor: "slack", kind: "message", id: 171.5 },
        { vendor: "slack", kind: "message", id: { ts: "1" } },
      ].map((ref) => ({ planHash: good, actionId: "post", receipt: post(ref), second: 9 })),
    ]);
    expect(await changedBy(db, orgId)).toEqual({ ch_good: runId });
    expect(await changedByPerPlan(db, orgId)).toEqual({ ch_good: runId });
  }, 30_000);

  it("does not read the plan of a run that confirmed nothing", async () => {
    const orgId = `org_${randomUUID()}`;
    const applied = await storePlan(orgId, [ACTIONS[0]?.("step", "ch_applied")]);
    const runId = await storeRun(orgId, applied, "grant_1", at(0));
    // Refused at admission, so no receipts; and held at its only step.
    const refused = await storePlan(orgId, [ACTIONS[0]?.("step", "ch_refused")]);
    await storeRun(orgId, refused, "grant_1", at(0));
    const held = await storePlan(orgId, [ACTIONS[0]?.("step", "ch_held")]);
    await storeRun(orgId, held, "grant_1", at(0));
    await storeReceipts(orgId, [
      { planHash: applied, actionId: "step", receipt: receiptOf(applied, "step") },
      { planHash: held, actionId: "step", receipt: receiptOf(held, "step", { outcome: "held" }) },
    ]);
    // What Postgres sent back: a record ID is there only if its plan was read.
    const query = vi.spyOn(db.$client, "query");
    const changed = await changedBy(db, orgId);
    const sent = JSON.stringify(await Promise.all(query.mock.results.map((r) => r.value)));
    query.mockRestore();
    expect(changed).toEqual({ ch_applied: runId });
    expect(sent).toContain("ch_applied");
    expect(sent).not.toContain("ch_refused");
    expect(sent).not.toContain("ch_held");
  });

  it("runs the same number of queries however many plans were applied", async () => {
    const orgId = `org_${randomUUID()}`;
    const query = vi.spyOn(db.$client, "query");
    const counts: number[] = [];
    for (const total of [0, 1, 12]) {
      for (let p = Object.keys(await changedBy(db, orgId)).length; p < total; p++) {
        const hash = await storePlan(orgId, [ACTIONS[0]?.("step", `ch_${p}`)]);
        await storeRun(orgId, hash, "grant_1", at(0));
        await storeReceipts(orgId, [
          { planHash: hash, actionId: "step", receipt: receiptOf(hash, "step") },
        ]);
      }
      query.mockClear();
      expect(Object.keys(await changedBy(db, orgId))).toHaveLength(total);
      counts.push(query.mock.calls.length);
    }
    query.mockRestore();
    expect(counts).toEqual([1, 1, 1]);
  });
});
