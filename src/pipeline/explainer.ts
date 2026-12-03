import { createHash } from "node:crypto";
import type { LoadedRuleDoc } from "../config/loader.ts";
import { HunkContextCollector } from "../diff/context.ts";
import { createNewSideReader } from "../diff/revision.ts";
import {
  createAuthorCliClient,
  resolvePreferredAuthorCli,
} from "../llm/author-adapter.ts";
import {
  BudgetExceededError,
  BudgetTracker,
  calculateUsageUsd,
  estimateTokens,
} from "../llm/budget.ts";
import { DEFAULT_LLM_CONCURRENCY, mapWithConcurrency } from "../llm/concurrency.ts";
import { createLLMClient, extractJsonFromText } from "../llm/providers.ts";
import type { LLMClient, LLMRequest } from "../llm/types.ts";
import type {
  AttachedFinding,
  Citation,
  ClarifyingQuestion,
  DiffglossConfig,
  ExplanationGroup,
  ExplanationLedger,
  HunkRecord,
  QuestionTrigger,
  RiskLevel,
  WhySource,
} from "../schema/types.ts";
import { computeCoverage, verifyHunkCitations } from "../schema/validate.ts";
import {
  type CachedGroupInfo,
  type CachedHunkEntry,
  type CachedJudgeVerdict as JudgeVerdict,
  computeHunkCacheKey,
  HunkResultCache,
} from "./cache.ts";
import { attachFindingsToHunks } from "./integrity.ts";

const EXPLAINER_SYSTEM_PROMPT = `You are Diffgloss, an evidence-first code change explainer.
Your job is NOT to write flattering prose. Your job is to account for EVERY provided hunk honestly.

Strict rules:
1. Return ONLY valid JSON matching the exact schema requested.
2. Separate WHAT (observable code change in the diff) from WHY (rationale with honest source tier).
3. Every "explained" hunk MUST include at least one exact file:line citation inside that hunk's old_range or new_range.
4. Any code identifier wrapped in backticks in what_text MUST actually appear verbatim in that hunk's patch or header.
5. NEVER invent a rationale. If a hunk removes a safety/validation guard, weakens a test assertion, or has no evidence connecting it to the declared intent, set status="unexplained", why_source="missing", and provide a sharp, verifiable clarifying question with a trigger.
6. Order groups for human comprehension (high-risk tests or data-model/core logic first, call sites next, config last). Every provided hunk_id MUST appear in exactly one group.`;

const SEMANTIC_JUDGE_SYSTEM_PROMPT = `SEMANTIC_GROUNDING_JUDGE:
You are a cold-start semantic grounding verifier. Compare the actual unified diff hunk against the proposed "what" explanation.
Flag "judge_failed" if the explanation reverses a condition, misstates bounds/side-effects, claims behavior not present in the diff, or omits a significant security/logic change inside the hunk.
Return ONLY valid JSON: {"verdict": "judge_passed" | "judge_failed", "note": "concise reason"}`;

interface LLMExplainerGroup {
  title: string;
  intent: string;
  order_rationale?: string;
  risk?: RiskLevel;
  hunk_ids: string[];
}

interface LLMExplainerHunk {
  id: string;
  status: "explained" | "unexplained";
  risk?: RiskLevel;
  what_text?: string;
  citations?: Citation[];
  why_text?: string;
  why_source?: WhySource;
  trigger?: QuestionTrigger;
  question?: string;
}

interface LLMExplainerOutput {
  behavior_change?: string;
  groups?: LLMExplainerGroup[];
  hunks?: LLMExplainerHunk[];
}

export interface ExplainOptions {
  cwd: string;
  config: DiffglossConfig;
  ruleDocs?: LoadedRuleDoc[];
  dryRun?: boolean;
  runJudge?: boolean;
  useCache?: boolean;
  clientOverride?: LLMClient;
  judgeClientOverride?: LLMClient;
  onProgress?: (stage: string, done: number, total: number, message?: string) => void;
}

export interface DryRunEstimate {
  batches: number;
  hunksToExplain: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedUsd: number;
  budgetUsd: number;
  withinBudget: boolean;
}

