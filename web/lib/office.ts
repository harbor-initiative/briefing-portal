import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createHash } from "node:crypto";

const execFileAsync = promisify(execFile);
const OFFICE = /\.(docx|pptx)$/i;

/**
 * Best-effort LibreOffice conversion for bundle assets.
 *
 * The VPS/ingest host can install LibreOffice; Vercel cannot. When no converter
 * is configured/available the original upload proceeds unchanged. When a
 * converter is available, a failed conversion is a request failure rather than
 * a silently missing derivative.
 */
export type OfficeDerivative = {
  path: string;
  data: Uint8Array;
  contentType: "application/pdf";
  sha256: string;
};

function converter(): string {
  return process.env.OFFICE_CONVERTER?.trim() || "soffice";
}

async function available(): Promise<boolean> {
  try {
    await execFileAsync(converter(), ["--version"], {
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

export function isOfficePath(bundlePath: string): boolean {
  return OFFICE.test(bundlePath);
}

export async function officeDerivative(
  bundlePath: string,
  data: Uint8Array,
): Promise<OfficeDerivative | null> {
  if (!isOfficePath(bundlePath) || !(await available())) return null;

  const dir = await mkdtemp(path.join(tmpdir(), "brief-office-"));
  const input = path.join(dir, path.basename(bundlePath));
  const output = path.join(
    dir,
    `${path.basename(bundlePath).replace(OFFICE, "")}.pdf`,
  );
  try {
    await writeFile(input, data);
    await execFileAsync(
      converter(),
      ["--headless", "--convert-to", "pdf", "--outdir", dir, input],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const pdf = await readFile(output);
    return {
      path: path.posix.join(
        path.posix.dirname(bundlePath) === "." ? "" : path.posix.dirname(bundlePath),
        path.basename(output),
      ),
      data: new Uint8Array(pdf),
      contentType: "application/pdf",
      sha256: createHash("sha256").update(pdf).digest("hex"),
    };
  } catch {
    throw new Error("The DOCX/PPTX file could not be converted to PDF.");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
