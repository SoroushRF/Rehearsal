import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REHEARSAL_WORKER_FORBIDDEN } from "@rehearsal/providers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// Deployment files are executable Node modules used by Render itself.
// @ts-expect-error deployment module is plain JavaScript
import { blueprint } from "../../../infra/render/blueprint.mjs";
// @ts-expect-error deployment module is plain JavaScript
import { bundle } from "../../../infra/render/bundle.mjs";
// @ts-expect-error deployment module is plain JavaScript
import { bundleFile, bundleProblem, entryArgs, stampFile } from "../../../infra/render/start.mjs";
import { EXECUTOR_FORBIDDEN } from "../../executor-worker/src/credentials";
import { type DevCerts, generateDevCerts } from "../../iam/src/dev-certs";
import { PLANNER_FORBIDDEN } from "../../planner-worker/src/credentials";
import { REHEARSAL_WORKER_MEMORY_FORBIDDEN } from "../../rehearsal-worker/src/worker";

const root = resolve(import.meta.dirname, "../../..");
const ROLES = ["api", "iam", "planner", "executor", "rehearsal"] as const;
type Role = (typeof ROLES)[number];
const CANARY = "build-time-canary-3f1c";
const built = {} as Record<Role, { outfile: string; inputs: string[]; code: string }>;
const running: ChildProcess[] = [];
// Everything this file writes: its own bundles and throwaway certificates, never a service's `dist`,
// so two runs can't disturb each other or a real bundle. It is inside the repository because a
// bundle finds the source tree by relative path, which Windows can't do across drives.
let work: string;
let certs: DevCerts;
const dirOf = (role: Role) => join(work, role);

/** Starts a role the way start.mjs does, with exactly this environment. */
function run(role: Role, env: NodeJS.ProcessEnv) {
  const args: string[] = entryArgs(role, dirOf(role));
  expect(args[0]).toBe("--enable-source-maps"); // the bundle, not the source
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  running.push(child);
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      log += chunk.toString();
    });
  }
  const exit = new Promise<{ code: number | null; log: string }>((done) => {
    child.on("close", (code) => done({ code, log }));
  });
  const says = (text: RegExp) =>
    new Promise<RegExpMatchArray>((done, fail) => {
      const look = () => {
        const found = log.match(text);
        if (found) done(found);
      };
      child.stdout.on("data", look);
      child.on("close", () => fail(new Error(log)));
      look();
    });
  return { child, exit, says };
}