function batchHunks(
  hunks: HunkRecord[],
  maxHunksPerBatch = 10,
  maxCharsPerBatch = 24_000,
): HunkRecord[][] {
  const batches: HunkRecord[][] = [];
  let current: HunkRecord[] = [];
  let chars = 0;

  for (const h of hunks) {
    const size = h.patch.length + 400;
    if (
      current.length > 0 &&
      (current.length >= maxHunksPerBatch || chars + size > maxCharsPerBatch)
    ) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(h);
    chars += size;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Context shared by every batch in a run (repo rules + declared intent). Sent as the cacheable
 * `systemContext` so repeated batches pay cached-input rates instead of full price.
 */
function buildSharedContext(
  declaredIntent: string | undefined,
  ruleDocs: LoadedRuleDoc[],
): string {
  const rulesBlock =
    ruleDocs.length > 0
      ? `<REPO_RULES>\n${ruleDocs
          .map((d) => `--- ${d.path} (${d.source}) ---\n${d.content}`)
          .join("\n\n")}\n</REPO_RULES>\n\n`
      : "";
  return `${rulesBlock}<DECLARED_INTENT>
${declaredIntent ?? ""}
</DECLARED_INTENT>`;
}

function buildBatchPrompt(batch: HunkRecord[], contexts: HunkContextCollector): string {
  const payload = batch.map((h) => {
    const ctx = contexts.collect(h);
    return {
      id: h.id,
      path: h.path,
      old_range: h.old_range,
      new_range: h.new_range,
      class: h.class,
      risk: h.risk,
      enclosing_symbol: h.enclosing_symbol,
      provenance_why:
        h.why && h.why.source !== "missing"
          ? { source: h.why.source, text: h.why.text }
          : undefined,
      call_sites: ctx.call_sites.length > 0 ? ctx.call_sites : undefined,
      patch: h.patch,
    };
  });

  return `<HUNKS_JSON>
${JSON.stringify(payload, null, 2)}
</HUNKS_JSON>

Respond with JSON of shape:
{
  "behavior_change": "1-2 sentence behavioral summary for this batch",
  "groups": [
    {
      "title": "short semantic group title",
      "intent": "what this group accomplishes",
      "order_rationale": "why read this group here",
      "risk": "low" | "medium" | "high",
      "hunk_ids": ["h_..."]
    }
  ],
  "hunks": [
    {
      "id": "h_...",
      "status": "explained" | "unexplained",
      "risk": "low" | "medium" | "high",
      "what_text": "factual description of code change (required if explained)",
      "citations": [{"path": "...", "lines": [start, end], "side": "new" | "old"}],
      "why_text": "rationale or why it cannot be explained",
      "why_source": "transcript" | "declared_intent" | "reviewer_inferred" | "missing",
      "trigger": "no_evidence_for_why" | "unrelated_to_intent" | "test_assertion_changed" | "claim_mismatch" | "safety_check_removed",
      "question": "specific question requiring file:line or test evidence (only if unexplained)"
    }
  ]
}`;
}

export function estimateExplainCost(
  ledger: ExplanationLedger,
  options: ExplainOptions,
): DryRunEstimate {
  const targets = ledger.hunks.filter((h) => h.status !== "collapsed");
  const batches = batchHunks(targets);
  const ruleDocs = options.ruleDocs ?? [];
  const sharedContext = buildSharedContext(ledger.overview.declared_intent, ruleDocs);
  const contexts = new HunkContextCollector(
    options.cwd,
    createNewSideReader(options.cwd, ledger.source),
  );
  let estInput = 0;
  let estOutput = 0;

  for (const batch of batches) {
    const prompt = buildBatchPrompt(batch, contexts);
    // Conservative: assume no prompt-cache hits on the shared context
    estInput += estimateTokens(EXPLAINER_SYSTEM_PROMPT + sharedContext + prompt);
    estOutput += Math.min(3500, batch.length * 240 + 300);
  }

  const runJudge =
    options.runJudge ?? options.config.effort === "deep";
  if (runJudge) {
    estInput += targets.length * 450;
    estOutput += targets.length * 90;
  }

  const estUsd = calculateUsageUsd(options.config.model, {
    inputTokens: estInput,
    outputTokens: estOutput,
    cachedInputTokens: 0,
  });

  return {
    batches: batches.length,
    hunksToExplain: targets.length,
    estimatedInputTokens: estInput,
    estimatedOutputTokens: estOutput,
    estimatedUsd: estUsd,
    budgetUsd: options.config.budget_usd,
    withinBudget:
      options.config.budget_usd <= 0 || estUsd <= options.config.budget_usd,
  };
}

/** Thrown for queued calls once the budget cap stopped the stage. */
class BudgetStopped extends Error {}

const CACHED_FALLBACK_GROUP: CachedGroupInfo = {
  title: "Previously explained changes (cached)",
  intent: "Hunks restored from the explanation cache without stored group metadata.",
  risk: "low",
};

function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.length > 200 ? `${msg.slice(0, 200)}…` : msg;
}

export async function explainLedger(
  ledger: ExplanationLedger,
  options: ExplainOptions,
): Promise<ExplanationLedger> {
  const targets = ledger.hunks.filter((h) => h.status !== "collapsed");
  if (targets.length === 0) {
    return ledger;
  }

  let explainerMode: "author_cli" | "api_model" =
    options.config.explainer_mode ?? "api_model";
  let client = options.clientOverride;
  let authorSessionId: string | undefined;
  let usingAuthorCli = false;

  if (!client && explainerMode === "author_cli") {
    const cliKind = resolvePreferredAuthorCli(options.config.author_cli ?? "auto");
    if (cliKind) {
      // Reuse discovered session_id if provenance matched a local Claude/Codex session
      authorSessionId = ledger.hunks.find((h) => h.provenance?.session_id)?.provenance?.session_id;
      client = createAuthorCliClient({
        kind: cliKind,
        cwd: options.cwd,
        sessionId: authorSessionId,
      });
      usingAuthorCli = true;
    } else {
      // Graceful fallback to configured API model if neither claude nor codex is installed
      explainerMode = "api_model";
    }
  }

  if (!client) {
    client = createLLMClient({
      provider: options.config.provider,
      model: options.config.model,
      baseUrl: options.config.base_url,
      apiKey: options.config.api_key,
      apiKeyEnv: options.config.api_key_env,
    });
  }
  const explainer = client;

  const runJudge =
    options.runJudge ?? options.config.effort === "deep";
  const judgeModel = options.config.judge_model ?? options.config.model;
  const judgeClient = runJudge
    ? options.judgeClientOverride ??
      createLLMClient({
        provider: options.config.judge_provider ?? options.config.provider,
        model: judgeModel,
        baseUrl: options.config.judge_base_url ?? options.config.base_url,
        apiKey: options.config.judge_api_key ?? options.config.api_key,
        apiKeyEnv: options.config.judge_api_key_env ?? options.config.api_key_env,
      })
    : undefined;

  // Local author CLIs resume/fork one session; keep those strictly sequential.
  const concurrency = usingAuthorCli
    ? 1
    : Math.max(1, options.config.max_concurrency ?? DEFAULT_LLM_CONCURRENCY);

  const budget = new BudgetTracker(
    explainer.provider,
    explainer.model,
    options.config.budget_usd,
    judgeClient?.model,
  );

  // Check content-addressed hunk cache so unchanged hunks skip repeat LLM calls
  const cache = options.useCache !== false ? new HunkResultCache(options.cwd) : null;
  const explainerKey = `${explainerMode}:${explainer.provider}:${explainer.model}`;
  const cacheKeyFor = (h: HunkRecord) =>
    computeHunkCacheKey({
      hunk: h,
      declaredIntent: ledger.overview.declared_intent,
      explainerKey,
    });
  const uncachedTargets: HunkRecord[] = [];
  const cachedEntries = new Map<string, CachedHunkEntry>();
  const judgedFromCache = new Set<string>();
  const cachedGroups: Array<{ info: CachedGroupInfo; hunk_ids: string[] }> = [];
  for (const h of targets) {
    if (cache) {
      const hit = cache.get(cacheKeyFor(h));
      if (hit && hit.what?.citations_valid) {
        h.status = hit.status;
        h.what = { ...hit.what };
        cachedEntries.set(h.id, hit);
        // Reuse a stored judge verdict unless this run judges with a different model
        if (hit.judge && (!judgeClient || hit.judge.model === judgeClient.model)) {
          h.what.semantic_grounding = hit.judge.verdict;
          h.what.semantic_note = hit.judge.note;
          if (hit.judge.verdict === "judge_failed") h.status = "unexplained";
          judgedFromCache.add(h.id);
        } else if (judgeClient) {
          h.what.semantic_grounding = "unchecked";
          h.what.semantic_note = undefined;
        }
        if (hit.why) h.why = hit.why;
        h.explainer_meta = {
          ...(hit.explainer_meta ?? { mode: explainerMode, adapter: explainer.provider }),
          cached: true,
        };
        if (hit.audit) h.audit = hit.audit;
        const info = hit.group ?? CACHED_FALLBACK_GROUP;
        const existing = cachedGroups.find(
          (g) => g.info.title === info.title && g.info.intent === info.intent,
        );
        if (existing) existing.hunk_ids.push(h.id);
        else cachedGroups.push({ info, hunk_ids: [h.id] });
        continue;
      }
    }
    uncachedTargets.push(h);
  }

  const ruleDocs = options.ruleDocs ?? [];
  const sharedContext = buildSharedContext(ledger.overview.declared_intent, ruleDocs);
  const contexts = new HunkContextCollector(
    options.cwd,
    createNewSideReader(options.cwd, ledger.source),
  );
  const batches = batchHunks(uncachedTargets);
  const hunkMap = new Map(ledger.hunks.map((h) => [h.id, h]));
  const existingQuestions = new Map(ledger.questions.map((q) => [q.id, q]));
  let qCounter = ledger.questions.length;
  const newGroups: ExplanationGroup[] = [];
  const groupOfHunk = new Map<string, CachedGroupInfo>();
  const behaviorSummaries: string[] = [];
  const extraFindings: AttachedFinding[] = [...(ledger.findings ?? [])];
  const cachedCount = targets.length - uncachedTargets.length;
  let processedCount = cachedCount;
  options.onProgress?.(
    "explaining",
    processedCount,
    targets.length,
    processedCount > 0 ? `Loaded ${processedCount} hunk(s) from cache` : "Starting explanation...",
  );

  // ---- Stage A: explain batches concurrently (results are applied in batch order below) ----
  let explainBudgetHit = false;
  const callExplainer = async (batch: HunkRecord[]): Promise<LLMExplainerOutput> => {
    if (explainBudgetHit) throw new BudgetStopped();
    const prompt = buildBatchPrompt(batch, contexts);
    const req: LLMRequest = {
      system: EXPLAINER_SYSTEM_PROMPT,
      systemContext: sharedContext,
      messages: [{ role: "user", content: prompt }],
      maxTokens: 4096,
      temperature: 0,
      jsonMode: true,
    };
    let lastError: unknown;
    // One retry covers transient failures and malformed JSON; HTTP-level retries live in fetchWithRetry
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await budget.guardedCall(
          explainer.model,
          EXPLAINER_SYSTEM_PROMPT + sharedContext + prompt,
          2400,
          () => explainer.complete(req),
        );
        const parsed = extractJsonFromText<LLMExplainerOutput>(res.text);
        processedCount += batch.length;
        const shown = Math.min(processedCount, targets.length);
        options.onProgress?.(
          "explaining",
          shown,
          targets.length,
          `Explained ${shown}/${targets.length} hunks via ${explainer.provider}`,
        );
        return parsed;
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          explainBudgetHit = true;
          throw err;
        }
        lastError = err;
      }
    }
    throw lastError;
  };

  const batchResults = await mapWithConcurrency(batches, concurrency, callExplainer);

  const failedBatches: Array<{ batch: HunkRecord[]; error: unknown }> = [];
  let succeededBatches = 0;
  const invalidForRepair: Array<{ hunk: HunkRecord; errors: string[]; batchIndex: number }> =
    [];
  let applyingBatch = 0;

  const applyHunkItem = (item: LLMExplainerHunk): void => {
    const hunk = hunkMap.get(item.id);
    if (!hunk || hunk.status === "collapsed") return;

    if (item.risk) hunk.risk = item.risk;
    hunk.explainer_meta = {
      mode: explainerMode,
      adapter: `${explainer.provider}/${explainer.model}`,
      session_id: authorSessionId,
      cached: false,
    };

    if (item.status === "explained" && item.what_text) {
      hunk.status = "explained";
      hunk.what = {
        text: item.what_text,
        citations: item.citations ?? [],
        citations_valid: false,
        semantic_grounding: "unchecked",
      };
      const check = verifyHunkCitations(hunk);
      hunk.what.citations_valid = check.valid;
      if (!check.valid) {
        hunk.what.citation_errors = check.errors;
        invalidForRepair.push({ hunk, errors: check.errors, batchIndex: applyingBatch });
      }

      // Preserve stronger provenance (e.g. write-time hook or transcript) if already attached
      if (!hunk.why || hunk.why.source === "missing") {
        hunk.why = {
          text: item.why_text ?? "Inferred from diff context.",
          source: item.why_source ?? "reviewer_inferred",
          evidence:
            item.why_source === "declared_intent" && ledger.overview.declared_intent
              ? [
                  {
                    kind: "declared_intent",
                    ref: ledger.overview.declared_intent_ref ?? "prompt",
                    excerpt:
                      ledger.overview.declared_intent.length > 140
                        ? `${ledger.overview.declared_intent.slice(0, 140).replace(/\s+\S*$/, "")}…`
                        : ledger.overview.declared_intent,
                  },
                ]
              : [],
          verification: "not_checked",
        };
      }
      // Prune stale deterministic placeholder question once hunk is validly explained
      if (hunk.what.citations_valid && hunk.questions && hunk.questions.length > 0) {
        const kept: string[] = [];
        for (const qid of hunk.questions) {
          const q = existingQuestions.get(qid);
          if (q && q.trigger === "no_evidence_for_why" && !q.answer) {
            existingQuestions.delete(qid);
          } else {
            kept.push(qid);
          }
        }
        hunk.questions = kept.length > 0 ? kept : undefined;
      }
    } else {
      hunk.status = "unexplained";
      if (!hunk.why || hunk.why.source === "missing") {
        hunk.why = {
          text:
            item.why_text ??
            "Insufficient evidence in diff or declared intent to explain this change.",
          source: "missing",
          evidence: [],
          verification: "not_checked",
        };
      }
      if (
        item.question &&
        existingQuestions.size < options.config.max_questions &&
        (!hunk.questions || hunk.questions.length === 0)
      ) {
        qCounter += 1;
        const qid = `q${qCounter}`;
        const q: ClarifyingQuestion = {
          id: qid,
          hunk_ids: [hunk.id],
          trigger: item.trigger ?? "no_evidence_for_why",
          question: item.question,
          channel: "human",
        };
        existingQuestions.set(qid, q);
        hunk.questions = [qid];
      }
    }
  };

  batchResults.forEach((result, i) => {
    const batch = batches[i]!;
    applyingBatch = i;
    if (!result.ok) {
      if (
        !(result.error instanceof BudgetExceededError) &&
        !(result.error instanceof BudgetStopped)
      ) {
        failedBatches.push({ batch, error: result.error });
      } else {
        budget.markExceeded();
      }
      return;
    }
    succeededBatches += 1;
    const parsed = result.value;
    if (parsed.behavior_change) behaviorSummaries.push(parsed.behavior_change);
    for (const item of parsed.hunks ?? []) applyHunkItem(item);

    // Collect semantic groups from batch output
    for (const g of parsed.groups ?? []) {
      const validIds = (g.hunk_ids ?? []).filter((id) => hunkMap.has(id));
      if (validIds.length === 0) continue;
      const risk = g.risk ?? "low";
      newGroups.push({
        id: `g${newGroups.length + 1}`,
        title: g.title,
        intent: g.intent,
        order_rationale: g.order_rationale,
        risk,
        hunk_ids: validIds,
      });
      for (const id of validIds) {
        if (!groupOfHunk.has(id)) {
          groupOfHunk.set(id, {
            title: g.title,
            intent: g.intent,
            order_rationale: g.order_rationale,
            risk,
          });
        }
      }
    }
  });

  // A run where every call failed (bad key, wrong base_url, ...) is a configuration error,
  // not "everything is unexplained" — surface it instead of producing a misleading ledger.
  if (failedBatches.length > 0 && succeededBatches === 0 && cachedCount === 0) {
    throw failedBatches[0]!.error;
  }

  // Degrade failed batches honestly instead of discarding the rest of the (paid-for) run
  for (const { batch, error } of failedBatches) {
    for (const hunk of batch) {
      hunk.status = "unexplained";
      if (!hunk.why || hunk.why.source === "missing") {
        hunk.why = {
          text: `Explainer call failed for this hunk's batch: ${errorMessage(error)}`,
          source: "missing",
          evidence: [],
          verification: "not_checked",
        };
      }
    }
    options.onProgress?.(
      "explaining",
      Math.min(processedCount, targets.length),
      targets.length,
      `Batch of ${batch.length} hunk(s) failed and was marked unexplained: ${errorMessage(error)}`,
    );
  }

  // ---- Stage B: targeted repair pass for hunks that failed mechanical citation checks ----
  // One repair call per explainer batch (not per hunk): fewer round-trips, shared overhead.
  const repairGroups: Array<typeof invalidForRepair> = [];
  for (const broken of invalidForRepair) {
    const last = repairGroups[repairGroups.length - 1];
    if (last && last[0]!.batchIndex === broken.batchIndex) last.push(broken);
    else repairGroups.push([broken]);
  }

  type RepairItem = { id?: string; what_text?: string; citations?: Citation[] };
  let repairBudgetHit = false;
  const repairGroupResults = await mapWithConcurrency(
    repairGroups,
    concurrency,
    async (group): Promise<Map<string, RepairItem>> => {
      if (repairBudgetHit) throw new BudgetStopped();
      const sections = group.map(
        (broken) => `### Hunk ${broken.hunk.id} (${broken.hunk.path})
Validation errors:
${broken.errors.map((e) => `- ${e}`).join("\n")}
Allowed ranges: old_range=${JSON.stringify(broken.hunk.old_range)}, new_range=${JSON.stringify(broken.hunk.new_range)}.
Patch:
${broken.hunk.patch}`,
      );
      const repairPrompt = `Fix the citations/symbols for the following ${group.length} hunk(s). Cite only lines inside each hunk's allowed ranges and only backtick identifiers that appear verbatim in its patch.

${sections.join("\n\n")}

Return JSON: {"hunks": [{"id": "h_...", "what_text": "...", "citations": [{"path": "...", "lines": [start, end], "side": "new" | "old"}]}]}`;
      try {
        const res = await budget.guardedCall(
          explainer.model,
          EXPLAINER_SYSTEM_PROMPT + repairPrompt,
          350 * group.length + 100,
          () =>
            explainer.complete({
              system: EXPLAINER_SYSTEM_PROMPT,
              messages: [{ role: "user", content: repairPrompt }],
              maxTokens: Math.min(4096, 600 * group.length + 400),
              temperature: 0,
              jsonMode: true,
            }),
        );
        const parsed = extractJsonFromText<{ hunks?: RepairItem[] } & RepairItem>(res.text);
        const byId = new Map<string, RepairItem>();
        for (const item of parsed.hunks ?? []) {
          if (item?.id) byId.set(item.id, item);
        }
        // Tolerate the single-object shape for one-hunk repairs
        if (byId.size === 0 && group.length === 1 && parsed.what_text) {
          byId.set(group[0]!.hunk.id, parsed);
        }
        return byId;
      } catch (err) {
        if (err instanceof BudgetExceededError) repairBudgetHit = true;
        throw err;
      }
    },
  );

  const repairResults = repairGroups.flatMap((group, gi) => {
    const groupResult = repairGroupResults[gi]!;
    return group.map((broken) =>
      groupResult.ok
        ? ({ ok: true, value: groupResult.value.get(broken.hunk.id) ?? {} } as const)
        : ({ ok: false, error: groupResult.error } as const),
    );
  });
  const repairTargets = repairGroups.flat();

  repairResults.forEach((result, i) => {
    const broken = repairTargets[i]!;
    let repaired = false;
    if (result.ok && result.value.what_text && result.value.citations) {
      broken.hunk.what = {
        text: result.value.what_text,
        citations: result.value.citations,
        citations_valid: false,
        semantic_grounding: "unchecked",
      };
      const recheck = verifyHunkCitations(broken.hunk);
      broken.hunk.what.citations_valid = recheck.valid;
      broken.hunk.what.citation_errors = recheck.valid ? undefined : recheck.errors;
      repaired = recheck.valid;
    } else if (
      !result.ok &&
      (result.error instanceof BudgetExceededError || result.error instanceof BudgetStopped)
    ) {
      budget.markExceeded();
    }

    if (!repaired) {
      // Honest demotion if repair fails or budget is tight
      broken.hunk.status = "unexplained";
      const fid = `f_cite_${extraFindings.length + 1}`;
      extraFindings.push({
        id: fid,
        rule_id: "diffgloss/citation-verification-failed",
        tool: "diffgloss-verifier",
        severity: "important",
        category: "intent_mismatch",
        path: broken.hunk.path,
        lines:
          broken.hunk.new_range[0] > 0
            ? broken.hunk.new_range
            : broken.hunk.old_range,
        hunk_id: broken.hunk.id,
        message: `Explanation demoted to unexplained after failing mechanical citation check: ${broken.errors.join("; ")}`,
        fingerprint: createHash("sha256")
          .update(`cite-fail:${broken.hunk.id}`)
          .digest("hex")
          .slice(0, 16),
      });
    }
  });

  // Hunks whose explanation is worth caching (snapshot before the judge may demote them)
  const cacheable = new Set(
    uncachedTargets
      .filter((h) => h.status === "explained" && h.what?.citations_valid)
      .map((h) => h.id),
  );
  const freshJudge = new Map<string, JudgeVerdict>();

  // ---- Stage C: optional cold-start semantic grounding judge (concurrent) ----
  if (judgeClient) {
    const explainedTargets = ledger.hunks.filter(
      (h) =>
        h.status === "explained" && h.what?.citations_valid && !judgedFromCache.has(h.id),
    );
    let judgeBudgetHit = false;
    const judgeResults = await mapWithConcurrency(
      explainedTargets,
      concurrency,
      async (h) => {
        if (judgeBudgetHit) throw new BudgetStopped();
        const judgePrompt = `File: ${h.path}
Proposed WHAT explanation:
${h.what!.text}

Actual unified diff hunk:
${h.patch}`;
        try {
          const res = await budget.guardedCall(
            judgeClient.model,
            SEMANTIC_JUDGE_SYSTEM_PROMPT + judgePrompt,
            250,
            () =>
              judgeClient.complete({
                system: SEMANTIC_JUDGE_SYSTEM_PROMPT,
                messages: [{ role: "user", content: judgePrompt }],
                maxTokens: 300,
                temperature: 0,
                jsonMode: true,
              }),
          );
          return extractJsonFromText<{
            verdict?: "judge_passed" | "judge_failed";
            note?: string;
          }>(res.text);
        } catch (err) {
          if (err instanceof BudgetExceededError) judgeBudgetHit = true;
          throw err;
        }
      },
    );
    judgeResults.forEach((result, i) => {
      const h = explainedTargets[i]!;
      if (!result.ok) {
        if (
          result.error instanceof BudgetExceededError ||
          result.error instanceof BudgetStopped
        ) {
          budget.markExceeded();
        }
        return;
      }
      h.what!.semantic_grounding = result.value.verdict ?? "unchecked";
      h.what!.semantic_note = result.value.note;
      if (result.value.verdict === "judge_failed") {
        h.status = "unexplained";
      }
      if (result.value.verdict) {
        freshJudge.set(h.id, {
          model: judgeClient.model,
          verdict: result.value.verdict,
          note: result.value.note,
        });
      }
    });
  }

  // Persist new explanations and new judge verdicts so repeat runs skip both calls
  if (cache) {
    for (const h of targets) {
      const prior = cachedEntries.get(h.id);
      const judge = freshJudge.get(h.id);
      if (!cacheable.has(h.id) && !(prior && judge)) continue;
      cache.set({
        cache_key: cacheKeyFor(h),
        hunk_id: h.id,
        saved_at: new Date().toISOString(),
        // Stored pre-judge; a stored judge_failed verdict re-demotes on load
        status: "explained",
        what: h.what,
        why: h.why,
        explainer_meta: { ...h.explainer_meta!, cached: false },
        audit: prior?.audit,
        group: groupOfHunk.get(h.id) ?? prior?.group,
        judge: judge ?? prior?.judge,
      });
    }
    cache.prune();
  }

  // Reconcile group assignments so EVERY hunk appears in exactly one group.
  // Cached hunks keep the group they were explained in; same-titled groups merge.
  const candidateGroups: ExplanationGroup[] = [
    ...cachedGroups.map((g, i) => ({
      id: `cg${i + 1}`,
      title: g.info.title,
      intent: g.info.intent,
      order_rationale: g.info.order_rationale,
      risk: g.info.risk,
      hunk_ids: g.hunk_ids,
    })),
    ...newGroups,
  ];
  const assigned = new Set<string>();
  const finalGroups: ExplanationGroup[] = [];
  const groupIndexByTitle = new Map<string, number>();

  for (const g of candidateGroups) {
    const deduped = g.hunk_ids.filter((id) => !assigned.has(id));
    if (deduped.length === 0) continue;
    for (const id of deduped) assigned.add(id);
    const existingIdx = groupIndexByTitle.get(g.title);
    if (existingIdx !== undefined) {
      const target = finalGroups[existingIdx]!;
      target.hunk_ids = [...target.hunk_ids, ...deduped];
      if (g.risk === "high" || (g.risk === "medium" && target.risk === "low")) {
        target.risk = g.risk;
      }
      continue;
    }
    groupIndexByTitle.set(g.title, finalGroups.length);
    finalGroups.push({
      ...g,
      id: `g${finalGroups.length + 1}`,
      hunk_ids: deduped,
    });
  }

  // Keep any unassigned non-collapsed hunks in an explicit catch-all group
  const unassignedActive = ledger.hunks.filter(
    (h) => h.status !== "collapsed" && !assigned.has(h.id),
  );
  if (unassignedActive.length > 0) {
    for (const h of unassignedActive) assigned.add(h.id);
    finalGroups.push({
      id: `g${finalGroups.length + 1}`,
      title: "Remaining unexplained changes",
      intent: "Hunks not assigned to a semantic group (e.g., due to budget cap or fallback).",
      risk: unassignedActive.some((h) => h.risk === "high") ? "high" : "medium",
      hunk_ids: unassignedActive.map((h) => h.id),
    });
  }

  // Append collapsed group at the end
  const collapsedHunks = ledger.hunks.filter(
    (h) => h.status === "collapsed" && !assigned.has(h.id),
  );
  if (collapsedHunks.length > 0) {
    finalGroups.push({
      id: `g${finalGroups.length + 1}`,
      title: "Mechanical, generated & moved changes",
      intent: `${collapsedHunks.length} hunk(s) deterministically classified as low-signal noise; expand any item to inspect.`,
      order_rationale: "Collapsed by default to preserve reviewer attention.",
      risk: "low",
      collapsed_by_default: true,
      hunk_ids: collapsedHunks.map((h) => h.id),
    });
  }

  attachFindingsToHunks(ledger.hunks, extraFindings);
  const coverage = computeCoverage(ledger.hunks);

  return {
    ...ledger,
    generated_at: new Date().toISOString(),
    source: {
      ...ledger.source,
      rules_loaded: ruleDocs.map((d) => `${d.path} (${d.source})`),
    },
    overview: {
      ...ledger.overview,
      behavior_change:
        behaviorSummaries.length > 0
          ? behaviorSummaries.join(" ")
          : ledger.overview.behavior_change,
    },
    groups: finalGroups,
    questions: [...existingQuestions.values()],
    findings: extraFindings.length > 0 ? extraFindings : undefined,
    cost: budget.getSummary(),
    coverage,
  };
}
