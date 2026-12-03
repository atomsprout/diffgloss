import type { ExplanationLedger } from "../schema/types.ts";
import { renderClientScript } from "./report-client.ts";
import { REPORT_STYLES } from "./report-styles.ts";

export interface RenderHtmlOptions {
  liveServer?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function renderHtmlReport(
  ledger: ExplanationLedger,
  options: RenderHtmlOptions = {},
): string {
  const title = escapeHtml(ledger.overview.title || "Diffgloss Review Ledger");
  const embeddedJson = safeJsonForScript(ledger);
  const isLiveServer = Boolean(options.liveServer);

  return `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — Diffgloss</title>
  <style>
${REPORT_STYLES}
  </style>
</head>
<body>
  <header>
    <div class="header-top">
      <div class="brand">
        <span class="brand-tag">diffgloss</span>
        <h1 id="report-title">${title}</h1>
      </div>
      <div class="header-controls">
        <input type="search" id="search-box" class="search-input" placeholder="Search path/symbol (/)" />
        <select id="risk-filter" class="select-input">
          <option value="all">All risks</option>
          <option value="high">High risk</option>
          <option value="medium">Medium risk</option>
          <option value="low">Low risk</option>
        </select>
        <button class="btn active" data-filter="all">All (<span id="cnt-all">0</span>)</button>
        <button class="btn" data-filter="unexplained">Unexplained (<span id="cnt-unexplained">0</span>)</button>
        <button class="btn" data-filter="explained">Explained (<span id="cnt-explained">0</span>)</button>
        <button class="btn" data-filter="collapsed">Collapsed (<span id="cnt-collapsed">0</span>)</button>
        <button class="btn" id="split-toggle" title="Toggle Unified / Side-by-Side (s)">Unified</button>
        <button class="btn" id="self-check-toggle" title="Hide explanations on high-risk hunks until revealed">Self-Check: Off</button>
        <span class="badge b-slate" id="understood-counter">Understood 0/0</span>
        <button class="btn" id="repo-picker-btn" title="Switch local git repository, working tree diff, branch range, or any commit">📂 Repo / Commit</button>
        <button class="btn btn-primary" id="quick-explain-btn" title="Stream Role A Explanation + Role B Independent Line Audit">▶ Explain &amp; Audit</button>
        <button class="btn" id="settings-btn" title="Configure any LLM provider, API key & re-run in page">⚙ Models</button>
        <button class="btn" id="download-json-btn">Export JSON</button>
        <button class="btn" id="theme-toggle">Theme</button>
      </div>
    </div>
    <div class="coverage-bar" id="coverage-bar"></div>
    <div class="overview-strip">
      <span id="behavior-change"></span>
      <span id="meta-info"></span>
    </div>
    <div class="stream-banner" id="stream-banner">
      <span id="stream-msg">Running Diffgloss pipeline...</span>
      <span class="badge b-amber" id="stream-step">0/0</span>
    </div>
  </header>
  <div class="drop-overlay" id="drop-overlay">
    <div>📂 Drop Git Repository Folder to Review</div>
    <div style="font-size:13px;color:var(--muted)">Instant AST diff + Dual-Model Audit</div>
  </div>

  <div class="layout">
    <aside id="sidebar"></aside>
    <main id="main"></main>
  </div>

  <div class="modal-backdrop" id="repo-modal">
    <div class="modal-panel" role="dialog" aria-label="Repository and Commit Picker" style="max-width:720px">
      <div class="modal-header">
        <h2>📂 Select Repository, Diff or Commit</h2>
        <button class="btn" id="repo-close">Close</button>
      </div>
      <div id="repo-static-note" class="status-msg info" style="margin-bottom:10px"></div>
      <div id="repo-live-body">
        <div class="field">
          <label for="repo-path-input">Local Git Repository Path</label>
          <div style="display:flex;gap:8px">
            <input id="repo-path-input" type="text" style="flex:1" placeholder="/path/to/your/git/repo" />
            <button class="btn" id="repo-load-btn">Load Repo</button>
          </div>
        </div>
        <div class="field" id="repo-chips-wrap">
          <label>Recent &amp; Nearby Git Repositories</label>
          <div class="preset-chips" id="repo-chips"></div>
        </div>
        <div class="field">
          <label>Current Diff Views <span id="repo-branch-badge" style="text-transform:none"></span></label>
          <div class="quick-diff-row">
            <button class="btn" id="load-working-btn">Working Tree</button>
            <button class="btn" id="load-staged-btn">Staged Changes</button>
            <input id="range-input" class="search-input" type="text" placeholder="e.g. main..HEAD or HEAD~3..HEAD" style="min-width:210px" />
            <button class="btn" id="load-range-btn">Load Range</button>
          </div>
        </div>
        <div class="field">
          <label for="commit-filter-input">Or Click Any Commit (auto-loads diff + commit message as intent)</label>
          <input id="commit-filter-input" type="search" placeholder="Filter commits by SHA or message..." style="margin-bottom:6px" />
          <div class="commit-list" id="commit-list"></div>
        </div>
        <div id="repo-status" class="status-msg"></div>
      </div>
    </div>
  </div>

  <div class="modal-backdrop" id="settings-modal">
    <div class="modal-panel" role="dialog" aria-label="Model Settings">
      <div class="modal-header">
        <h2>⚙ Models &amp; In-Page Configuration</h2>
        <button class="btn" id="settings-close">Close</button>
      </div>
      <div id="settings-static-note" class="status-msg info" style="margin-bottom:10px"></div>
      <div id="settings-live-body">
        <div class="field">
          <label>Role A — Explainer Mode (Who Explains the Diff)</label>
          <div class="form-grid" style="margin-bottom:4px">
            <select id="cfg-explainer-mode">
              <option value="author_cli">Author Coding Agent CLI (Codex / Claude Code — Default)</option>
              <option value="api_model">Independent Explainer Model A (API)</option>
            </select>
            <select id="cfg-author-cli">
              <option value="auto">Auto-detect (Codex / Claude Code)</option>
              <option value="codex-cli">Codex CLI (codex exec -s read-only)</option>
              <option value="claude-cli">Claude Code CLI (claude -p --permission-mode plan)</option>
            </select>
          </div>
          <div id="detected-clis" class="badges" style="margin-top:4px"></div>
        </div>
        <div class="field">
          <label>Quick Provider Presets (Model A / Reviewer Model B)</label>
          <div class="preset-chips" id="preset-chips"></div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="cfg-provider">Protocol Dialect</label>
            <select id="cfg-provider">
              <option value="deepseek">deepseek</option>
              <option value="openai-chat">openai-chat (OpenAI-Compatible)</option>
              <option value="openai">openai (Responses API)</option>
              <option value="anthropic">anthropic (Messages + Cache)</option>
              <option value="google">google (Gemini)</option>
              <option value="mock">mock (Offline)</option>
            </select>
          </div>
          <div class="field">
            <label for="cfg-model">Model Name (any model ID)</label>
            <input id="cfg-model" type="text" placeholder="e.g. deepseek-chat, gpt-5.1, claude-sonnet-4-5" />
            <div class="model-chips" id="model-chips"></div>
          </div>
        </div>
        <div class="field">
          <label for="cfg-base-url">Base URL</label>
          <input id="cfg-base-url" type="text" placeholder="https://api.deepseek.com/v1" />
        </div>
        <div class="field">
          <label for="cfg-api-key">API Key <span id="cfg-key-status" style="text-transform:none"></span></label>
          <input id="cfg-api-key" type="password" autocomplete="off" placeholder="Paste API key (saved locally to ~/.config/diffgloss/settings.json, chmod 600)" />
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="cfg-budget">Budget Cap ($ USD)</label>
            <input id="cfg-budget" type="number" step="0.1" min="0" value="1.5" />
          </div>
          <div class="field">
            <label for="cfg-effort">Effort Level</label>
            <select id="cfg-effort">
              <option value="quick">quick</option>
              <option value="standard">standard</option>
              <option value="deep">deep</option>
            </select>
          </div>
        </div>
        <div class="check-row">
          <label><input type="checkbox" id="cfg-enable-line-audit" checked /> Role B: Line-by-Line Audit (verify every changed line)</label>
          <label><input type="checkbox" id="cfg-enable-review" checked /> Isolated Symmetric-Proof Bug Review</label>
          <label><input type="checkbox" id="cfg-enable-judge" /> Legacy Semantic Judge</label>
        </div>
        <div class="field">
          <label for="cfg-intent">Declared Intent (Prompt / Plan / PR Description)</label>
          <textarea id="cfg-intent" placeholder="Describe what this diff is supposed to achieve..."></textarea>
        </div>
        <details style="margin-bottom:8px">
          <summary style="cursor:pointer;font-size:12px;color:var(--muted)">Optional: Cross-Model Judge / Verifier (different vendor)</summary>
          <div class="form-grid" style="margin-top:8px">
            <div class="field">
              <label for="cfg-judge-provider">Judge Dialect</label>
              <select id="cfg-judge-provider">
                <option value="">(Same as primary)</option>
                <option value="anthropic">anthropic</option>
                <option value="openai">openai</option>
                <option value="openai-chat">openai-chat</option>
                <option value="deepseek">deepseek</option>
                <option value="google">google</option>
              </select>
            </div>
            <div class="field">
              <label for="cfg-judge-model">Judge Model</label>
              <input id="cfg-judge-model" type="text" placeholder="e.g. claude-sonnet-4-5" />
            </div>
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="cfg-judge-base-url">Judge Base URL</label>
              <input id="cfg-judge-base-url" type="text" placeholder="optional custom endpoint" />
            </div>
            <div class="field">
              <label for="cfg-judge-api-key">Judge API Key <span id="cfg-judge-key-status" style="text-transform:none"></span></label>
              <input id="cfg-judge-api-key" type="password" autocomplete="off" placeholder="leave blank to reuse primary" />
            </div>
          </div>
        </details>
        <div class="modal-actions">
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn" id="cfg-test-btn">Test Connection</button>
            <button class="btn" id="cfg-save-btn">Save Settings</button>
          </div>
          <button class="btn btn-primary" id="cfg-run-btn">▶ Run Explain Now</button>
        </div>
        <div id="cfg-status" class="status-msg"></div>
      </div>
    </div>
  </div>

  <script id="diffgloss-data" type="application/json">${embeddedJson}</script>
  <script>
${renderClientScript(isLiveServer)}
  </script>
</body>
</html>
`;
}
