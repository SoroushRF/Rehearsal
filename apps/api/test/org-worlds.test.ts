import { randomUUID } from "node:crypto";
import { orgTenant } from "@rehearsal/core";
import {
  APPLY_QUEUE,
  createDb,
  type Db,
  enqueuePlan,
  migrateDb,
  OrgWorldBusy,
  type PgBoss,
  PLAN_QUEUE,
  requestApply,
  startQueue,
  withOrgWorlds,
} from "@rehearsal/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ensureOrgReadable,
  ensureOrgSeeded,
  resetIdleOrgWorlds,
  resetOrgWorlds,
  workerHasWork,
} from "../src/org-worlds";

describe("ensureOrgSeeded (#330)", () => {
  it("seeds an org once, even when callers race, and keeps orgs apart", async () => {
    const org = `org_${randomUUID()}`;
    const seeded: string[] = [];
    const seed = async (tenant: string) => {
      await new Promise((r) => setTimeout(r, 20));
      seeded.push(tenant);
    };
    await Promise.all([ensureOrgSeeded(org, { seed }), ensureOrgSeeded(org, { seed })]);
    await ensureOrgSeeded(org, { seed });
    expect(seeded).toEqual([orgTenant(org)]);
    const other = `org_${randomUUID()}`;
    await ensureOrgSeeded(other, { seed });
    expect(seeded).toEqual([orgTenant(org), orgTenant(other)]);
  });

  it("tries again after a failed seeding", async () => {
    const org = `org_${randomUUID()}`;
    let calls = 0;
    const seed = async () => {
      calls += 1;
      if (calls === 1) throw new Error("era down");
    };
    await expect(ensureOrgSeeded(org, { seed })).rejects.toThrow("era down");
    await ensureOrgSeeded(org, { seed });
    await ensureOrgSeeded(org, { seed });
    expect(calls).toBe(2);
  });

  it("waits for reset even when the org was already seeded, and retries after a failed reset", async () => {
    const org = `org_${randomUUID()}`;
    await ensureOrgSeeded(org, { seed: async () => {} });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    const resetting = resetOrgWorlds(org, {
      reset: async () => {
        entered();
        await blocked;
      },
    });
    await started;
    let returned = false;
    const seeding = ensureOrgSeeded(org).then(() => {
      returned = true;
    });
    await Promise.resolve();
    expect(returned).toBe(false);
    release();
    await Promise.all([resetting, seeding]);
    await expect(
      resetOrgWorlds(org, {
        reset: async () => {
          throw new Error("failed reset");
        },
      }),
    ).rejects.toThrow("failed reset");
    let seededAgain = false;
    await ensureOrgSeeded(org, {
      seed: async () => {
        seededAgain = true;
      },
    });
    expect(seededAgain).toBe(true);
  });
});

/** Every pending promise callback runs before this resolves; no timer has to fire. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** One org's advisory try-lock in memory: counts transactions, and those open right now. */
function lockDb() {
  const state = { held: false, transactions: 0, open: 0 };
  const transaction = async (work: (tx: unknown) => Promise<unknown>) => {
    state.transactions += 1;
    state.open += 1;
    let mine = false;
    const execute = async () => {
      const ok = !state.held;
      if (ok) {
        state.held = true;
        mine = true;
      }
      return { rows: [{ ok }] };
    };
    try {
      return await work({ execute });
    } finally {
      state.open -= 1;
      if (mine) state.held = false;
    }
  };
  return { db: { transaction } as unknown as Db, state };
}

