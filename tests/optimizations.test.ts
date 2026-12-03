import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config/loader.ts";
import { HunkContextCollector } from "../src/diff/context.ts";
import { inferNewSide, RevisionFileReader } from "../src/diff/revision.ts";
import { BudgetExceededError, BudgetTracker } from "../src/llm/budget.ts";
import { mapWithConcurrency } from "../src/llm/concurrency.ts";
import { createLLMClient, MockLLMClient } from "../src/llm/providers.ts";
import type { LLMClient, LLMRequest, LLMResponse } from "../src/llm/types.ts";
import { explainLedger } from "../src/pipeline/explainer.ts";
import { buildInitialLedger } from "../src/pipeline/ledger.ts";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

/** One single-hunk file diff per file, so N files → N hunks (10 per explainer batch). */
function multiFileDiff(n: number): string {
  let out = "";
  for (let i = 0; i < n; i += 1) {
    out += `diff --git a/src/f${i}.ts b/src/f${i}.ts
--- a/src/f${i}.ts
+++ b/src/f${i}.ts
@@ -1,2 +1,3 @@
 export function f${i}(a: number) {
+  const scaled${i} = a * ${i + 2};
   return a;
`;
  }
  return out;
}

const mockConfig = { ...DEFAULT_CONFIG, provider: "mock" as const, model: "mock" };

describe("mapWithConcurrency", () => {
  it("bounds in-flight calls, preserves order, and drains callbacks in order", async () => {
    let inFlight = 0;
    let peak = 0;
    const drained: number[] = [];
    const results = await mapWithConcurrency(
      [30, 5, 20, 1, 10, 2],
      3,
      async (ms, i) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, ms));
        inFlight -= 1;
        if (i === 3) throw new Error("boom");
        return i * 10;
      },
      (_r, i) => drained.push(i),
    );
    expect(peak).toBe(3);
    expect(drained).toEqual([0, 1, 2, 3, 4, 5]);
    expect(results.map((r) => (r.ok ? r.value : "err"))).toEqual([0, 10, 20, "err", 40, 50]);
  });
});

describe("BudgetTracker.guardedCall", () => {
  it("reserves in-flight cost so parallel calls cannot jointly overshoot the cap", async () => {
    // claude-sonnet pricing: 1000 output tokens ≈ $0.015 per call; cap allows 2 calls
    const budget = new BudgetTracker("anthropic", "claude-sonnet-x", 0.035);
    const call = () =>
      budget.guardedCall("claude-sonnet-x", "", 1000, async (): Promise<LLMResponse> => {
        await new Promise((r) => setTimeout(r, 5));
        return {
          text: "{}",
          model: "claude-sonnet-x",
          provider: "anthropic",
          usage: { inputTokens: 0, outputTokens: 1000, cachedInputTokens: 0 },
        };
      });
    const settled = await Promise.allSettled([call(), call(), call(), call()]);
    const ok = settled.filter((s) => s.status === "fulfilled").length;
    expect(ok).toBe(2);
    expect(
      settled.some(
        (s) => s.status === "rejected" && s.reason instanceof BudgetExceededError,
      ),
    ).toBe(true);
    expect(budget.getSummary().estimated_usd).toBeLessThanOrEqual(0.035);
  });
});

