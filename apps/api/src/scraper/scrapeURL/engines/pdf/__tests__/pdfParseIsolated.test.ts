import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const MODULE_PATH = path.join(__dirname, "..", "pdfParseIsolated.ts");

// The worker's output would go to the output of the process that starts it, so
// the module runs in a process of its own.
const RUNNER = `
process.once("message", async ({ modulePath, bytes }) => {
  const { runPdfParseIsolated } = require(modulePath);
  const input = Uint8Array.from(Buffer.from(bytes, "base64"));
  process.send(await runPdfParseIsolated(input, { max: 10 }));
  process.disconnect();
});
`;

const parsedSchema = z.object({ text: z.string(), numpages: z.number() });

/** A one-page PDF with `content` as its text stream. ASCII only. */
function makePdf(content: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Parses `pdf` in a new process and returns the result and all it printed. */
async function parseInOwnProcess(pdf: Buffer, nodeArgs: Array<string> = []) {
  const child = spawn(
    process.execPath,
    [...nodeArgs, "--import", "tsx", "--eval", RUNNER],
    // NODE_OPTIONS belongs to the test runner, not to this process.
    {
      env: { ...process.env, NODE_OPTIONS: "" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  let result: unknown;
  child.stdout?.on("data", chunk => (output += String(chunk)));
  child.stderr?.on("data", chunk => (output += String(chunk)));
  child.once("message", message => (result = message));
  child.send({ modulePath: MODULE_PATH, bytes: pdf.toString("base64") });
  await once(child, "close");
  return { output, result };
}

describe("runPdfParseIsolated", () => {
  it("keeps the worker's output out of the output of the process", async () => {
    const plain = await parseInOwnProcess(
      makePdf("BT /F1 12 Tf 72 720 Td (Hello page) Tj ET"),
    );
    const withStrayWord = await parseInOwnProcess(
      makePdf("BT /F1 12 Tf 72 720 Td strayword (Hello page) Tj ET"),
    );

    expect(plain.output).toBe("");
    expect(withStrayWord.output).toBe("");
    expect(parsedSchema.parse(plain.result).text.trim()).toBe("Hello page");
    expect(withStrayWord.result).toEqual(plain.result);
  });

  it("keeps the worker's error output out of the output of the process", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pdf-worker-"));
    try {
      // Node loads this in the worker too, before the worker's own code.
      const preload = path.join(dir, "preload.cjs");
      await writeFile(
        preload,
        `if (!require("node:worker_threads").isMainThread) console.error("strayword");`,
      );
      const { output, result } = await parseInOwnProcess(
        makePdf("BT /F1 12 Tf 72 720 Td (Hello page) Tj ET"),
        ["--require", preload],
      );

      expect(output).toBe("");
      expect(parsedSchema.parse(result).text.trim()).toBe("Hello page");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
