import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Render service references provide hostnames, not interpolated URLs. Materialize only the
// current role's certificate/key. No shared env group or inherited operator .env is loaded.
export function deploymentEnv(role, source = process.env, writeSecret) {
  const env = { ...source };
  for (const [key, host] of Object.entries(source)) {
    if (/^ERA_(STRIPE|ZENDESK|SLACK)_(PLANNING|OPERATIONAL|REHEARSAL)_HOST$/.test(key) && host) {
      env[key.replace(/_HOST$/, "_URL")] = `http://${host}:8080`;
      delete env[key];
    }
  }
  if (env.REHEARSAL_API_HOST) {
    env.REHEARSAL_API_URL = `http://${env.REHEARSAL_API_HOST}:10000`;
    delete env.REHEARSAL_API_HOST;
  }
  if (env.REHEARSAL_IAM_HOST) {
    env.IAM_URL = `https://${env.REHEARSAL_IAM_HOST}:3443`;
    delete env.REHEARSAL_IAM_HOST;
  }
  if (["api", "executor", "iam"].includes(role)) {
    const name = role === "iam" ? "SERVER" : role.toUpperCase();
    const pairs =
      role === "iam"
        ? [
            ["IAM_TLS_CERT", `DEPLOY_${name}_CERT_PEM`],
            ["IAM_TLS_KEY", `DEPLOY_${name}_KEY_PEM`],
            ["IAM_TLS_CLIENT_CA", "DEPLOY_IAM_CA_PEM"],
          ]
        : [
            ["IAM_CLIENT_CERT", `DEPLOY_${name}_CERT_PEM`],
            ["IAM_CLIENT_KEY", `DEPLOY_${name}_KEY_PEM`],
            ["IAM_CLIENT_CA", "DEPLOY_IAM_CA_PEM"],
          ];
    for (const [target, key] of pairs) {
      if (!env[key]) throw new Error(`missing ${key}`);
      env[target] = writeSecret(target, env[key]);
      delete env[key];
    }
  }
  if (role === "planner") {
    if (!env.DEPLOY_GOOGLE_CREDENTIALS_JSON)
      throw new Error("missing dedicated Google service account");
    const account = JSON.parse(env.DEPLOY_GOOGLE_CREDENTIALS_JSON);
    if (account.type !== "service_account")
      throw new Error("only a dedicated service account is accepted");
    env.GOOGLE_APPLICATION_CREDENTIALS = writeSecret(
      "google.json",
      env.DEPLOY_GOOGLE_CREDENTIALS_JSON,
    );
    delete env.DEPLOY_GOOGLE_CREDENTIALS_JSON;
  }
  if (env.RENDER_GIT_COMMIT) env.GIT_COMMIT = env.RENDER_GIT_COMMIT;
  return env;
}

export const packages = {
  api: "api",
  iam: "iam",
  planner: "planner-worker",
  executor: "executor-worker",
  rehearsal: "rehearsal-worker",
};
export function materializeEnv(role, source = process.env) {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-secrets-"));
  return deploymentEnv(role, source, (name, contents) => {
    const path = join(dir, name);
    writeFileSync(path, contents, { mode: 0o600 });
    return path;
  });
}

const root = fileURLToPath(new URL("../../", import.meta.url));
/** Where a service's bundle lives: beside `src`, ignored by git and Biome. */
export const bundleDir = (role) => join(root, "apps", packages[role], "dist");
export const bundleFile = (dir) => join(dir, "main.mjs");
export const stampFile = (dir) => join(dir, "main.stamp.json");
export const digest = (contents) => createHash("sha256").update(contents).digest("hex");

/** One hash over the names and contents of the repository files a bundle was built from. */
export function sourceHash(files) {
  const hash = createHash("sha256");
  for (const file of files) {
    const contents = readFileSync(join(root, file));
    hash.update(`${file}\0${contents.length}\0`).update(contents);
  }
  return hash.digest("hex");
}

/** Why the bundle must not run: absent, built from other source than this, or not what was built. */
export function bundleProblem(dir) {
  if (!existsSync(bundleFile(dir)) || !existsSync(stampFile(dir))) return "no bundle";
  try {
    const { bundle, source, files } = JSON.parse(readFileSync(stampFile(dir), "utf8"));
    if (sourceHash(files) !== source) return "stale bundle";
    // A truncated or empty file can still be valid JavaScript that exits 0 having started nothing.
    return digest(readFileSync(bundleFile(dir))) === bundle ? undefined : "damaged bundle";
  } catch {
    return "stale bundle"; // an unreadable stamp, or a source file that is gone
  }
}

/**
 * The bundle the build command made, or the checked-out source through tsx when there is no bundle
 * of exactly that source. Either way the code that runs is the deployed commit's; the source only
 * starts slower, and says so.
 */
export function entryArgs(role, dir = bundleDir(role)) {
  const problem = bundleProblem(dir);
  if (!problem) return ["--enable-source-maps", bundleFile(dir)];
  console.error(
    `${role}: ${problem}, starting from source (slow). The build command must run: node infra/render/bundle.mjs ${role}`,
  );
  return ["--import", "tsx", `apps/${packages[role]}/src/main.ts`];
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/infra/render/start.mjs")) {
  const role = process.argv[2];
  if (!Object.hasOwn(packages, role))
    throw new Error("expected api, iam, planner, executor or rehearsal");
  const env = materializeEnv(role);
  const child = spawn(process.execPath, entryArgs(role), { env, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
}
