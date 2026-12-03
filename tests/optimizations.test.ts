import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config/loader.ts";
import { HunkContextCollector } from "../src/diff/context.ts";
import {
  defaultGoldenCasesPath,
  getEmbeddedGoldenCases,
  runGoldenEvalSuite,
} from "../src/eval/harness.ts";
import { inferNewSide, RevisionFileReader } from "../src/diff/revision.ts";
import { BudgetExceededError, BudgetTracker, getModelPricing } from "../src/llm/budget.ts";
import { mapWithConcurrency } from "../src/llm/concurrency.ts";
import {
  createLLMClient,
  fetchWithRetry,
  MockLLMClient,
  parseRetryAfterMs,
} from "../src/llm/providers.ts";
import type { LLMClient, LLMRequest, LLMResponse } from "../src/llm/types.ts";
import { HunkResultCache } from "../src/pipeline/cache.ts";
import { explainLedger } from "../src/pipeline/explainer.ts";
import { buildInitialLedger } from "../src/pipeline/ledger.ts";
import { renderClientScript } from "../src/render/report-client.ts";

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

describe("fetchWithRetry", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function scripted(responses: Array<() => Response | Promise<Response>>): { calls: number } {
    const state = { calls: 0 };
    globalThis.fetch = (async () => {
      const next = responses[Math.min(state.calls, responses.length - 1)]!;
      state.calls += 1;
      return next();
    }) as unknown as typeof fetch;
    return state;
  }

  it("honors Retry-After on 429 and returns the eventual success", async () => {
    const state = scripted([
      () => new Response("slow down", { status: 429, headers: { "retry-after": "3" } }),
      () => new Response("ok", { status: 200 }),
    ]);
    const sleeps: number[] = [];
    const res = await fetchWithRetry("https://x", {}, 1000, {
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(res.status).toBe(200);
    expect(state.calls).toBe(2);
    expect(sleeps).toEqual([3000]);
  });

  it("uses jittered exponential backoff without a hint and does not retry 400", async () => {
    const state = scripted([
      () => new Response("", { status: 529 }),
      () => new Response("", { status: 503 }),
      () => new Response("bad", { status: 400 }),
    ]);
    const sleeps: number[] = [];
    const res = await fetchWithRetry("https://x", {}, 1000, {
      sleep: async (ms) => void sleeps.push(ms),
      random: () => 0.5,
    });
    expect(res.status).toBe(400);
    expect(state.calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]); // 0.5 * 1000, 0.5 * 2000
  });

  it("parses HTTP-date and millisecond Retry-After forms", () => {
    const now = Date.parse("2026-12-02T00:00:00Z");
    expect(
      parseRetryAfterMs(new Headers({ "retry-after": "Wed, 02 Dec 2026 00:00:05 GMT" }), now),
    ).toBe(5000);
    expect(parseRetryAfterMs(new Headers({ "retry-after-ms": "250" }))).toBe(250);
    expect(parseRetryAfterMs(new Headers())).toBeUndefined();
  });
});

describe("explainer repair batching & judge cache", () => {
  it("repairs every broken hunk of a batch in a single call", async () => {
    const cwd = tmp("dg-repair-");
    const ledger = buildInitialLedger(multiFileDiff(3));
    const ids = ledger.hunks.map((h) => h.id);
    const prompts: string[] = [];
    const client: LLMClient = {
      provider: "mock",
      model: "mock",
      async complete(req) {
        const text = req.messages[0]!.content;
        prompts.push(text);
        const usage = { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0 };
        if (text.includes("<HUNKS_JSON>")) {
          return {
            text: JSON.stringify({
              hunks: ids.map((id) => ({
                id,
                status: "explained",
                what_text: "Adds a value.",
                citations: [{ path: "nowhere.ts", lines: [999, 999], side: "new" }],
              })),
            }),
            model: "mock",
            provider: "mock",
            usage,
          };
        }
        // Repair: fix only the first two hunks
        const fixed = ledger.hunks.slice(0, 2).map((h) => ({
          id: h.id,
          what_text: "Adds a scaled value.",
          citations: [{ path: h.path, lines: h.new_range, side: "new" }],
        }));
        return { text: JSON.stringify({ hunks: fixed }), model: "mock", provider: "mock", usage };
      },
    };
    const out = await explainLedger(ledger, {
      cwd,
      config: mockConfig,
      clientOverride: client,
      useCache: false,
    });
    expect(prompts).toHaveLength(2); // 1 explain + 1 batched repair (not 3)
    expect(prompts[1]).toContain(ids[2]!);
    expect(out.hunks.slice(0, 2).every((h) => h.status === "explained")).toBe(true);
    expect(out.hunks[2]!.status).toBe("unexplained");
    expect(out.findings?.filter((f) => f.rule_id === "diffgloss/citation-verification-failed"))
      .toHaveLength(1);
  });

  it("caches judge verdicts so repeat runs skip judge calls and keep demotions", async () => {
    const cwd = tmp("dg-judge-");
    const diff = multiFileDiff(2);
    let judgeCalls = 0;
    const failPath = "src/f1.ts";
    const judge: LLMClient = {
      provider: "mock",
      model: "judge-1",
      async complete(req) {
        judgeCalls += 1;
        const verdict = req.messages[0]!.content.includes(failPath) ? "judge_failed" : "judge_passed";
        return {
          text: JSON.stringify({ verdict, note: "n" }),
          model: "judge-1",
          provider: "mock",
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        };
      },
    };
    const run = () =>
      explainLedger(buildInitialLedger(diff), {
        cwd,
        config: mockConfig,
        clientOverride: new MockLLMClient("mock"),
        judgeClientOverride: judge,
        runJudge: true,
        useCache: true,
      });
    const first = await run();
    expect(judgeCalls).toBe(2);
    const second = await run();
    expect(judgeCalls).toBe(2);
    for (const out of [first, second]) {
      const byPath = new Map(out.hunks.map((h) => [h.path, h]));
      expect(byPath.get("src/f0.ts")!.status).toBe("explained");
      expect(byPath.get(failPath)!.status).toBe("unexplained");
      expect(byPath.get(failPath)!.what?.semantic_grounding).toBe("judge_failed");
    }
  });
});