beforeAll(async () => {
  work = mkdtempSync(join(root, "node_modules/.render-bundle-"));
  certs = generateDevCerts(join(work, "certs"));
  // Whatever a build environment holds must not end up in a bundle.
  const held = ["ERA_ADMIN_TOKEN", "DATABASE_URL", "CLERK_SECRET_KEY", "PLANNER_MODEL", "NODE_ENV"];
  const before = held.map((key) => [key, process.env[key]] as const);
  for (const key of held) process.env[key] = CANARY;
  try {
    for (const role of ROLES) {
      const { outfile, inputs } = await bundle(role, dirOf(role));
      built[role] = { outfile, inputs, code: readFileSync(outfile, "utf8") };
    }
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 120_000);

afterEach(() => {
  for (const child of running.splice(0)) child.kill("SIGKILL");
});
// Runs after a failed setup too. A process that was just killed can hold its files for a moment.
afterAll(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

describe("service bundles", () => {
  it("are built by every service's build command, for its own role", () => {
    for (const role of ROLES) {
      const service = (
        blueprint.services as { startCommand?: string; buildCommand?: string }[]
      ).find((s) => s.startCommand === `node infra/render/start.mjs ${role}`);
      expect(service?.buildCommand).toMatch(
        new RegExp(` && node infra/render/bundle.mjs ${role}$`),
      );
    }
  });

  it("hold no environment value from the build", () => {
    for (const role of ROLES) {
      expect(built[role].code.includes(CANARY)).toBe(false);
      expect(built[role].code).toContain("process.env.");
    }
  });

  it("carry a model client in the planner only, and no database client there", () => {
    const has = (role: Role, part: RegExp) => built[role].inputs.some((path) => part.test(path));
    const model = /@google\/genai|@anthropic-ai|google-auth-library|openai/;
    expect(ROLES.filter((role) => has(role, model))).toEqual(["planner"]);
    expect(
      has("planner", /packages\/db\/|\/node_modules\/pg(-boss)?\/|apps\/executor-worker/),
    ).toBe(false);
    expect(has("executor", /packages\/(planner|memory)\/|apps\/planner-worker/)).toBe(false);
    expect(has("rehearsal", /packages\/(planner|memory)\/|apps\/planner-worker/)).toBe(false);
  });

  it("keep every source file's own location, so files beside it are still found", () => {
    const base = /new URL\("([^"]+\.ts)", import\.meta\.url\)/g;
    for (const role of ROLES) {
      const { code, outfile } = built[role];
      for (const [, path = ""] of code.matchAll(base)) {
        expect(existsSync(new URL(path, pathToFileURL(outfile)))).toBe(true);
      }
    }
    const located = (role: Role) =>
      [...built[role].code.matchAll(base)].map(([, path = ""]) =>
        resolve(dirname(built[role].outfile), path)
          .slice(root.length + 1)
          .replaceAll("\\", "/"),
      );
    // Migrations, the web build, IAM's rule files and the demo cohort.
    expect(located("api")).toEqual(
      expect.arrayContaining([
        "packages/db/src/index.ts",
        "apps/api/src/app.ts",
        "packages/testkit/src/incident.ts",
      ]),
    );
    expect(located("iam")).toContain("apps/iam/src/main.ts");
  });
});

describe("a missing, stale or damaged bundle", () => {
  const source = ["--import", "tsx", "apps/iam/src/main.ts"];
  const refused = (dir: string, problem: string) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(entryArgs("iam", dir)).toEqual(source);
      expect(said.mock.calls.flat().join()).toContain(`iam: ${problem}, starting from source`);
    } finally {
      said.mockRestore();
    }
  };
  const copy = (name: string) => {
    const dir = join(work, name);
    cpSync(dirOf("iam"), dir, { recursive: true });
    expect(bundleProblem(dir)).toBeUndefined();
    return dir;
  };

  it("never runs when it was built from other source: the checked-out source does", () => {
    const dir = copy("stale");
    const stamp = stampFile(dir);
    const good = readFileSync(stamp, "utf8");
    const parsed = JSON.parse(good);
    // As if one of the files had other contents when this was built, then as if one had gone.
    writeFileSync(stamp, JSON.stringify({ ...parsed, source: "0".repeat(64) }));
    refused(dir, "stale bundle");
    writeFileSync(stamp, JSON.stringify({ ...parsed, files: [...parsed.files, "gone.ts"] }));
    refused(dir, "stale bundle");
    writeFileSync(stamp, good.slice(0, 40));
    refused(dir, "stale bundle");
    rmSync(stamp);
    refused(dir, "no bundle");
  });

  it("never runs when the file is not the one that was built, though its stamp is intact", () => {
    const dir = copy("damaged");
    const file = bundleFile(dir);
    const good = readFileSync(file);
    for (const damaged of [
      good.subarray(0, good.length >> 1),
      Buffer.alloc(0),
      Buffer.concat([good, Buffer.from(" ")]),
    ]) {
      writeFileSync(file, damaged);
      refused(dir, "damaged bundle");
    }
    rmSync(file);
    refused(dir, "no bundle");
    writeFileSync(file, good);
    expect(bundleProblem(dir)).toBeUndefined();
  });

  it("is judged on every file of ours it was built from, the lockfile and package manifests", () => {
    const { files } = JSON.parse(readFileSync(stampFile(dirOf("executor")), "utf8"));
    expect(files).toEqual(
      expect.arrayContaining([
        "apps/executor-worker/src/credentials.ts",
        "apps/executor-worker/package.json",
        "packages/core/package.json",
        "scenarios/billing/policy.v3.json",
        "pnpm-lock.yaml",
        "infra/render/bundle.mjs",
      ]),
    );
  });
});