describe("ensureOrgReadable", () => {
  const newOrg = () => `org_${randomUUID()}`;
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives simultaneous first reads one lock and one seeding, then takes no lock at all", async () => {
    const org = newOrg();
    const { db, state } = lockDb();
    const seeding = gate();
    const seed = vi.fn(async () => {
      expect(state.held).toBe(true);
      await seeding.opened;
    });
    const early = Array.from({ length: 10 }, () => ensureOrgReadable(db, org, { seed }));
    await settle(); // the lock is held and the seeding is running
    const late = Array.from({ length: 10 }, () => ensureOrgReadable(db, org, { seed }));
    seeding.open();
    await Promise.all([...early, ...late]);
    expect(seed).toHaveBeenCalledTimes(1);
    expect(state.transactions).toBe(1);

    // An apply, a plan or another process holds the lock: a seeded org's read doesn't notice.
    state.held = true;
    await Promise.all(Array.from({ length: 20 }, () => ensureOrgReadable(db, org, { seed })));
    expect(state.transactions).toBe(1);
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it("keeps orgs apart: a read of one org never waits for another's seeding", async () => {
    const [slow, quick] = [newOrg(), newOrg()];
    const seeding = gate();
    const first = ensureOrgReadable(lockDb().db, slow, { seed: () => seeding.opened });
    const seed = vi.fn(async () => {});
    await ensureOrgReadable(lockDb().db, quick, { seed });
    expect(seed).toHaveBeenCalledExactlyOnceWith(orgTenant(quick));
    seeding.open();
    await first;
  });

  it("fails every read sharing a failed seeding, releases the lock, and seeds on the next read", async () => {
    const org = newOrg();
    const { db, state } = lockDb();
    const seed = vi.fn(async () => {});
    seed.mockRejectedValueOnce(new Error("era down"));
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => ensureOrgReadable(db, org, { seed })),
    );
    expect(results.map((r) => r.status)).toEqual(Array(5).fill("rejected"));
    expect(seed).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ held: false, open: 0 });
    await ensureOrgReadable(db, org, { seed });
    expect(seed).toHaveBeenCalledTimes(2);
  });

  it("waits for a reset running here without the lock, and seeds again after a failed one", async () => {
    const org = newOrg();
    const { db, state } = lockDb();
    await ensureOrgReadable(db, org, { seed: async () => {} });
    const resetting = gate();
    const reset = resetOrgWorlds(org, { reset: () => resetting.opened });
    await settle();
    let returned = false;
    const read = ensureOrgReadable(db, org).then(() => {
      returned = true;
    });
    await settle();
    expect(returned).toBe(false);
    resetting.open();
    await Promise.all([reset, read]);
    expect(state.transactions).toBe(1);

    const failing = gate();
    const failed = resetOrgWorlds(org, {
      reset: async () => {
        await failing.opened;
        throw new Error("failed reset");
      },
    });
    await settle();
    const during = ensureOrgReadable(db, org);
    failing.open();
    await expect(failed).rejects.toThrow("failed reset");
    await expect(during).rejects.toThrow("failed reset");
    const seed = vi.fn(async () => {});
    await ensureOrgReadable(db, org, { seed });
    expect(seed).toHaveBeenCalledTimes(1);
    expect(state.transactions).toBe(2);
  });

  it("waits for another holder with no transaction open, then seeds once", async () => {
    vi.useFakeTimers();
    const org = newOrg();
    const { db, state } = lockDb();
    state.held = true;
    const seed = vi.fn(async () => {});
    const reads = Promise.all([1, 2, 3].map(() => ensureOrgReadable(db, org, { seed })));
    await vi.advanceTimersByTimeAsync(1_050);
    expect(seed).not.toHaveBeenCalled();
    // One transaction per attempt for all three reads, and none left open between attempts.
    expect(state).toMatchObject({ transactions: 11, open: 0 });
    state.held = false;
    await vi.advanceTimersByTimeAsync(100);
    await reads;
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it("gives up after five seconds of another holder, and the next read tries afresh", async () => {
    vi.useFakeTimers();
    const org = newOrg();
    const { db, state } = lockDb();
    state.held = true;
    const seed = vi.fn(async () => {});
    const read = expect(ensureOrgReadable(db, org, { seed })).rejects.toBeInstanceOf(OrgWorldBusy);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(state.open).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    await read;
    expect(seed).not.toHaveBeenCalled();
    state.held = false;
    await ensureOrgReadable(db, org, { seed });
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it("joins the plan admission that holds the lock and seeds the org here", async () => {
    vi.useFakeTimers();
    const org = newOrg();
    const { db, state } = lockDb();
    const [admitted, seeding] = [gate(), gate()];
    const seed = vi.fn(() => seeding.opened);
    // As `enqueuePlan`: the lock first, then the seeding, then the job.
    const plan = withOrgWorlds(db, org, async () => {
      await admitted.opened;
      await ensureOrgSeeded(org, { seed });
      return "queued";
    });
    const read = ensureOrgReadable(db, org, { seed });
    await vi.advanceTimersByTimeAsync(0);
    admitted.open();
    await vi.advanceTimersByTimeAsync(300);
    const attempts = state.transactions;
    await vi.advanceTimersByTimeAsync(10_000); // longer than the wait for another holder
    expect(state.transactions).toBe(attempts);
    seeding.open();
    await expect(plan).resolves.toBe("queued");
    await read;
    expect(seed).toHaveBeenCalledTimes(1);
  });
});

// Needs a real Postgres: `pnpm infra:up` then `DB_TESTS=1 pnpm --filter @rehearsal/api test`.
describe.skipIf(!process.env.DB_TESTS)("workerHasWork (#330, real pg-boss)", () => {
  const url = process.env.DATABASE_URL ?? "postgres://rehearsal:rehearsal@localhost:5432/rehearsal";
  const db = createDb(url);
  const other = createDb(url);
  let boss: PgBoss;
  beforeAll(async () => {
    await migrateDb(db);
    boss = await startQueue(url);
  });
  afterAll(async () => {
    await boss?.stop({ graceful: false });
    await db.$client.end();
    await other.$client.end();
  });

  it("is true only for the org whose job sits in that worker's own queue, until it finishes", async () => {
    const org = `org_${randomUUID()}`;
    const elsewhere = `org_${randomUUID()}`;
    const id = await boss.send(PLAN_QUEUE, {
      orgId: org,
      incidentId: "INC-BILL-0927",
      planId: `plan_${randomUUID()}`,
      requestedBy: "user_a",
    });
    if (!id) throw new Error("no job");
    expect(await workerHasWork(db, "planner", org)).toBe(true);
    // A plan job is no work for the executor, and nothing for another org.
    expect(await workerHasWork(db, "executor", org)).toBe(false);
    expect(await workerHasWork(db, "planner", elsewhere)).toBe(false);
    await boss.cancel(PLAN_QUEUE, id);
    expect(await workerHasWork(db, "planner", org)).toBe(false);

    const run = await boss.send(APPLY_QUEUE, {
      orgId: org,
      runId: `run_${randomUUID()}`,
      planId: "plan_x",
      revision: 1,
      planHash: "a".repeat(64),
    });
    if (!run) throw new Error("no job");
    expect(await workerHasWork(db, "executor", org)).toBe(true);
    await boss.cancel(APPLY_QUEUE, run);
    expect(await workerHasWork(db, "executor", org)).toBe(false);
  });

  it("blocks planning, apply and a second reset across connections for the whole reset", async () => {
    const org = `org_${randomUUID()}`;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    const resetting = resetIdleOrgWorlds(db, org, async () => {
      entered();
      await blocked;
    });
    await started;
    try {
      await expect(
        enqueuePlan(other, boss, { orgId: org }, async () => {
          throw new Error("seed ran during reset");
        }),
      ).rejects.toBeInstanceOf(OrgWorldBusy);
      await expect(
        requestApply(other, boss, {
          orgId: org,
          userId: "u",
          planId: "p",
          revision: 1,
          planHash: "a".repeat(64),
          now: new Date(),
        }),
      ).rejects.toBeInstanceOf(OrgWorldBusy);
      await expect(
        resetIdleOrgWorlds(other, org, async () => {
          throw new Error("second reset ran");
        }),
      ).rejects.toBeInstanceOf(OrgWorldBusy);
      await expect(
        withOrgWorlds(other, `org_${randomUUID()}`, async () => "other org works"),
      ).resolves.toBe("other org works");
    } finally {
      release();
      await resetting;
    }
    const id = await enqueuePlan(other, boss, { orgId: org }, async () => {});
    expect(id).toBeTruthy();
    await expect(
      resetIdleOrgWorlds(db, org, async () => {
        throw new Error("reset despite queued work");
      }),
    ).rejects.toBeInstanceOf(OrgWorldBusy);
    if (id) await boss.cancel(PLAN_QUEUE, id);
    await expect(resetIdleOrgWorlds(db, org, async () => {})).resolves.toBeUndefined();
  });

  it("never seeds one org twice at once from two processes, nor resets what the first one seeded", async () => {
    // A second copy of the module knows nothing the first one learned, like a second API process.
    vi.resetModules();
    const elsewhere = await import("../src/org-worlds");
    const org = `org_${randomUUID()}`;
    let [running, holdsData, resets] = [0, false, 0];
    const seed = async () => {
      running += 1;
      expect(running).toBe(1);
      await new Promise((r) => setTimeout(r, 150));
      // As `seedOrg`: a world is reset only when it doesn't hold the cohort.
      if (!holdsData) {
        resets += 1;
        holdsData = true;
      }
      running -= 1;
    };
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        i % 2
          ? ensureOrgReadable(db, org, { seed })
          : elsewhere.ensureOrgReadable(other, org, { seed }),
      ),
    );
    expect(resets).toBe(1);
  });

  it("makes an apply busy only while the org is being seeded, not by reading a seeded org", async () => {
    const org = `org_${randomUUID()}`;
    const apply = () =>
      requestApply(other, boss, {
        orgId: org,
        userId: "u",
        planId: "p",
        revision: 1,
        planHash: "a".repeat(64),
        now: new Date(),
      });
    const seeding = gate();
    const started = gate();
    const seed = async () => {
      started.open();
      await seeding.opened;
    };
    const first = ensureOrgReadable(db, org, { seed });
    await started.opened;
    await expect(apply()).rejects.toBeInstanceOf(OrgWorldBusy);
    seeding.open();
    await first;
    // Past the lock, this plan simply doesn't exist.
    for (let i = 0; i < 10; i++) {
      const reads = Promise.all(Array.from({ length: 5 }, () => ensureOrgReadable(db, org)));
      await expect(apply()).resolves.toEqual({ kind: "not_found" });
      await reads;
    }
    // The other way round: whoever holds the lock doesn't fail the read.
    await withOrgWorlds(other, org, () => ensureOrgReadable(db, org));
  });

  it("releases the database lock after a failed reset", async () => {
    const org = `org_${randomUUID()}`;
    await expect(
      resetIdleOrgWorlds(db, org, async () => {
        throw new Error("Era down");
      }),
    ).rejects.toThrow("Era down");
    await expect(resetIdleOrgWorlds(other, org, async () => {})).resolves.toBeUndefined();
  });
});
