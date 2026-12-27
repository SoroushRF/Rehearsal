import {
  type ActionKind,
  type CompanyCharge,
  type CompanyCustomer,
  type CompanySlackMessage,
  CompanySnapshot,
  type CompanyTicket,
} from "@rehearsal/contracts";
import { orgTenant } from "@rehearsal/core";
import { type Db, schema } from "@rehearsal/db";
import {
  listCharges,
  listCustomers,
  listSlackMessages,
  listTickets,
  mintTenantToken,
  type ReadTarget,
  resolveWorld,
  type WorldConfig,
} from "@rehearsal/providers";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeCollection, bearerToken, type IamClient, refuse } from "./iam";

const { runs, stepReceipts, planVersions } = schema;

/** What the overview shows of the org's operational world: everything but `asOf` and `changed`. */
export type CompanyWorld = Pick<CompanySnapshot, "charges" | "customers" | "tickets" | "slack">;

export interface CompanyDeps {
  db: Db;
  iam?: IamClient;
  /**
   * Reads the org's operational world. The default reads the operational Era worlds with tenant
   * tokens the API mints with its own admin token (the API is the operator; no worker is given
   * anything here).
   */
  readWorld?: (orgId: string) => Promise<CompanyWorld>;
  /** Seeds a new org's worlds before its first read (#330, per-org tenants). Absent: no seeding. */
  ensureSeeded?: (orgId: string) => Promise<void>;
  now?: () => Date;
}

/**
 * `GET /api/company` (live demo, #330): the signed-in org's operational world as a company console,
 * plus which records a run of this org changed. Read-only. The org comes from the verified session,
 * never from the request.
 */
export function registerCompanyRoutes(app: FastifyInstance, deps: CompanyDeps): void {
  const read = deps.readWorld ?? ((orgId: string) => readOperationalWorld(orgId));
  app.get("/api/company", async (req, reply) => {
    const gate = await authorizeCollection(deps.iam, bearerToken(req), "GET /api/company");
    if (!gate.ok) return refuse(reply, gate, "not_found");
    const { orgId } = gate.person;
    try {
      await deps.ensureSeeded?.(orgId);
      const [world, changed] = await Promise.all([read(orgId), changedBy(deps.db, orgId)]);
      return CompanySnapshot.parse({
        asOf: (deps.now?.() ?? new Date()).toISOString(),
        ...world,
        changed,
      });
    } catch (error) {
      req.log.error({ err: error }, "company snapshot failed");
      return reply.code(502).send({ error: "world_unavailable" });
    }
  });
}

/** The stored fields `changedBy` reads. A row that doesn't fit is skipped, never an error. */
const RunRow = z.tuple([z.string(), z.string(), z.string()]);
const ReceiptRow = z.tuple([z.string(), z.string(), z.string(), z.string().min(1).nullable()]);
const recordId = z.string().min(1).nullable();
const StepRow = z.tuple([z.string(), z.string(), recordId, recordId, recordId]);
const PlanRow = z.tuple([z.string(), z.array(z.unknown())]);

/**
 * The record each confirmed write of this org's runs targeted, mapped to the run. Later receipts
 * win; of two recorded at the same instant, the higher receipt ID, as in `PgJournal.receiptsFor`.
 * A receipt is tied to its run by plan hash and approval, the latest such run. Its target comes from
 * the stored plan's action, never from the receipt's own fields, except a Slack post's ID, which only
 * the receipt has. The plan is looked up by its hash; the hash is not recomputed here.
 *
 * One statement, however many plans the org applied: three plain reads, joined here and not in SQL.
 * Only plans with a confirmed receipt are read, so a run refused before its first write costs little.
 * Postgres can't estimate a match inside stored JSON, and on stale statistics it joined these row by
 * row, which took longer than a query per plan.
 */
