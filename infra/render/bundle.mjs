import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { bundleDir, bundleFile, digest, packages, sourceHash, stampFile } from "./start.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const slashed = (path) => path.replaceAll("\\", "/");

// Each source file keeps its own import.meta location (migrations, web dist, IAM rules) once it is
// part of the bundle. Any other import.meta use stops the build until someone decides what it means.
const ownLocation = {
  name: "own-location",
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, ({ path }) => {
      if (slashed(path).includes("/node_modules/")) return;
      const source = readFileSync(path, "utf8");
      const own = slashed(relative(dirname(b.initialOptions.outfile), path));
      const url = `new URL(${JSON.stringify(own)}, import.meta.url)`;
      const contents = source.replace(/\bimport\.meta\.(\w+)/g, (_, key) => {
        if (key === "url") return `${url}.href`;
        if (key === "filename") return `__fileURLToPath(${url})`;
        if (key === "dirname") return `__dirnameOf(__fileURLToPath(${url}))`;
        throw new Error(`${path}: import.meta.${key} is not supported in a bundle`);
      });
      return { contents, loader: "ts" };
    });
  },
};

// A dependency's code maps to its own file, line 1, not to each token: decoding full maps for all of
// them costs the API about 90 MB and 300 ms at start. Our own files keep exact lines.
const dependencyMap = {
  name: "dependency-map",
  setup(b) {
    // Our own code is all TypeScript, so every JavaScript file here is a dependency.
    b.onLoad({ filter: /\.[cm]?js$/ }, ({ path }) => {
      const map = JSON.stringify({ version: 3, sources: [basename(path)], mappings: "AAAA" });
      const url = `data:application/json;base64,${Buffer.from(map).toString("base64")}`;
      const contents = `${readFileSync(path, "utf8")}\n//# sourceMappingURL=${url}`;
      return { contents, loader: "js" };
    });
  },
};

// Bundles one service and its dependencies into one file, then stamps it with the hashes of what it
// was built from and of the file itself. The stamp is removed first and written last, so a failed
// build leaves no bundle that start.mjs would accept. Nothing from the environment is read here.
export async function bundle(role, dir = bundleDir(role)) {
  const outfile = bundleFile(dir);
  const stamp = stampFile(dir);
  rmSync(stamp, { force: true });
  mkdirSync(dir, { recursive: true });
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [`apps/${packages[role]}/src/main.ts`],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    // As tsx runs the source: class and function names kept, no tsconfig.
    keepNames: true,
    tsconfigRaw: "{}",
    sourcemap: true,
    sourcesContent: false,
    // Optional in pg, not installed.
    external: ["pg-native"],
    metafile: true,
    logLevel: "warning",
    plugins: [ownLocation, dependencyMap],
    // CommonJS dependencies still call require() for Node's built-in modules.
    banner: {
      js: [
        'import { createRequire as __createRequire } from "node:module";',
        'import { dirname as __dirnameOf } from "node:path";',
        'import { fileURLToPath as __fileURLToPath } from "node:url";',
        "const require = __createRequire(import.meta.url);",
      ].join("\n"),
    },
  });
  const inputs = Object.keys(metafile.inputs);
  const own = inputs.filter((path) => !path.includes("node_modules/"));
  const manifests = own
    .filter((path) => /^(apps|packages)\//.test(path))
    .map((path) => `${path.split("/").slice(0, 2).join("/")}/package.json`);
  // The lockfile stands for every dependency.
  const files = [
    ...new Set([...own, ...manifests, "pnpm-lock.yaml", "infra/render/bundle.mjs"]),
  ].sort();
  const hashes = { bundle: digest(readFileSync(outfile)), source: sourceHash(files) };
  writeFileSync(stamp, `${JSON.stringify({ ...hashes, files }, null, 1)}\n`);
  return { outfile, inputs };
}

if (process.argv[1] && slashed(process.argv[1]).endsWith("/infra/render/bundle.mjs")) {
  const role = process.argv[2];
  if (!Object.hasOwn(packages, role))
    throw new Error("expected api, iam, planner, executor or rehearsal");
  await bundle(role);
  console.log(`bundled ${bundleFile(bundleDir(role))}`);
}