describe("explainLedger concurrency, failure isolation & cached groups", () => {
  function countingClient(
    opts: { failBatchContaining?: string; delayMs?: number } = {},
  ): LLMClient & { calls: number; peak: number } {
    const mock = new MockLLMClient("mock");
    let inFlight = 0;
    const client = {
      provider: mock.provider,
      model: mock.model,
      calls: 0,
      peak: 0,
      async complete(req: LLMRequest) {
        client.calls += 1;
        inFlight += 1;
        client.peak = Math.max(client.peak, inFlight);
        try {
          await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
          const text = req.messages.map((m) => m.content).join("\n");
          if (opts.failBatchContaining && text.includes(opts.failBatchContaining)) {
            throw new Error("upstream 500: overloaded");
          }
          return await mock.complete(req);
        } finally {
          inFlight -= 1;
        }
      },
    };
    return client;
  }

  it("runs explainer batches in parallel with deterministic output", async () => {
    const cwd = tmp("dg-par-");
    const client = countingClient({ delayMs: 20 });
    const out = await explainLedger(buildInitialLedger(multiFileDiff(35)), {
      cwd,
      config: { ...mockConfig, max_concurrency: 4 },
      clientOverride: client,
      useCache: false,
    });
    expect(client.calls).toBe(4); // 35 hunks → 4 batches
    expect(client.peak).toBeGreaterThan(1);
    expect(out.hunks.every((h) => h.status === "explained")).toBe(true);
    // Same-titled groups from different batches merge into one
    expect(out.groups.filter((g) => g.title === "Substantive changes")).toHaveLength(1);
    expect(out.groups[0]!.hunk_ids).toEqual(out.hunks.map((h) => h.id));
  });

  it("degrades a failing batch to unexplained instead of aborting the run", async () => {
    const cwd = tmp("dg-fail-");
    // src/f12.ts lands in the second batch (hunks 10-19)
    const client = countingClient({ failBatchContaining: "src/f12.ts" });
    const out = await explainLedger(buildInitialLedger(multiFileDiff(25)), {
      cwd,
      config: mockConfig,
      clientOverride: client,
      useCache: false,
    });
    const byPath = new Map(out.hunks.map((h) => [h.path, h]));
    expect(byPath.get("src/f0.ts")!.status).toBe("explained");
    expect(byPath.get("src/f24.ts")!.status).toBe("explained");
    const failed = byPath.get("src/f12.ts")!;
    expect(failed.status).toBe("unexplained");
    expect(failed.why?.text).toContain("Explainer call failed");
    expect(client.calls).toBe(3 + 1); // one retry for the failing batch
  });

  it("throws when every batch fails (misconfiguration stays loud)", async () => {
    const cwd = tmp("dg-allfail-");
    const client = countingClient({ failBatchContaining: "HUNKS_JSON" });
    await expect(
      explainLedger(buildInitialLedger(multiFileDiff(3)), {
        cwd,
        config: mockConfig,
        clientOverride: client,
        useCache: false,
      }),
    ).rejects.toThrow("upstream 500");
  });

  it("keeps cache-hit hunks in their original semantic group", async () => {
    const cwd = tmp("dg-cachegrp-");
    const diff = multiFileDiff(3);
    const client = countingClient();
    await explainLedger(buildInitialLedger(diff), {
      cwd,
      config: mockConfig,
      clientOverride: client,
      useCache: true,
    });
    const second = await explainLedger(buildInitialLedger(diff), {
      cwd,
      config: mockConfig,
      clientOverride: client,
      useCache: true,
    });
    expect(client.calls).toBe(1);
    expect(second.groups.map((g) => g.title)).toEqual(["Substantive changes"]);
    expect(second.groups.some((g) => g.title.startsWith("Remaining unexplained"))).toBe(false);
  });

  it("sends repo rules and intent as cacheable shared context, not per-batch user text", async () => {
    const cwd = tmp("dg-ctx-");
    const seen: LLMRequest[] = [];
    const mock = new MockLLMClient("mock");
    await explainLedger(buildInitialLedger(multiFileDiff(12), { declaredIntent: "Scale inputs" }), {
      cwd,
      config: mockConfig,
      ruleDocs: [{ path: "REVIEW.md", source: "working_tree", content: "Never skip tenant checks." }],
      clientOverride: {
        provider: mock.provider,
        model: mock.model,
        complete: (req) => {
          seen.push(req);
          return mock.complete(req);
        },
      },
      useCache: false,
    });
    expect(seen).toHaveLength(2);
    for (const req of seen) {
      expect(req.systemContext).toContain("Never skip tenant checks.");
      expect(req.systemContext).toContain("Scale inputs");
      expect(req.messages[0]!.content).not.toContain("REPO_RULES");
    }
    expect(seen[0]!.systemContext).toBe(seen[1]!.systemContext!);
  });
});

