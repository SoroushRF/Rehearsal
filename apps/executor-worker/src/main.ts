import { APPLY_QUEUE, ApplyJob, createDb, reapStuckRuns, startQueue } from "@rehearsal/db";
import { iamClientViolations } from "@rehearsal/iam/boot";
import {
  primeTokens,
  REQUEST_TIMEOUT_MS,
  slackProviderWriter,
  stripeReader,
  stripeWriter,
  withWriter,
  workerWorlds,
  writeOnly,
  zendeskReader,
  zendeskWriter,
} from "@rehearsal/providers";
import policyV1 from "../../../scenarios/billing/policy.v1.json" with { type: "json" };
import policyV2 from "../../../scenarios/billing/policy.v2.json" with { type: "json" };
import policyV3 from "../../../scenarios/billing/policy.v3.json" with { type: "json" };
import { executorCredentialViolations, executorIamUrlViolations } from "./credentials";
import { runAdmitFromEnv } from "./iam";
import { handleApplyJob, type WorkerContext } from "./worker";

/**
 * Executor worker: deterministic, no model key, no inference in the dispatch path.
 * Holds operational-world capability and consumes approved immutable manifests only.
 */
const iamCerts = iamClientViolations();
if (iamCerts.length > 0) {
  console.error(`executor-worker needs its IAM client certificate: ${iamCerts.join(", ")}`);
  process.exit(1);
}

const forbidden = executorCredentialViolations();
if (forbidden.length > 0) {
  console.error(`executor-worker must not receive: ${forbidden.join(", ")}`);
  process.exit(1);
}

const iamUrl = executorIamUrlViolations();
if (iamUrl.length > 0) {
  console.error(`executor-worker needs ${iamUrl.join(", ")} to ask IAM`);
  process.exit(1);
}

const admit = runAdmitFromEnv();
if (!admit) {
  console.error("executor-worker needs IAM_URL and its client certificate to ask IAM");
  process.exit(1);
}

// Operational tenant tokens, minted by the operator and refreshed before expiry. Mint once at
// startup so a misconfigured minter fails here, not mid-apply.
const worlds = workerWorlds("executor");
await primeTokens(worlds);

const clock = { now: () => new Date() }; // wall time: the reconcile window depends on it
const db = createDb();
const runAdmit = admit;

/** Readers and writers bound to one set of operational worlds (one tenant). */
function contextFor(worlds: ReturnType<typeof workerWorlds>): WorkerContext {
  // The simulators accept any bearer; real credentials would come from the environment here.
  const target = (vendor: "stripe" | "zendesk") => ({
    world: "operational" as const,
    config: worlds[vendor],
    authorization:
      vendor === "stripe" ? "Bearer sk_test_rehearsal_executor" : "Bearer rehearsal-executor",
  });
  // The run summary (T1.7) is optional: without ERA_SLACK_OPERATIONAL_URL admission refuses a
  // plan that posts one, before anything is sent.
  const slack = worlds.slack
    ? writeOnly(
        slackProviderWriter({
          world: "operational",
          config: worlds.slack,
          authorization: "Bearer xoxb-rehearsal-executor",
        }),
      )
    : undefined;
  return {
    db,
    providers: {
      // A guard read that runs out of time holds its step, as any failed read does.
      stripe: withWriter(
        stripeReader({ ...target("stripe"), clock, timeoutMs: REQUEST_TIMEOUT_MS }),
        stripeWriter(target("stripe")),
      ),
      zendesk: withWriter(
        zendeskReader({ ...target("zendesk"), clock, timeoutMs: REQUEST_TIMEOUT_MS }),
        zendeskWriter(target("zendesk")),
      ),
      ...(slack && { slack }),
    },
    worlds: {
      stripe: { world: "operational", tenant: worlds.stripe.tenant },
      zendesk: { world: "operational", tenant: worlds.zendesk.tenant },
      ...(worlds.slack && { slack: { world: "operational", tenant: worlds.slack.tenant } }),
    },
    clock,
    admit: runAdmit,
    policies: [policyV1, policyV2, policyV3] as WorkerContext["policies"][number][],
    // Independent cases applied at once per run (cases sharing a record always run in order).
    executor: { caseConcurrency: Number(process.env.EXECUTOR_CASE_CONCURRENCY ?? 4) || 1 },
  };
}

const ctx = contextFor(worlds);
/**
 * Each org's own operational tenant (#330), built on its first job and kept: the token sources
 * refresh themselves, and the operator mints for an org only while its job is live.
 */
const orgContexts = new Map<string, WorkerContext>();
function orgContext(data: unknown): WorkerContext {
  const parsed = ApplyJob.safeParse(data);
  if (!parsed.success) return ctx; // malformed: handleApplyJob skips it before any world is read
  const { orgId } = parsed.data;
  let found = orgContexts.get(orgId);
  if (!found) {
    found = contextFor(workerWorlds("executor", process.env, { orgId }));
    orgContexts.set(orgId, found);
  }
  return found;
}

const boss = await startQueue();
// One job at a time per worker: a run holds its plan's lock, and runs of one plan serialize anyway.
await boss.work(APPLY_QUEUE, { batchSize: 1, includeMetadata: true }, async ([job]) => {
  if (!job) return;
  // The job's own stored limit, not today's queue setting: queued jobs keep the limit they had.
  const result = await handleApplyJob(job.data, orgContext(job.data), {
    retryCount: job.retryCount,
    retryLimit: job.retryLimit,
  });
  console.log(
    result.kind === "skipped"
      ? `job ${job.id} skipped: ${result.reason}`
      : `run ${result.outcome.state}${result.outcome.refusal ? ` (${result.outcome.refusal})` : ""}`,
  );
});

// Runs left approved/applying with no live job (a worker died on a job's last attempt, or it
// expired) are re-enqueued; they resume from the journal. One reaper acts at a time.
const REAP_EVERY_MS = 60_000;
const STALE_AFTER_MS = 10 * 60_000;
let sweeping: Promise<void> = Promise.resolve();
const reaper = setInterval(() => {
  sweeping = sweep();
}, REAP_EVERY_MS);
async function sweep() {
  try {
    const reaped = await reapStuckRuns(ctx.db, boss, {
      now: new Date(),
      staleAfterMs: STALE_AFTER_MS,
      onHandOff: (ids) =>
        console.error(`runs need an operator (retries exhausted): ${ids.join(", ")}`),
    });
    if (reaped.length > 0) console.log(`re-enqueued stuck runs: ${reaped.join(", ")}`);
  } catch (err) {
    console.error("reaper failed", err);
  }
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    clearInterval(reaper);
    await sweeping; // a sweep in progress finishes before pg-boss stops
    // Let the active run finish (it is bounded by retries and timeouts); if it can't, the journal
    // keeps it safe and the job is retried.
    try {
      await boss.stop({ graceful: true, timeout: 120_000 });
    } catch (err) {
      console.error("pg-boss stop failed", err);
    }
    process.exit(0);
  });
}
console.log(
  `executor-worker consuming ${APPLY_QUEUE} (stripe=${worlds.stripe.baseUrl}, zendesk=${worlds.zendesk.baseUrl}, slack=${worlds.slack?.baseUrl ?? "off"})`,
);
