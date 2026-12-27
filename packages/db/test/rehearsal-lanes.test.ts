import { randomBytes, randomUUID } from "node:crypto";
import type { Attempt, PlanManifest, RehearsalScenarioId } from "@rehearsal/contracts";
import {
  type BillingPolicy,
  createReadGuard,
  DispatchRefused,
  fingerprint,
  type PreparedRequest,
  type ProviderPort,
  planHash,
  rehearsalTenant,
} from "@rehearsal/core";
import {
  FakeClock,
  type FakeWorld,
  FIXTURE_REHEARSAL_VERSIONS,
  worldFromManifest,
} from "@rehearsal/testkit";
import { and, eq, sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import policy from "../../../scenarios/billing/policy.v1.json" with { type: "json" };
import {
  cancelRehearsal,
  createDb,
  loadRehearsal,
  migrateDb,
  type RehearsalRunContext,
  RehearsalRunJournal,
  rehearsalInFlight,
  rehearsalReportsFor,
  requestRehearsal,
  runRehearsalJob,
  SETTLE_MS,
  schema,
  startQueue,
  sweepRehearsals,
  transitionRehearsal,
} from "../src";
import * as rehearsals from "../src/rehearsals";
import { isolatedTestDatabase } from "./isolated-db";
import { manyCases } from "./many-cases";

const POLICIES = [policy] as unknown as BillingPolicy[];
const START = "2026-10-01T12:00:00.000Z";
const LEASE = 10 * 60_000;
const at = (ms: number) => new Date(Date.parse(START) + ms);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
/** Runs ended at a random moment. Raise it to look for flakiness: `REHEARSAL_RACE_RUNS=300`. */
const RACES = Number(process.env.REHEARSAL_RACE_RUNS ?? 12);

// Needs a real Postgres, as rehearsal-lifecycle.test.ts. The worlds are in-memory fakes.
describe.skipIf(!process.env.DB_TESTS)("a rehearsal's concurrent lanes", () => {
  const database = isolatedTestDatabase();
  const { db, url } = database;
  const other = createDb(url);
  let boss: PgBoss;
  beforeAll(async () => {
    await database.create();
    await migrateDb(db);
    boss = await startQueue(url);
  });
  afterAll(async () => {
    await boss?.stop({ graceful: false });
    await other.$client.end();
    await database.drop();
  });

  async function requested(plan: PlanManifest, scenario: RehearsalScenarioId = "clean") {
    const orgId = `org_${randomUUID()}`;
    const planId = `plan_${randomUUID()}`;
    const manifest: PlanManifest = { ...plan, orgId, planId };
    const hash = planHash(manifest);
    await db
      .insert(schema.planVersions)
      .values({ orgId, planId, revision: 1, planHash: hash, manifest });
    const again = async () => {
      const res = await requestRehearsal(db, boss, {
        orgId,
        userId: "user_support",
        idempotencyKey: randomUUID(),
        request: { planId, revision: 1, planHash: hash, scenario: { id: scenario, version: 1 } },
        now: at(0),
        newId: () => randomBytes(8).toString("hex"),
      });
      if (res.kind !== "accepted") throw new Error(`not accepted: ${res.kind}`);
      const [job] = (
        await db.execute<{ data: unknown }>(
          sql`select data from pgboss.job where name = 'rehearsal' and data->>'rehearsalId' = ${res.rehearsalId}`,
        )
      ).rows;
      return { orgId, planId, manifest, id: res.rehearsalId, data: job?.data, again };
    };
    return again();
  }
  type Requested = Awaited<ReturnType<typeof requested>>;

  /** A worker over one fake world. `around` stands between the executor and the provider. */
  function worker(
    r: Requested,
    world: FakeWorld,
    around: (
      request: PreparedRequest,
      send: () => ReturnType<ProviderPort["dispatch"]>,
    ) => ReturnType<ProviderPort["dispatch"]> = (_, send) => send(),
    extra: Partial<RehearsalRunContext> = {},
  ) {
    const wrap = (vendor: "stripe" | "zendesk"): ProviderPort => {
      const inner = world.provider(vendor);
      return {
        ...inner,
        dispatch: (request, ctx) => around(request, () => inner.dispatch(request, ctx)),
      };
    };
    const tenant = rehearsalTenant(r.id);
    const providers = { stripe: wrap("stripe"), zendesk: wrap("zendesk") };
    const worlds = {
      stripe: { world: "rehearsal" as const, tenant },
      zendesk: { world: "rehearsal" as const, tenant },
    };
    const clock = new FakeClock(START);
    const ctx: RehearsalRunContext = {
      db: other,
      containerSet: `set_${randomUUID()}`,
      providers,
      worlds,
      clock,
      guard: createReadGuard({ providers, worlds, clock }),
      policies: POLICIES,
      newId: (p) => `${p}_${randomUUID()}`,
      versions: FIXTURE_REHEARSAL_VERSIONS,
      evidence: "fixture",
      provision: async () => ({ ok: true, notFromEvidence: [] }),
      teardown: async () => {},
      sleep: async () => {},
      ...extra,
    };
    return ctx;
  }

  /** One pass of the sweeper over this rehearsal, reading its tenant through the worker's world. */
  const sweep = (
    r: Requested,
    ctx: RehearsalRunContext,
    now: Date,
    teardown: () => Promise<void>,
    leaseMs = LEASE,
    handOffAfterMs = 60 * LEASE,
  ) =>
    sweepRehearsals({
      db,
      now,
      leaseMs,
      handOffAfterMs,
      orgIds: [r.orgId],
      readers: async () => ({ providers: ctx.providers, worlds: ctx.worlds }),
      teardown,
      clock: ctx.clock,
      policies: POLICIES,
      newId: ctx.newId,
      versions: FIXTURE_REHEARSAL_VERSIONS,
      evidence: "fixture",
    });

  const attempts = (r: Requested) =>
    db
      .select()
      .from(schema.rehearsalAttempts)
      .where(
        and(
          eq(schema.rehearsalAttempts.orgId, r.orgId),
          eq(schema.rehearsalAttempts.rehearsalId, r.id),
        ),
      );
  /** Every attempt that was ever marked dispatched: the sends the journal vouches for. */
  const sent = async (r: Requested) =>
    (await attempts(r)).filter((a) => a.state !== "prepared").map((a) => a.id);

  async function running(r: Requested) {
    for (const [from, to] of [
      ["queued", "provisioning"],
      ["provisioning", "running"],
    ] as const) {
      expect(await transitionRehearsal(db, r.orgId, r.id, [from], to, { now: at(0) })).toBe(true);
    }
  }

  /** One prepared attempt in the rehearsal's journal, written through its own connections. */
  async function prepared(r: Requested, attemptNo = 1, through = other) {
    const journal = new RehearsalRunJournal(through, r.orgId, r.id);
    const id = `att_${randomUUID()}`;
    const attempt: Attempt = {
      id,
      actionId: "refund_101",
      planHash: "h",
      operationKey: `rh_${r.id}_op_x`,
      attemptNo,
      state: "prepared",
      request: { method: "POST", path: "/x", encoding: "form", body: "", bodySha256: "" },
      providerStatus: null,
      error: null,
      preparedAt: START,
      dispatchedAt: null,
      settledAt: null,
    };
    await journal.prepareAttempt(attempt);
    return {
      id,
      journal,
      dispatch: () => journal.transition(id, "prepared", "dispatched", { dispatchedAt: START }),
    };
  }

  /** Wait until a statement in this database is waiting on another transaction's lock. */
  async function untilBlocked() {
    for (let i = 0; i < 400; i++) {
      const { rows } = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if ((rows[0]?.n ?? 0) > 0) return;
      await pause(5);
    }
    throw new Error("nothing waited on a lock");
  }

  it("a dispatch that races the end waits for it, then is refused and stays prepared", async () => {
    const r = await requested(manyCases(1));
    await running(r);
    const a = await prepared(r);
    const ender = await db.$client.connect();
    let result: Promise<unknown>;
    try {
      // The end, as `transitionRehearsal` does it, stopped just before its commit.
      await ender.query("begin");
      await ender.query("select id from rehearsals where id = $1 for update", [r.id]);
      await ender.query(
        "insert into rehearsal_events (org_id, rehearsal_id, state, at) values ($1, $2, 'cancelled', now())",
        [r.orgId, r.id],
      );
      result = a.dispatch().then(
        () => "dispatched",
        (err) => err,
      );
      await untilBlocked();
      await ender.query("commit");
    } finally {
      ender.release();
    }
    expect(await result).toBeInstanceOf(DispatchRefused);
    expect((await attempts(r)).map((x) => [x.state, x.dispatchedAt])).toEqual([["prepared", null]]);
    // In memory too: the executor's own view never says it was sent.
    expect(a.journal.attempts.get(a.id)?.state).toBe("prepared");
  }, 30_000);

  it("an end that races a dispatch waits for it, then finds it in flight", async () => {
    const r = await requested(manyCases(1));
    await running(r);
    const a = await prepared(r);
    const blocker = await db.$client.connect();
    let dispatched: Promise<Attempt>;
    let ended: Promise<{ how: string; inFlight: string[] }>;
    try {
      // Stop the dispatch after it has seen `running` and before it has written.
      await blocker.query("begin");
      await blocker.query("select id from rehearsal_attempts where id = $1 for update", [a.id]);
      dispatched = a.dispatch();
      await untilBlocked();
      let done = false;
      ended = cancelRehearsal(db, r.orgId, r.id, { now: at(1) }).then(async (how) => {
        done = true;
        return { how, inFlight: (await rehearsalInFlight(db, r.orgId, r.id)).map((x) => x.id) };
      });
      await pause(150);
      expect(done).toBe(false);
      await blocker.query("commit");
    } finally {
      blocker.release();
    }
    expect((await dispatched).state).toBe("dispatched");
    expect(await ended).toEqual({ how: "cancelled", inFlight: [a.id] });
  }, 30_000);

  it.each(["cancelled", "failed", "verifying"] as const)(
    "once the rehearsal is %s nothing becomes dispatched, and a settled send still settles",
    async (state) => {
      const r = await requested(manyCases(1));
      await running(r);
      const a = await prepared(r);
      await a.dispatch();
      const b = await prepared(r, 2);
      await transitionRehearsal(db, r.orgId, r.id, ["running"], state, { now: at(1) });
      await expect(b.dispatch()).rejects.toBeInstanceOf(DispatchRefused);
      await a.journal.transition(a.id, "dispatched", "confirmed", { settledAt: START });
      expect(new Map((await attempts(r)).map((x) => [x.id, x.state]))).toEqual(
        new Map([
          [a.id, "confirmed"],
          [b.id, "prepared"],
        ]),
      );
    },
    30_000,
  );

  it("two orgs' rehearsals don't answer for each other", async () => {
    const r = await requested(manyCases(1));
    await running(r);
    const a = await prepared({ ...r, orgId: "org_other" });
    await expect(a.dispatch()).rejects.toBeInstanceOf(DispatchRefused);
  }, 30_000);

  it.each(["begin", "for share", "rehearsal_events", "update", "commit"])(
    "a backend that dies at the gate's `%s` leaves the attempt prepared and no connection behind",
    async (statement) => {
      const r = await requested(manyCases(1));
      await running(r);
      const pool = createDb(url);
      pool.$client.on("error", () => {});
      const a = await prepared(r, 1, pool);
      let armed = true;
      pool.$client.on("acquire", (client) => {
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        const { processID } = client as unknown as { processID: number };
        Object.assign(client, {
          query: async (...args: unknown[]) => {
            const [q] = args as [string | { text: string }];
            if (armed && (typeof q === "string" ? q : q.text).includes(statement)) {
              armed = false;
              await db.execute(sql`select pg_terminate_backend(${processID}::int, 5000)`);
            }
            return query(...args);
          },
        });
      });
      const err = await a.dispatch().catch((e) => e);
      expect(armed).toBe(false);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(DispatchRefused);
      expect((await attempts(r)).map((x) => x.state)).toEqual(["prepared"]);
      expect(a.journal.attempts.get(a.id)?.state).toBe("prepared");
      // The pool still works, and holds nothing back: `end` waits for every client checked out.
      expect((await a.dispatch()).state).toBe("dispatched");
      expect(pool.$client.totalCount).toBe(pool.$client.idleCount);
      await pool.$client.end();
    },
    30_000,
  );

  it("a refused dispatch gives its connection back", async () => {
    const r = await requested(manyCases(1));
    await running(r);
    const pool = createDb(url);
    const a = await prepared(r, 1, pool);
    await cancelRehearsal(db, r.orgId, r.id, { now: at(1) });
    await expect(a.dispatch()).rejects.toBeInstanceOf(DispatchRefused);
    expect([pool.$client.totalCount, pool.$client.idleCount]).toEqual([1, 1]);
    await pool.$client.end();
  }, 30_000);

  // The reads find the first copy's effect and close its replay with it, while the replay is still
  // on the wire. The tenant must not be reset before the replay lands.
  it.each([
    ["an expired lease", 1],
    ["an expired lease", 4],
    ["a cancel", 1],
    ["a cancel", 4],
  ])(
    "after %s, %i paused replays land before the tenant is reset",
    async (how, lanes) => {
      const r = await requested(manyCases(lanes));
      const world = worldFromManifest(r.manifest.observations);
      const clock = new FakeClock(START);
      const lost = new Set<string>();
      const paused = signal();
      const land = signal();
      const landed = signal();
      const thaw = signal();
      let onTheWire = 0;
      const resets: number[] = [];
      const teardown = async () => void resets.push(onTheWire);
      const ctx = worker(
        r,
        world,
        async (request, send) => {
          if (!request.path.includes("refunds")) return send();
          if (!lost.has(request.body)) {
            lost.add(request.body);
            await send();
            // The replays go out just before the lease expires.
            if (lost.size === 1) clock.advance(LEASE);
            return { kind: "unknown", error: "response lost" };
          }
          if (++onTheWire === lanes) paused.resolve();
          await land.promise;
          const result = await send();
          if (--onTheWire === 0) landed.resolve();
          await thaw.promise; // the worker hears nothing until the sweeper is done
          return result;
        },
        { lanes, clock, teardown },
      );
      const run = runRehearsalJob(r.data, ctx);
      await Promise.race([
        paused.promise,
        run.then(() => {
          throw new Error("nothing was replayed");
        }),
      ]);

      const cancel = how === "a cancel";
      if (cancel) await cancelRehearsal(db, r.orgId, r.id, { now: at(LEASE + 1) });
      // A cancelled run is its worker's for a lease; a short one brings the sweeper in this early.
      const pass = (now: number) => sweep(r, ctx, at(now), teardown, cancel ? 0 : LEASE, 0);
      expect(await pass(LEASE + 1)).toEqual({
        expired: cancel ? [] : [r.id],
        tornDown: [],
        retained: [r.id],
        handedOff: [],
      });
      // The journal alone would have let it go, and the report doesn't wait for the reset.
      expect(await rehearsalInFlight(db, r.orgId, r.id)).toEqual([]);
      expect(await rehearsalReportsFor(db, r.orgId, r.planId)).toHaveLength(1);
      expect((await pass(LEASE + SETTLE_MS - 1)).retained).toEqual([r.id]);
      expect(resets).toEqual([]);

      land.resolve();
      await landed.promise;
      expect(await pass(LEASE + SETTLE_MS)).toMatchObject({ tornDown: [r.id], retained: [] });
      expect(resets).toEqual([0]);
      expect(world.refunds).toHaveLength(lanes);
      thaw.resolve();
      await run;
    },
    30_000,
  );

  it.each(["an expired lease", "a cancel", "a cancel just as the worker ends the run"])(
    "after %s, a worker whose replay lost its connection leaves the reset to the sweeper",
    async (how) => {
      const r = await requested(manyCases(1));
      const world = worldFromManifest(r.manifest.observations);
      const clock = new FakeClock(START);
      const replayed = signal();
      const drop = signal();
      let refunds = 0;
      let resets = 0;
      const teardown = async () => void resets++;
      const ctx = worker(
        r,
        world,
        async (request, send) => {
          if (!request.path.includes("refunds")) return send();
          if (++refunds === 1) {
            await send();
            clock.advance(LEASE);
            return { kind: "unknown", error: "response lost" };
          }
          replayed.resolve();
          await drop.promise;
          return { kind: "unknown", error: "socket closed" }; // it may still reach the tenant
        },
        { clock, teardown, retry: { maxAttempts: 2 } },
      );
      const run = runRehearsalJob(r.data, ctx);
      await Promise.race([
        replayed.promise,
        run.then(() => {
          throw new Error("nothing was replayed");
        }),
      ]);
      const cancel = how !== "an expired lease";
      const pass = (now: number) => sweep(r, ctx, at(now), teardown, cancel ? 0 : LEASE);
      const end = async () => {
        if (cancel) await cancelRehearsal(db, r.orgId, r.id, { now: at(LEASE + 1) });
        expect((await pass(LEASE + 1)).retained).toEqual([r.id]);
        expect(await rehearsalInFlight(db, r.orgId, r.id)).toEqual([]);
      };
      if (how.includes("just as")) {
        const transition = rehearsals.transitionRehearsal;
        const spy = vi.spyOn(rehearsals, "transitionRehearsal");
        onTestFinished(() => spy.mockRestore());
        spy.mockImplementation(async (...args) => {
          if (args[4] === "completed") await end(); // the worker has just read "verifying"
          return transition(...args);
        });
      } else await end();

      drop.resolve();
      await run;
      expect((await loadRehearsal(db, r.orgId, r.id))?.state).toBe(cancel ? "cancelled" : "failed");
      expect(resets).toBe(0);
      expect((await pass(LEASE + SETTLE_MS)).tornDown).toEqual([r.id]);
      expect(resets).toBe(1);
    },
    30_000,
  );

  /** A report without what a second run of the same plan may differ in: its own generated ids. */
  function comparable(report: unknown, r: Requested, world: FakeWorld) {
    let text = JSON.stringify(report).replaceAll(r.id, "<rehearsal>");
    for (const refund of world.refunds) {
      text = text.replaceAll(refund.id, `<refund of ${refund.charge}>`);
    }
    return JSON.parse(text.replaceAll(/att_[0-9a-f-]{36}/g, "<attempt>"));
  }

  it("reports the same as a serial run, whichever lane finishes first", async () => {
    const plan = manyCases(7);
    const first = await requested(plan);
    const reports: unknown[] = [];
    let most = 0;
    // Serial, then lanes whose first cases are the slowest, then lanes at random.
    for (const [lanes, delay] of [
      [1, () => 0],
      [undefined, (path: string) => (/60(01|02|03)|refunds/.test(path) ? 15 : 0)],
      [undefined, () => Math.random() * 12],
    ] as [number | undefined, (path: string) => number][]) {
      const r = reports.length === 0 ? first : await first.again();
      const world = worldFromManifest(r.manifest.observations);
      // One of each awkward ending: a teammate's edit that holds, a refusal that undoes its
      // case's patch, a rate limit that is retried, a response lost after the refund landed.
      world.teammateEdit("6002", "priority", "urgent");
      let throttled = false;
      let lost = false;
      let now = 0;
      let peak = 0;
      const ctx = worker(
        r,
        world,
        async (request, send) => {
          peak = Math.max(peak, ++now);
          try {
            await pause(delay(request.path));
            if (request.path.includes("6003") && request.body.includes("Refund")) {
              return { kind: "rejected", status: 422, body: { error: "x" }, retryable: false };
            }
            if (request.path.includes("6004") && !throttled) {
              throttled = true;
              return { kind: "rejected", status: 429, body: {}, retryable: true };
            }
            const result = await send();
            if (request.body.includes("ch_fixture_105") && !lost) {
              lost = true;
              return { kind: "unknown", error: "response lost" };
            }
            return result;
          } finally {
            now--;
          }
        },
        { lanes },
      );
      const result = await runRehearsalJob(r.data, ctx);
      if (result.kind !== "ran" || !result.report) throw new Error("no report");
      expect(result.state).toBe("completed");
      reports.push(comparable(result.report, r, world));
      if (lanes === 1) {
        expect(peak).toBe(1);
        const outcomes = result.report.steps.map((s) => s.result?.outcome);
        expect(new Set(outcomes)).toEqual(new Set(["confirmed", "held", "rejected"]));
        expect(result.report.steps.map((s) => s.actionId)).toEqual(plan.actions.map((x) => x.id));
        const said = result.report.steps.flatMap((s) => s.result?.limitations ?? []);
        expect(said).toContain("then compensated by compensation");
        expect(said.filter((x) => x === "sent 2 times with identical bytes")).toHaveLength(2);
      } else most = Math.max(most, peak);
    }
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    expect(reports[1]).toEqual(reports[0]);
    expect(reports[2]).toEqual(reports[0]);
    expect(new Set(reports.map((x) => fingerprint(x))).size).toBe(1);
  }, 60_000);

  it("a challenged run stays serial, whatever it is asked for", async () => {
    const r = await requested(manyCases(6), "lost_response_restart");
    const world = worldFromManifest(r.manifest.observations);
    let now = 0;
    let peak = 0;
    const ctx = worker(
      r,
      world,
      async (_, send) => {
        peak = Math.max(peak, ++now);
        await pause(2);
        now--;
        return send();
      },
      { lanes: 4 },
    );
    expect(await runRehearsalJob(r.data, ctx)).toMatchObject({ kind: "ran", state: "completed" });
    expect(peak).toBe(1);
  }, 30_000);

  // The guarantee, at whatever moment the end lands: nothing is dispatched after it, every effect
  // belongs to an attempt the journal had as dispatched by then, and the tenant is reset
  // only with nothing in flight and nothing reaching it afterwards.
  it(`keeps the guarantee when a cancel or an expired lease lands at a random moment (${RACES}×)`, async () => {
    const plan = manyCases(8);
    let caughtSending = 0;
    let refused = 0;
    for (let i = 0; i < RACES; i++) {
      const r = await requested(plan);
      const world = worldFromManifest(r.manifest.observations);
      const requests: string[] = [];
      // The worker and the sweeper may both reset it (a reset is idempotent). Noted here and
      // asserted below: both of them catch what a teardown throws.
      const resets: { inFlight: number; onTheWire: number; effects: number; sends: number }[] = [];
      let onTheWire = 0;
      const teardown = async () => {
        const now = { onTheWire, effects: world.effects.length, sends: requests.length };
        resets.push({ inFlight: (await rehearsalInFlight(db, r.orgId, r.id)).length, ...now });
      };
      const clock = new FakeClock(START);
      const ctx = worker(
        r,
        world,
        async (request, send) => {
          // Every replay goes out as the lease expires, so it is recent when the sweeper looks.
          const bytes = `${request.path} ${request.body}`;
          const slowest = requests.includes(bytes) ? 40 : 6;
          if (requests.push(bytes) === 1) clock.advance(LEASE);
          onTheWire++;
          await pause(Math.random() * slowest);
          const throttled = Math.random() < 0.1;
          const result = throttled ? null : await send();
          onTheWire--;
          if (!result) return { kind: "rejected", status: 429, body: {}, retryable: true };
          await pause(Math.random() * 6);
          if (Math.random() < 0.2) return { kind: "unknown", error: "response lost" };
          return result;
        },
        { teardown, clock, lanes: i % 4 < 2 ? 1 : 4 },
      );
      const run = runRehearsalJob(r.data, ctx);
      while ((await loadRehearsal(db, r.orgId, r.id))?.state !== "running") await pause(1);
      await pause(Math.random() * 90);
      // A cancelled run is swept under a live worker too, with a lease of nothing.
      const pass = (now = LEASE + 1) => sweep(r, ctx, at(now), teardown, i % 2 === 0 ? 0 : LEASE);
      if (i % 2 === 0) await cancelRehearsal(db, r.orgId, r.id, { now: at(LEASE + 1) });
      else await pass();
      const byTheEnd = await sent(r);
      const state = (await loadRehearsal(db, r.orgId, r.id))?.state as string;
      for (let n = 0; n < 5; n++) await pass(); // while the worker still runs
      const result = await run;
      await pass(LEASE + 1 + SETTLE_MS);

      const rows = await attempts(r);
      expect(["cancelled", "failed", "verifying", "completed"]).toContain(state);
      expect((await sent(r)).sort()).toEqual(byTheEnd.sort());
      const vouched = rows
        .filter((x) => byTheEnd.includes(x.id))
        .map((x) => x.request as Attempt["request"])
        .map((x) => `${x.path} ${x.body}`);
      expect([...requests].sort()).toEqual(vouched.sort());
      expect(world.effects.length).toBeLessThanOrEqual(vouched.length);
      expect((await loadRehearsal(db, r.orgId, r.id))?.tornDown).toBe(true);
      expect(resets.length).toBeGreaterThan(0);
      for (const reset of resets) {
        expect(reset).toEqual({
          inFlight: 0,
          onTheWire: 0,
          effects: world.effects.length,
          sends: requests.length,
        });
      }
      expect(result.kind).toBe("ran");
      if (state !== "completed" && rows.length < 24) caughtSending++;
      if (rows.some((x) => x.state === "prepared")) refused++;
    }
    if (process.env.REHEARSAL_RACE_RUNS) {
      console.log(`${RACES} ended runs: ${caughtSending} mid-run, ${refused} with a refused send`);
    }
    expect(caughtSending).toBeGreaterThan(0);
  }, 600_000);

  it("a dropped Postgres connection stops every lane, and no send goes unjournaled", async () => {
    const r = await requested(manyCases(8));
    const world = worldFromManifest(r.manifest.observations);
    const name = `lanes_${randomUUID().slice(0, 8)}`;
    const target = new URL(url);
    target.searchParams.set("application_name", name);
    const flaky = createDb(target.toString());
    // A client dropped while checked out would end the worker's process, and its sends with it.
    // Kept alive here, which is the harder case: the other lanes could go on.
    flaky.$client.on("connect", (client) => client.on("error", () => {}));
    flaky.$client.on("error", () => {});
    const torn: string[] = [];
    let sends = 0;
    const ctx = worker(
      r,
      world,
      async (_, send) => {
        if (++sends === 6) {
          await db.execute(
            sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = ${name}`,
          );
        }
        return send();
      },
      { db: flaky, teardown: async (id) => void torn.push(id) },
    );
    const ran = await runRehearsalJob(r.data, ctx).catch((err) => err as Error);
    // Not awaited: the other transactions are drizzle's, which leaks a client whose `begin` failed.
    void flaky.$client.end();
    // Whatever became of the worker, every effect is an attempt the journal has as sent.
    expect(world.effects.length).toBeLessThanOrEqual((await sent(r)).length);
    expect(sends).toBeLessThanOrEqual((await sent(r)).length);
    if (torn.length > 0) expect(await rehearsalInFlight(db, r.orgId, r.id)).toEqual([]);
    // It stopped rather than carrying on with the rest of the plan.
    expect(ran instanceof Error || (ran.kind === "ran" && ran.state === "failed")).toBe(true);
    expect(sends).toBeLessThan(24);
  }, 60_000);
});
