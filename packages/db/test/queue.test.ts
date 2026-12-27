import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  APPLY_QUEUE,
  enqueueApply,
  PLAN_QUEUE,
  PRECEDENT_QUEUE,
  REHEARSAL_QUEUE,
  startQueue,
  stopWorker,
  workQueue,
  workRehearsalQueue,
} from "../src";
import { isolatedTestDatabase } from "./isolated-db";

const HOUR = 3600;
const job = (runId: string) => ({
  orgId: "org_1",
  runId,
  planId: "plan_1",
  revision: 1,
  planHash: "a".repeat(64),
});

describe("the workers' queue options", () => {
  it("keeps the 2 s poll and one job at a time on both queues, and looks again after each job", async () => {
    const work = vi.fn(async (..._args: unknown[]) => "work_1");
    const notifyWorker = vi.fn();
    const boss = { work, notifyWorker } as unknown as PgBoss;
    await workQueue(boss, APPLY_QUEUE, async () => {
      throw new Error("job failed");
    });
    await workRehearsalQueue(boss, async () => {
      throw new Error("unused: the job is malformed");
    });
    const options = { batchSize: 1, includeMetadata: true, notifyPollingIntervalSeconds: 2 };
    expect(work.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      [APPLY_QUEUE, options],
      [REHEARSAL_QUEUE, options],
    ]);
    const [apply, rehearsal] = work.mock.calls.map((c) => c[2] as (jobs: unknown[]) => unknown);
    // The failure still reaches pg-boss, which retries it.
    await expect(apply?.([{ id: "1", data: {} }])).rejects.toThrow("job failed");
    expect(notifyWorker.mock.calls).toEqual([["work_1"]]);
    await rehearsal?.([{ id: "2", data: {} }]);
    expect(notifyWorker).toHaveBeenCalledTimes(2);
  });
});

