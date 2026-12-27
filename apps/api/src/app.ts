import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import { CONTRACTS_VERSION, type HealthResponse } from "@rehearsal/contracts";
import Fastify, { type FastifyReply } from "fastify";
import { type ApplyDeps, registerApplyRoute } from "./apply";
import { type ApprovalDeps, registerApprovalRoutes } from "./approvals";
import { registerAuditRoute } from "./audit";
import { registerMeRoute } from "./auth";
import { registerCancelRoute } from "./cancel";
import { type CompanyDeps, registerCompanyRoutes } from "./company";
import {
  type ExecutionRehearsalDeps,
  registerExecutionRehearsalRoutes,
} from "./execution-rehearsals";
import type { IamClient } from "./iam";
import { registerIncidentRoutes } from "./incidents";
import { registerMemberRoutes } from "./members";
import { type PlanDeps, registerPlanRoutes } from "./plans";
import { type PrecedentDeps, registerPrecedentRoutes } from "./precedents";
import { type ProblemDeps, registerProblemRoutes } from "./problems";
import { type RehearsalOperatorDeps, registerRehearsalOperatorRoutes } from "./rehearsal-operator";
import { type RehearsalTokenDeps, registerRehearsalTokenRoute } from "./rehearsal-tokens";
import { type RehearseDeps, registerRehearseRoutes } from "./rehearse";
import { registerRepairRoute } from "./repair";
import { type RunDeps, registerRunRoutes } from "./runs";
import { registerTenantTokenRoute, type TenantTokenDeps } from "./tenant-tokens";

const webDist = fileURLToPath(new URL("../../web/dist/", import.meta.url));

/**
 * HTTP commands store intent and return IDs; long-running work happens in the workers.
 * Clerk auth and the plan/approval/apply routes land here (owner: C).
 */
export function buildApp(
  deps: {
    apply?: ApplyDeps;
    plans?: PlanDeps;
    approvals?: ApprovalDeps;
    runs?: RunDeps;
    /** Live demo (#330): the signed-in org's company overview. */
    company?: CompanyDeps;
    rehearse?: RehearseDeps;
    /** Live demo (#331): create a problem. Absent: the route answers 404 and the UI hides it. */
    problems?: ProblemDeps;
    /** T2.19: request and read an execution rehearsal of a stored plan. */
    executionRehearsals?: ExecutionRehearsalDeps;
    precedents?: PrecedentDeps;
    /** mTLS client for IAM. Without it a person cannot be verified. */
    iam?: IamClient;
    tenantTokens?: TenantTokenDeps;
    /** T1.23: the rehearsal worker's minter, once rehearsals are provisioned here (T3.13). */
    rehearsalTokens?: RehearsalTokenDeps;
    /** T3.16: provision and reset a rehearsal's tenants for the rehearsal worker. */
    rehearsalOperator?: RehearsalOperatorDeps;
    webRoot?: string | null;
  } = {},
) {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });

  app.get(
    "/api/health",
    async (): Promise<HealthResponse> => ({
      ok: true,
      mode: "core",
      contractsVersion: CONTRACTS_VERSION,
    }),
  );
  registerMeRoute(app, deps.iam);
  registerMemberRoutes(app, deps.iam);

  // Command routes need Postgres; health stays available without it (core mode with no DB).
  // Without it they say "unavailable", not 404, so clients don't mistake an outage for a missing plan.
  const unavailable = async (_req: unknown, reply: FastifyReply) =>
    reply.code(503).send({ error: "database_unavailable" });
  if (deps.apply) {
    registerApplyRoute(app, deps.apply);
    registerCancelRoute(app, deps.apply);
  } else {
    app.post("/api/plans/:id/apply", unavailable);
    app.post("/api/runs/:id/cancel", unavailable);
  }
  if (deps.plans) registerPlanRoutes(app, deps.plans);
  else {
    app.get("/api/plans", unavailable);
    app.get("/api/plans/:id", unavailable);
    app.post("/api/plans/:id/revisions", unavailable);
  }
  if (deps.approvals) registerApprovalRoutes(app, deps.approvals);
  else {
    app.get("/api/plans/:id/approvals", unavailable);
    app.post("/api/plans/:id/approvals", unavailable);
    app.post("/api/plans/:id/approvals/:grantId/revoke", unavailable);
  }
  if (deps.company) registerCompanyRoutes(app, deps.company);
  else app.get("/api/company", unavailable);
  if (deps.runs) {
    registerRunRoutes(app, deps.runs);
    registerAuditRoute(app, deps.runs);
  } else {
    app.get("/api/runs/:id/events", unavailable);
    app.get("/api/runs/:id/audit", unavailable);
    app.get("/api/plans/:id/runs", unavailable);
  }

  if (deps.precedents) registerPrecedentRoutes(app, deps.precedents);
  else {
    app.post("/api/runs/:id/precedents", unavailable);
    app.post("/api/runs/:id/precedents/similar", unavailable);
    app.post("/api/precedents/:id/withdraw", unavailable);
    app.get("/api/precedents", unavailable);
  }

  if (deps.rehearse) {
    registerRehearseRoutes(app, deps.rehearse);
    registerIncidentRoutes(app, deps.rehearse);
    registerRepairRoute(app, deps.rehearse);
  } else {
    app.post("/api/incidents/:id/rehearse", unavailable);
    app.post("/api/plans/:id/repair", unavailable);
    app.get("/api/rehearsals/:id", unavailable);
    app.post("/api/incidents", unavailable);
    app.get("/api/incidents", unavailable);
  }
  if (deps.problems) registerProblemRoutes(app, deps.problems);

  if (deps.executionRehearsals) registerExecutionRehearsalRoutes(app, deps.executionRehearsals);
  else {
    app.get("/api/plans/:id/execution-rehearsals", unavailable);
    app.post("/api/plans/:id/execution-rehearsals", unavailable);
    app.get("/api/execution-rehearsals/:id/report", unavailable);
    app.post("/api/execution-rehearsals/:id/cancel", unavailable);
  }

  // Only an API that holds ERA_ADMIN_TOKEN mints tenant tokens for the workers.
  if (deps.tenantTokens) registerTenantTokenRoute(app, deps.tenantTokens);
  if (deps.rehearsalTokens) registerRehearsalTokenRoute(app, deps.rehearsalTokens);
  if (deps.rehearsalOperator) registerRehearsalOperatorRoutes(app, deps.rehearsalOperator);

  // Serve the built web app from the same origin in production.
  const root = deps.webRoot === undefined ? webDist : deps.webRoot;
  if (root && existsSync(root)) {
    const hashedAssets = resolve(root, "assets") + sep;
    app.register(fastifyStatic, {
      root,
      // The web build writes a .br and a .gz beside each text file (apps/web/precompress.ts).
      preCompressed: true,
      setHeaders: (reply, path) => {
        // Vite puts a content hash in every name under assets/, so those never change. Everything
        // else keeps its name across deploys and is checked on every load. `path` is the file sent.
        const hashed = path.startsWith(hashedAssets);
        reply.header("cache-control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const path = new URL(req.url, "http://localhost").pathname;
      const navigation =
        (req.method === "GET" || req.method === "HEAD") &&
        req.headers.accept?.includes("text/html") &&
        !/^\/(api|internal)(\/|$)/.test(path);
      // An asset missing during a deploy can exist a moment later; no cache may remember the 404.
      if (!navigation && path.startsWith("/assets/")) reply.header("cache-control", "no-store");
      return navigation
        ? reply.sendFile("index.html")
        : reply.code(404).send({ error: "not_found" });
    });
  }

  return app;
}