export async function changedBy(db: Db, orgId: string): Promise<Record<string, string>> {
  const { rows } = await db.execute<Record<"runs" | "receipts" | "plans", unknown[] | null>>(sql`
    with confirmed as materialized (
      select plan_hash, recorded_at, id, json_build_array(plan_hash, action_id, receipt->'approvalId',
        case receipt->'providerRef'->>'vendor' when 'slack' then receipt->'providerRef'->'id' end
      ) as fields
      from ${stepReceipts} where org_id = ${orgId} and receipt->>'outcome' = 'confirmed'
    )
    select (
      select json_agg(json_build_array(plan_hash, approval_id, id) order by created_at, id)
      from ${runs} where org_id = ${orgId}
    ) as runs, (
      select json_agg(fields order by recorded_at, id) from confirmed
    ) as receipts, (
      select json_agg(json_build_array(v.plan_hash, (
        select json_agg(json_build_array(a->'id', a->'kind',
          a->'args'->'chargeId', a->'args'->'customerId', a->'args'->'ticketId') order by n)
        from jsonb_array_elements(
          case jsonb_typeof(v.manifest->'actions') when 'array' then v.manifest->'actions' end
        ) with ordinality t(a, n)
      )))
      from ${planVersions} v
      where v.org_id = ${orgId}
        and v.plan_hash = any(array(select distinct plan_hash from confirmed))
    ) as plans`);
  const stored = rows[0];
  const runOf = new Map<string, string>();
  for (const [planHash, approvalId, id] of fitting(RunRow, stored?.runs)) {
    runOf.set(`${planHash}|${approvalId}`, id); // the latest wins
  }
  const stepsOf = new Map<string, Map<string, z.infer<typeof StepRow>>>();
  for (const [planHash, steps] of fitting(PlanRow, stored?.plans)) {
    stepsOf.set(planHash, new Map(fitting(StepRow, steps).map((s) => [s[0], s])));
  }
  const changed: Record<string, string> = {};
  for (const [planHash, actionId, approvalId, post] of fitting(ReceiptRow, stored?.receipts)) {
    const runId = runOf.get(`${planHash}|${approvalId}`);
    const step = stepsOf.get(planHash)?.get(actionId);
    const target = step && targetOf(step, post);
    if (runId && target) changed[target] = runId;
  }
  return changed;
}

function fitting<T>(shape: z.ZodType<T>, rows: unknown[] | null | undefined): T[] {
  const out: T[] = [];
  for (const row of rows ?? []) {
    const parsed = shape.safeParse(row);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/** The overview record ID a confirmed write changed. `post` is the Slack message its receipt names. */
function targetOf(step: z.infer<typeof StepRow>, post: string | null): string | null {
  const [, kind, chargeId, customerId, ticketId] = step;
  switch (kind as ActionKind) {
    case "stripe.refund.create":
      return chargeId;
    case "stripe.customer.balanceCredit":
      return customerId;
    case "zendesk.ticket.patchFields":
    case "zendesk.ticket.appendPrivateNote":
    case "zendesk.ticket.appendPublicReply":
      return ticketId;
    case "slack.message.postSummary":
      return post;
    default:
      return null;
  }
}

/** The org's own operational tenant, `orgTenant(orgId)` (#330). */
export async function readOperationalWorld(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CompanyWorld> {
  const tenant = orgTenant(orgId);
  const adminToken = env.ERA_ADMIN_TOKEN;
  if (!adminToken) throw new Error("ERA_ADMIN_TOKEN is not set");
  const target = async (config: WorldConfig, authorization: string): Promise<ReadTarget> => {
    const { token } = await mintTenantToken(config, adminToken);
    return {
      world: "operational",
      config: { ...config, tenantToken: token },
      authorization,
      timeoutMs: 10_000,
    };
  };
  const stripe = await target(
    resolveWorld("stripe", "operational", env, tenant),
    "Bearer sk_test_rehearsal_overview",
  );
  const zendesk = await target(
    resolveWorld("zendesk", "operational", env, tenant),
    "Bearer rehearsal-overview",
  );
  const channel = env.RUN_SUMMARY_CHANNEL;
  const slack =
    channel && env.ERA_SLACK_OPERATIONAL_URL
      ? await target(
          resolveWorld("slack", "operational", env, tenant),
          "Bearer xoxb-rehearsal-overview",
        )
      : null;
  const [charges, customers, tickets, messages]: [
    CompanyCharge[],
    CompanyCustomer[],
    CompanyTicket[],
    CompanySlackMessage[],
  ] = await Promise.all([
    listCharges(stripe),
    listCustomers(stripe),
    listTickets(zendesk),
    slack && channel ? listSlackMessages(slack, channel) : Promise.resolve([]),
  ]);
  return { charges, customers, tickets, slack: messages };
}