describe("startup checks in the bundle", () => {
  const all = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, "leaked"]));
  const executorCerts = () => ({
    IAM_CLIENT_CERT: certs.executorCert,
    IAM_CLIENT_KEY: certs.executorKey,
    IAM_CLIENT_CA: certs.ca,
  });

  it("the planner refuses every credential it must not hold", async () => {
    const { code, log } = await run("planner", all(PLANNER_FORBIDDEN)).exit;
    expect(code).toBe(1);
    expect(log).toContain(`planner-worker must not receive: ${PLANNER_FORBIDDEN.join(", ")}`);
  }, 30_000);

  it("the executor refuses every credential it must not hold", async () => {
    const env = { ...all(EXECUTOR_FORBIDDEN), ...executorCerts() };
    const { code, log } = await run("executor", env).exit;
    expect(code).toBe(1);
    expect(log).toContain(`executor-worker must not receive: ${EXECUTOR_FORBIDDEN.join(", ")}`);
  }, 30_000);

  it("the rehearsal worker refuses every credential it must not hold", async () => {
    const forbidden = [...REHEARSAL_WORKER_FORBIDDEN, ...REHEARSAL_WORKER_MEMORY_FORBIDDEN];
    const { code, log } = await run("rehearsal", all(forbidden)).exit;
    expect(code).toBe(1);
    for (const key of forbidden) expect(log).toContain(`must not hold ${key}`);
  }, 30_000);

  it("each refuses one leaked credential, and names only that one", async () => {
    for (const [role, key, env] of [
      ["planner", "ERA_STRIPE_OPERATIONAL_URL", {}],
      ["planner", "ERA_ADMIN_TOKEN", {}],
      ["executor", "GOOGLE_APPLICATION_CREDENTIALS", executorCerts()],
      ["executor", "ANTHROPIC_API_KEY", executorCerts()],
    ] as const) {
      const { code, log } = await run(role, { ...env, [key]: "leaked" }).exit;
      expect(code).toBe(1);
      expect(log.trim()).toBe(`${role}-worker must not receive: ${key}`);
    }
  }, 60_000);

  it("the API, IAM and the executor refuse to start without their certificates", async () => {
    for (const [role, key] of [
      ["api", "IAM_CLIENT_CERT"],
      ["iam", "IAM_TLS_CERT"],
      ["executor", "IAM_CLIENT_CERT"],
    ] as const) {
      const { code, log } = await run(role, {}).exit;
      expect(code).toBe(1);
      expect(log).toContain(key);
    }
  }, 60_000);

  it("a crash names the TypeScript file and line", async () => {
    const { code, log } = await run("planner", {
      REHEARSAL_API_URL: "http://127.0.0.1:9",
      PLANNER_WORKER_SECRET: "s",
      GOOGLE_CLOUD_PROJECT: "p",
      ERA_STRIPE_PLANNING_URL: "http://127.0.0.1:9",
      ERA_ZENDESK_PLANNING_URL: "not a url",
    }).exit;
    expect(code).toBe(1);
    expect(log.replaceAll("\\", "/")).toMatch(/packages\/providers\/src\/[\w-]+\.ts:\d+:\d+/);
    expect(log.replaceAll("\\", "/")).toMatch(/apps\/planner-worker\/src\/main\.ts:\d+:\d+/);
  }, 30_000);
});

describe("services started from the bundle", () => {
  it("IAM listens with the checked-in rule files", async () => {
    const [line] = await run("iam", {
      IAM_PORT: "0",
      IAM_TLS_CERT: certs.serverCert,
      IAM_TLS_KEY: certs.serverKey,
      IAM_TLS_CLIENT_CA: certs.ca,
    }).says(/iam listening .*\((\d+) rule files?\)/);
    expect(line).not.toContain("(0 ");
  }, 30_000);

  it("the API serves health, and SIGTERM stops it cleanly", async () => {
    const api = run("api", {
      API_PORT: "0",
      IAM_URL: "https://127.0.0.1:9",
      IAM_CLIENT_CERT: certs.apiCert,
      IAM_CLIENT_KEY: certs.apiKey,
      IAM_CLIENT_CA: certs.ca,
    });
    const [, port] = await api.says(/listening at http:\/\/127\.0\.0\.1:(\d+)/);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(await health.json()).toMatchObject({ ok: true });
    // Windows has no SIGTERM: kill() ends the process there without asking it.
    if (process.platform === "win32") return;
    api.child.kill("SIGTERM");
    expect((await api.exit).code).toBe(0);
  }, 30_000);
});