// Needs a real Postgres: `pnpm infra:up` then `DB_TESTS=1 pnpm --filter @rehearsal/db test`.
describe.skipIf(!process.env.DB_TESTS)("queue wake-up (real Postgres)", () => {
  const database = isolatedTestDatabase();
  const { db, url } = database;
  const open: PgBoss[] = [];
  const queue = async (opts?: { listen?: boolean }) => {
    const boss = await startQueue(url, opts);
    open.push(boss);
    return boss;
  };
  let sender: PgBoss;
  beforeAll(async () => {
    await database.create();
    sender = await queue();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const boss of open.splice(1)) await boss.stop({ graceful: false });
    await sender.deleteAllJobs(APPLY_QUEUE);
  });
  afterAll(async () => {
    await sender?.stop({ graceful: false });
    await database.drop();
  });

  const send = (...runIds: string[]) =>
    db.transaction(async (tx) => {
      for (const id of runIds) await enqueueApply(sender, tx, job(id));
    });
  const ids = (n: number) => Array.from({ length: n }, () => `run_${randomUUID()}`);
  /** Poll once an hour, so a job that starts was woken, not polled. */
  const withoutPolling = (boss: PgBoss) => {
    const work = boss.work.bind(boss) as (...args: unknown[]) => Promise<string>;
    vi.spyOn(boss, "work").mockImplementation(((name: string, options: object, handler: unknown) =>
      work(
        name,
        { ...options, pollingIntervalSeconds: HOUR, notifyPollingIntervalSeconds: HOUR },
        handler,
      )) as never);
  };
  const listeners = async () =>
    (
      await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()
          and (query like 'LISTEN %' or query like '%pg_listening_channels%')`)
    ).rows[0]?.n;

  it("turns notify on for the two worker queues only, and listens only when asked", async () => {
    const notify = async (name: string) => (await sender.getQueue(name))?.notify;
    expect(await notify(APPLY_QUEUE)).toBe(true);
    expect(await notify(REHEARSAL_QUEUE)).toBe(true);
    expect(await notify(PLAN_QUEUE)).toBe(false);
    expect(await notify(PRECEDENT_QUEUE)).toBe(false);
    expect(await listeners()).toBe(0);
    await queue({ listen: true });
    expect(await listeners()).toBe(1);
  });

  it("wakes nobody for a rolled-back or uncommitted send, and shows the row to whoever it wakes", async () => {
    // The channel name is pg-boss's own: read it off a worker's LISTEN.
    await queue({ listen: true });
    const channel = (
      await db.execute<{ channel: string }>(sql`
        select substring(query from 'LISTEN "(.+)"') as channel from pg_stat_activity
        where datname = current_database() and query like 'LISTEN "%'`)
    ).rows[0]?.channel;
    expect(channel).toMatch(/^pgboss_/);
    const client = await db.$client.connect();
    try {
      const heard: string[] = [];
      const visible: Promise<number>[] = [];
      client.on("notification", (m) => {
        heard.push(m.payload ?? "");
        if (m.payload === APPLY_QUEUE) {
          visible.push(
            db
              .execute(sql`select 1 from pgboss.job where name = ${APPLY_QUEUE}`)
              .then((r) => r.rows.length),
          );
        }
      });
      await client.query(`LISTEN "${channel}"`);
      const marker = (text: string) => db.execute(sql`select pg_notify(${channel}, ${text})`);
      const [lost = "", kept = ""] = ids(2);
      await expect(
        db.transaction(async (tx) => {
          await enqueueApply(sender, tx, job(lost));
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      await marker("after the rollback");
      await db.transaction(async (tx) => {
        await enqueueApply(sender, tx, job(kept));
        await marker("before the commit");
      });
      await marker("after the commit");
      await vi.waitFor(() => expect(heard).toHaveLength(4));
      // Notifications arrive in commit order.
      expect(heard).toEqual([
        "after the rollback",
        "before the commit",
        APPLY_QUEUE,
        "after the commit",
      ]);
      expect(await Promise.all(visible)).toEqual([1]);
    } finally {
      client.release(true);
    }
  });

  it("starts a committed job on the wake-up alone, then drains a backlog past a job that throws", async () => {
    const boss = await queue({ listen: true });
    withoutPolling(boss);
    const ran: string[] = [];
    const [first = "", bad = "", ...rest] = ids(6);
    await workQueue(boss, APPLY_QUEUE, async ({ data }) => {
      const { runId } = data as { runId: string };
      ran.push(runId);
      if (runId === bad) throw new Error("job failed");
    });
    await send(first);
    await vi.waitFor(() => expect(ran).toEqual([first]), 10_000);
    // One transaction, so one wake-up for five jobs.
    await send(bad, ...rest);
    await vi.waitFor(() => expect(ran).toHaveLength(6), 10_000);
    expect([...ran].sort()).toEqual([first, bad, ...rest].sort());
    // The failed one waits out its retry delay; looking again at once didn't claim it.
    // `ran` is written before the throw, so wait for the failure to be stored.
    await vi.waitFor(async () => {
      const retry = await db.execute<{ state: string; waits: boolean }>(sql`
        select state::text, start_after > now() as waits from pgboss.job
        where data->>'runId' = ${bad}`);
      expect(retry.rows).toEqual([{ state: "retry", waits: true }]);
    }, 3_000);
    expect(ran).toHaveLength(6);
  }, 30_000);

  it("runs each job once with two workers woken together", async () => {
    const ran: string[] = [];
    for (let i = 0; i < 2; i++) {
      const boss = await queue({ listen: true });
      withoutPolling(boss);
      await workQueue(boss, APPLY_QUEUE, async ({ data }) => {
        ran.push((data as { runId: string }).runId);
      });
    }
    const all = ids(20);
    await send(...all);
    await vi.waitFor(() => expect(ran.length).toBeGreaterThanOrEqual(20), 10_000);
    await vi.waitFor(async () => {
      const left = await db.execute(
        sql`select 1 from pgboss.job where name = ${APPLY_QUEUE} and state <> 'completed'`,
      );
      expect(left.rows).toHaveLength(0);
    });
    expect([...ran].sort()).toEqual([...all].sort());
  }, 30_000);

  it("still works its queue, and says so, when LISTEN fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const Client = (db.$client as unknown as { Client: { prototype: object } }).Client;
    const proto = Client.prototype as { query: (...args: unknown[]) => unknown };
    const query = proto.query;
    vi.spyOn(proto, "query").mockImplementation(function (this: unknown, ...args: unknown[]) {
      return String(args[0]).startsWith("LISTEN ")
        ? Promise.reject(new Error("no LISTEN here"))
        : query.apply(this, args);
    });
    const boss = await queue({ listen: true });
    expect(await listeners()).toBe(0);
    // The message only: a warning's data can hold SQL with its values.
    expect(warn.mock.calls).toEqual([
      ["pg-boss warning", expect.stringContaining("Failed to start LISTEN/NOTIFY listener")],
    ]);
    const ran: string[] = [];
    await workQueue(boss, APPLY_QUEUE, async ({ data }) => {
      ran.push((data as { runId: string }).runId);
    });
    const all = ids(2);
    await send(...all);
    await vi.waitFor(() => expect([...ran].sort()).toEqual([...all].sort()), 15_000);
  }, 30_000);

  /** A listening worker in the middle of one job, which ends when `finish` is called. */
  async function busyWorker() {
    const boss = await queue({ listen: true });
    const ran: string[] = [];
    let finish = () => {};
    await workQueue(boss, APPLY_QUEUE, async ({ data }) => {
      ran.push((data as { runId: string }).runId);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const [running = "", late = ""] = ids(2);
    await send(running);
    await vi.waitFor(() => expect(ran).toEqual([running]), 10_000);
    return { boss, ran, running, late, finish: () => finish() };
  }
  const states = async () =>
    (
      await db.execute(sql`
        select data->>'runId' as run, state::text from pgboss.job
        where name = ${APPLY_QUEUE} order by state::text desc`)
    ).rows;

  it("waits on a stop for the running job to finish and be completed", async () => {
    const { boss, running, finish } = await busyWorker();
    let done = false;
    const stopped = stopWorker(boss, APPLY_QUEUE, { closeMs: 1 }).then(() => {
      done = true;
    });
    // A round trip to the database: the stop is under way and still waiting for the job.
    expect(await states()).toEqual([{ run: running, state: "active" }]);
    expect(done).toBe(false);
    finish();
    await stopped;
    expect(await states()).toEqual([{ run: running, state: "completed" }]);
  }, 30_000);

  it("returns from a stop when neither the job nor the close ever ends", async () => {
    const { boss, running, finish } = await busyWorker();
    const stop = vi.spyOn(boss, "stop").mockReturnValue(new Promise<void>(() => {}));
    await stopWorker(boss, APPLY_QUEUE, { timeout: 50, closeMs: 50 });
    expect(await states()).toEqual([{ run: running, state: "active" }]);
    stop.mockRestore();
    finish();
  }, 30_000);

  it("claims nothing after a stop, even when closing the connections never returns", async () => {
    const { boss, ran, running, late, finish } = await busyWorker();
    // A silent LISTEN connection: pg-boss waits for the server's goodbye before anything else.
    const stop = vi.spyOn(boss, "stop").mockReturnValue(new Promise<void>(() => {}));
    const stopped = stopWorker(boss, APPLY_QUEUE, { closeMs: 1 });
    await send(late);
    finish();
    await stopped;
    expect(ran).toEqual([running]);
    expect(await states()).toEqual([
      { run: late, state: "created" },
      { run: running, state: "completed" },
    ]);
    stop.mockRestore();
  }, 30_000);
});
