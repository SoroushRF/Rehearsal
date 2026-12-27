import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const TEXT = /\.(js|css|html|json|svg|txt)$/;

/**
 * Writes a .br and a .gz beside each text file of the build. The API sends those as they are
 * (`preCompressed` in apps/api/src/app.ts), so it never compresses while answering a request.
 * `pnpm build` runs it after Vite: `node precompress.ts dist`.
 */
export async function compressDir(dir: string) {
  const files = await readdir(dir, { recursive: true });
  await Promise.all(files.filter((f) => TEXT.test(f)).map((f) => compressFile(join(dir, f))));
}

async function compressFile(path: string) {
  const raw = await readFile(path);
  const params = { [constants.BROTLI_PARAM_SIZE_HINT]: raw.length };
  const [br, gz] = await Promise.all([
    promisify(brotliCompress)(raw, { params }), // quality 11, the default
    promisify(gzip)(raw, { level: 9 }),
  ]);
  // A tiny file can grow; without a variant the API sends the original.
  if (br.length < raw.length) await writeFile(`${path}.br`, br);
  if (gz.length < raw.length) await writeFile(`${path}.gz`, gz);
}

if (import.meta.main) await compressDir(process.argv[2] ?? "dist");