describe("HunkResultCache.prune", () => {
  it("evicts stale entries and the least-recently-used beyond the cap", () => {
    const cwd = tmp("dg-prune-");
    const cache = new HunkResultCache(cwd);
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      cache.set({ cache_key: `k${i}`, hunk_id: `h${i}`, saved_at: "", status: "explained" });
      const file = path.join(cwd, ".diffgloss/cache", `k${i}.json`);
      const t = new Date(now - i * 3_600_000); // k0 newest ... k4 oldest
      utimesSync(file, t, t);
    }
    const old = path.join(cwd, ".diffgloss/cache", "k4.json");
    utimesSync(old, new Date(now - 40 * 86_400_000), new Date(now - 40 * 86_400_000));

    expect(cache.get("k3")).not.toBeNull(); // touch: k3 becomes most recent
    expect(cache.prune({ maxEntries: 2, maxAgeDays: 30, now })).toBe(3);
    expect(readdirSync(path.join(cwd, ".diffgloss/cache")).sort()).toEqual(["k0.json", "k3.json"]);
  });
});

describe("model pricing", () => {
  it("matches current Claude models before family fallbacks", () => {
    expect(getModelPricing("claude-opus-5-5").input).toBe(4);
    expect(getModelPricing("anthropic.claude-opus-5-5").output).toBe(20);
    expect(getModelPricing("claude-opus-4-8").input).toBe(5);
    expect(getModelPricing("claude-opus-4-20250514").input).toBe(15);
    expect(getModelPricing("claude-sonnet-5-5").cachedInput).toBe(0.1);
    expect(getModelPricing("claude-sonnet-4-6").input).toBe(3);
    expect(getModelPricing("claude-haiku-5-5").input).toBe(0.1);
    expect(getModelPricing("claude-fable-5-2").output).toBe(40);
  });

  it("orders OpenAI / Gemini / DeepSeek variants before their base models", () => {
    expect(getModelPricing("gpt-5.4-pro").input).toBe(30);
    expect(getModelPricing("gpt-5.4-mini").input).toBe(0.75);
    expect(getModelPricing("gpt-5.4").input).toBe(2.5);
    expect(getModelPricing("gpt-5-mini").output).toBe(2);
    expect(getModelPricing("gpt-5-2025-08-07").input).toBe(1.25);
    expect(getModelPricing("gpt-4o-mini").input).toBe(0.15);
    expect(getModelPricing("o3-pro").input).toBe(20);
    expect(getModelPricing("gemini-2.5-flash-lite").input).toBe(0.1);
    expect(getModelPricing("gemini-3.1-pro-preview").output).toBe(12);
    expect(getModelPricing("deepseek-flash").output).toBe(1.2);
    // Unknown ids in a known family price high so the budget cap stays safe
    expect(getModelPricing("gpt-5.3").input).toBe(5);
  });
});

describe("HTML report client script", () => {
  it("is syntactically valid JavaScript in both modes", () => {
    for (const live of [true, false]) {
      expect(() => new Function(renderClientScript(live))).not.toThrow();
    }
  });
});

describe("golden eval in standalone builds", () => {
  it("runs from embedded cases when no cases file is on disk", async () => {
    const g = globalThis as Record<string, unknown>;
    const cases = JSON.parse(
      readFileSync(defaultGoldenCasesPath(path.resolve(import.meta.dirname, "..")), "utf8"),
    ) as unknown[];
    expect(getEmbeddedGoldenCases()).toBeUndefined();
    g.__DIFFGLOSS_EMBEDDED_GOLDEN_CASES__ = cases;
    try {
      const embedded = getEmbeddedGoldenCases();
      expect(embedded).toHaveLength(cases.length);
      const report = await runGoldenEvalSuite(embedded!, tmp("dg-eval-"), { limit: 2 });
      expect(report.total_cases).toBe(2);
      expect(report.passed_cases).toBe(2);
    } finally {
      delete g.__DIFFGLOSS_EMBEDDED_GOLDEN_CASES__;
    }
  });
});