describe("Anthropic prompt caching", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("puts the cache breakpoint on the shared context and counts cached tokens in totals", async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "{}" }],
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            cache_read_input_tokens: 4000,
            cache_creation_input_tokens: 0,
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const client = createLLMClient({ provider: "anthropic", model: "claude-x", apiKey: "test" });
    const res = await client.complete({
      system: "SYS",
      systemContext: "RULES",
      messages: [{ role: "user", content: "hi" }],
    });
    const system = body.system as Array<{ text: string; cache_control?: unknown }>;
    expect(system.map((b) => b.text)).toEqual(["SYS", "RULES"]);
    expect(system[0]!.cache_control).toBeUndefined();
    expect(system[1]!.cache_control).toEqual({ type: "ephemeral" });
    expect(res.usage.inputTokens).toBe(4100);
    expect(res.usage.cachedInputTokens).toBe(4000);
  });
});

describe("new-side revision reading", () => {
  function setupRepo(): { cwd: string; first: string } {
    const cwd = tmp("dg-rev-");
    git(cwd, "init", "-q");
    writeFileSync(
      path.join(cwd, "svc.ts"),
      "export function alpha() {\n  return 1;\n}\n\nexport function helperCaller() {\n  return alpha();\n}\n",
    );
    writeFileSync(path.join(cwd, "use.ts"), "import { alpha } from './svc';\nalpha();\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-q", "-m", "init");
    writeFileSync(
      path.join(cwd, "svc.ts"),
      "export function alpha() {\n  return 2;\n}\n\nexport function helperCaller() {\n  return alpha();\n}\n",
    );
    git(cwd, "commit", "-q", "-am", "change alpha");
    const first = git(cwd, "rev-parse", "HEAD").trim();
    // Working tree moves on: alpha renamed and shifted down, so worktree line numbers differ
    writeFileSync(
      path.join(cwd, "svc.ts"),
      "// header\n// header\n// header\nexport function renamedGamma() {\n  return 2;\n}\n",
    );
    return { cwd, first };
  }

  it("infers the new side from head_ref and git diff args", () => {
    const { cwd, first } = setupRepo();
    expect(inferNewSide(cwd, { head_ref: first })).toEqual({ kind: "rev", rev: first });
    expect(inferNewSide(cwd, { diff_args: ["show", "abc123"] })).toEqual({ kind: "rev", rev: "abc123" });
    expect(inferNewSide(cwd, { diff_args: ["HEAD~1..HEAD"] })).toEqual({ kind: "rev", rev: "HEAD" });
    expect(inferNewSide(cwd, { diff_args: ["main..."] })).toEqual({ kind: "rev", rev: "HEAD" });
    expect(inferNewSide(cwd, { diff_args: ["HEAD~1", "HEAD"] })).toEqual({ kind: "rev", rev: "HEAD" });
    expect(inferNewSide(cwd, { diff_args: ["--cached"] })).toEqual({ kind: "index" });
    expect(inferNewSide(cwd, { diff_args: ["HEAD"] })).toEqual({ kind: "worktree" });
    expect(inferNewSide(cwd, { diff_args: ["HEAD", "svc.ts"] })).toEqual({ kind: "worktree" });
    expect(inferNewSide(cwd, {})).toEqual({ kind: "worktree" });
  });

  it("derives enclosing symbols from the reviewed commit, not the working tree", () => {
    const { cwd, first } = setupRepo();
    const raw = git(cwd, "diff-tree", "--no-commit-id", "-p", "--no-color", first);
    const ledger = buildInitialLedger(raw, {
      cwd,
      source: { head_ref: first, diff_args: ["show", first] },
    });
    expect(ledger.hunks[0]!.enclosing_symbol).toContain("alpha");
    expect(ledger.hunks[0]!.enclosing_symbol).not.toContain("renamedGamma");
  });

  it("reads files and greps call sites at the revision", () => {
    const { cwd, first } = setupRepo();
    const reader = new RevisionFileReader(cwd, { kind: "rev", rev: first });
    expect(reader.read("svc.ts")).toContain("function alpha()");
    expect(reader.read("missing.ts")).toBeNull();

    const ctx = new HunkContextCollector(cwd, reader).collect({
      id: "h_x",
      path: "svc.ts",
      new_range: [1, 3],
      enclosing_symbol: "function alpha()",
    });
    expect(ctx.call_sites.some((l) => l.startsWith("use.ts:"))).toBe(true);
    expect(ctx.call_sites.every((l) => !l.startsWith(`${first}:`))).toBe(true);
  });
});
