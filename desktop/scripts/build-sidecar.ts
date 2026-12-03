import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const hostTuple = execFileSync("rustc", ["-vV"], { encoding: "utf8" })
  .split(/\r?\n/)
  .find((l) => l.startsWith("host:"))
  ?.replace("host:", "")
  .trim();

if (!hostTuple) {
  throw new Error("Unable to determine Rust target triple via `rustc -vV`.");
}

const rootDir = path.resolve(import.meta.dirname, "../..");
const binDir = path.resolve(import.meta.dirname, "../src-tauri/binaries");
mkdirSync(binDir, { recursive: true });

const ext = hostTuple.includes("windows") ? ".exe" : "";
const outfile = path.join(binDir, `diffgloss-engine-${hostTuple}${ext}`);
// A single-file binary has no repo checkout next to it, so generate an entry that embeds the
// golden eval cases (for `diffgloss-engine eval`) before loading the CLI. Module evaluation
// follows import order, so the global is set before cli.ts runs main().
const genDir = path.join(rootDir, "desktop", ".sidecar-entry");
mkdirSync(genDir, { recursive: true });
writeFileSync(
  path.join(genDir, "embed-golden-cases.ts"),
  `import cases from "../../evals/golden/cases.json" with { type: "json" };
(globalThis as Record<string, unknown>).__DIFFGLOSS_EMBEDDED_GOLDEN_CASES__ = cases;
`,
);
const entry = path.join(genDir, "entry.ts");
writeFileSync(entry, `import "./embed-golden-cases.ts";\nimport "../../src/cli.ts";\n`);

console.log(`Compiling Diffgloss sidecar for ${hostTuple} -> ${outfile}`);
try {
  execFileSync("bun", ["build", "--compile", entry, "--outfile", outfile], {
    cwd: rootDir,
    stdio: "inherit",
  });
} finally {
  rmSync(genDir, { recursive: true, force: true });
}
console.log("Sidecar build complete.");
