#!/usr/bin/env tsx
/**
 * Convert DOCX/PPTX bundle files to PDF with LibreOffice.
 *
 * Usage:
 *   pnpm exec tsx scripts/convert-office.ts <file-or-directory> [...]
 *   pnpm exec tsx scripts/convert-office.ts --out /tmp/pdf deck.pptx
 *
 * The PDF is written beside the source by default. This is an ingestion/build
 * utility, not a request-path converter: Vercel cannot run LibreOffice, while
 * the VPS/ingest host can. Declare the generated PDF in the bundle manifest
 * before publishing.
 */
import { execFile } from "node:child_process";
import { access, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const OFFICE_EXT = /\.(docx|pptx)$/i;
const converter = process.env.OFFICE_CONVERTER?.trim() || "soffice";

type Args = { outDir: string | null; inputs: string[] };

function parseArgs(argv: string[]): Args {
  let outDir: string | null = null;
  const inputs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--out") {
      const value = argv[index + 1];
      if (!value) throw new Error("--out needs a directory");
      outDir = path.resolve(value);
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: convert-office.ts [--out DIR] <file-or-directory>...");
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      inputs.push(path.resolve(arg));
    }
  }
  if (inputs.length === 0) throw new Error("Pass at least one DOCX/PPTX file or directory.");
  return { outDir, inputs };
}

async function collect(input: string): Promise<string[]> {
  const info = await stat(input);
  if (info.isFile()) return OFFICE_EXT.test(input) ? [input] : [];
  const entries = await readdir(input, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => collect(path.join(input, entry.name))),
  );
  return nested.flat();
}

async function ensureConverter(): Promise<void> {
  try {
    await access(converter);
  } catch {
    // A command name may resolve through PATH; access() would be wrong for it.
    if (!path.isAbsolute(converter)) return;
    throw new Error(`Office converter not found: ${converter}`);
  }
}

async function main(): Promise<void> {
  const { outDir, inputs } = parseArgs(process.argv.slice(2));
  await ensureConverter();
  const files = (await Promise.all(inputs.map(collect))).flat().sort();
  if (files.length === 0) throw new Error("No DOCX/PPTX files found.");
  for (const file of files) {
    const target = outDir ?? path.dirname(file);
    await mkdir(target, { recursive: true });
    console.log(`[office] ${file} -> ${target}`);
    await execFileAsync(
      converter,
      ["--headless", "--convert-to", "pdf", "--outdir", target, file],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
  }
  console.log(`[office] converted ${files.length} file(s)`);
}

main().catch((error: unknown) => {
  console.error("[office] FAIL", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
