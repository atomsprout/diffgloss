// Report stylesheet, inlined into the self-contained HTML ledger by renderHtmlReport().
// Kept as a template literal (verbatim, no interpolations) so the zero-dependency tsc build
// and the compiled desktop sidecar need no asset copying step.
export const REPORT_STYLES = `    :root {
      --bg: #171412;
      --bg-elev: #221e1b;
      --bg-card: #1d1917;
      --border: #332c27;
      --text: #faf6f0;
      --muted: #b8aba0;
      --accent: #fb923c;
      --accent-soft: rgba(251, 146, 60, 0.16);
      --green: #4ade80;
      --green-bg: rgba(74, 222, 128, 0.14);
      --amber: #fbbf24;
      --amber-bg: rgba(251, 191, 36, 0.16);
      --red: #fb7185;
      --red-bg: rgba(251, 113, 133, 0.15);
      --purple: #38bdf8;
      --purple-bg: rgba(56, 189, 248, 0.14);
      --slate: #c2b5a8;
      --slate-bg: rgba(194, 181, 168, 0.14);
      --diff-add-bg: rgba(74, 222, 128, 0.13);
      --diff-add-num: rgba(74, 222, 128, 0.22);
      --diff-del-bg: rgba(251, 113, 133, 0.15);
      --diff-del-num: rgba(251, 113, 133, 0.24);
      --diff-hl-bg: rgba(251, 191, 36, 0.24);
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    [data-theme="light"] {
      --bg: #fffdf8;
      --bg-elev: #ffffff;
      --bg-card: #fff9f0;
      --border: #f0e4d4;
      --text: #29211b;
      --muted: #6b5d52;
      --accent: #f97316;
      --accent-soft: rgba(249, 115, 22, 0.12);
      --green: #16a34a;
      --green-bg: rgba(34, 197, 94, 0.11);
      --amber: #d97706;
      --amber-bg: rgba(245, 158, 11, 0.14);
      --red: #e11d48;
      --red-bg: rgba(244, 63, 94, 0.1);
      --purple: #0284c7;
      --purple-bg: rgba(14, 165, 233, 0.11);
      --slate: #786a5e;
      --slate-bg: rgba(120, 106, 94, 0.1);
      --diff-add-bg: #f0fdf4;
      --diff-add-num: #dcfce7;
      --diff-del-bg: #fff1f2;
      --diff-del-num: #ffe4e6;
      --diff-hl-bg: rgba(251, 191, 36, 0.24);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--bg-elev);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
    }
    .header-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand-tag {
      font-family: var(--font-mono);
      font-weight: 700;
      font-size: 13px;
      padding: 2px 8px;
      border-radius: 6px;
      background: var(--accent);
      color: #fff;
    }
    .brand h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .header-controls {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .search-input, .select-input {
      background: var(--bg-card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 12px;
      outline: none;
    }
    .search-input { min-width: 195px; }
    .search-input:focus, .select-input:focus { border-color: var(--accent); }
    .btn {
      background: var(--bg-card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 12px;
      cursor: pointer;
    }
    .btn:hover { border-color: var(--accent); }
    .btn.active {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
    }
    .coverage-bar {
      display: flex;
      height: 6px;
      border-radius: 99px;
      overflow: hidden;
      background: var(--border);
      margin-top: 10px;
    }
    .cov-explained { background: var(--green); }
    .cov-collapsed { background: var(--slate); }
    .cov-unexplained { background: var(--red); }
    .overview-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-top: 8px;
      color: var(--muted);
      font-size: 12px;
      flex-wrap: wrap;
    }
    .layout {
      display: grid;
      grid-template-columns: 300px 1fr;
      min-height: calc(100vh - 110px);
    }
    @media (max-width: 960px) {
      .layout { grid-template-columns: 1fr; }
      aside { position: static; height: auto; border-right: none; border-bottom: 1px solid var(--border); }
    }
    aside {
      border-right: 1px solid var(--border);
      background: var(--bg-elev);
      padding: 14px;
      position: sticky;
      top: 108px;
      height: calc(100vh - 108px);
      overflow-y: auto;
    }
    aside h2 {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin: 14px 0 8px;
    }
    aside h2:first-child { margin-top: 0; }
    .nav-item {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 6px;
      cursor: pointer;
      border: 1px solid transparent;
      margin-bottom: 4px;
      text-decoration: none;
      color: var(--text);
    }
    .nav-item:hover { background: var(--bg-card); border-color: var(--border); }
    .nav-item.understood { opacity: 0.6; }
    .nav-title { font-size: 13px; font-weight: 500; }
    .nav-meta { font-size: 11px; color: var(--muted); margin-top: 2px; }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-top: 6px;
      flex-shrink: 0;
    }
    .dot-high { background: var(--red); }
    .dot-medium { background: var(--amber); }
    .dot-low { background: var(--slate); }
    main {
      padding: 20px 24px 80px;
      max-width: 1320px;
      width: 100%;
    }
    .intent-banner {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-left: 3px solid var(--accent);
      border-radius: 8px;
      padding: 12px 14px;
      margin-bottom: 14px;
    }
    .skipped-banner {
      background: var(--amber-bg);
      border: 1px solid var(--amber);
      border-radius: 8px;
      padding: 10px 14px;
      margin-bottom: 14px;
      font-size: 12px;
    }
    .group-card {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 10px;
      margin-bottom: 20px;
      overflow: hidden;
    }
    .group-header {
      padding: 14px 16px;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      border-bottom: 1px solid var(--border);
    }
    .group-title { margin: 0 0 4px; font-size: 15px; }
    .group-intent { margin: 0; color: var(--muted); font-size: 13px; }
    .group-rationale { margin: 4px 0 0; color: var(--muted); font-size: 12px; font-style: italic; }
    .group-body { padding: 14px 16px; }
    .group-body.collapsed { display: none; }
    .hunk-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 14px;
      overflow: hidden;
      transition: box-shadow 0.15s;
    }
    .hunk-card:last-child { margin-bottom: 0; }
    .hunk-card.focused { box-shadow: 0 0 0 2px var(--accent); }
    .hunk-card.status-unexplained { border-left: 3px solid var(--red); }
    .hunk-card.status-explained { border-left: 3px solid var(--green); }
    .hunk-card.status-collapsed { border-left: 3px solid var(--slate); }
    .hunk-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      padding: 8px 12px;
      background: var(--bg-elev);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .hunk-path { font-family: var(--font-mono); font-size: 12px; font-weight: 600; }
    .hunk-symbol { font-family: var(--font-mono); font-size: 11px; color: var(--muted); margin-left: 6px; }
    .badges { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .badge {
      font-size: 11px;
      font-family: var(--font-mono);
      padding: 1px 7px;
      border-radius: 99px;
      border: 1px solid transparent;
    }
    .b-green { background: var(--green-bg); color: var(--green); border-color: rgba(63, 185, 80, 0.35); }
    .b-red { background: var(--red-bg); color: var(--red); border-color: rgba(248, 81, 73, 0.35); }
    .b-amber { background: var(--amber-bg); color: var(--amber); border-color: rgba(210, 153, 34, 0.35); }
    .b-purple { background: var(--purple-bg); color: var(--purple); border-color: rgba(20, 184, 166, 0.38); }
    .b-slate { background: var(--slate-bg); color: var(--slate); border-color: var(--border); }
    .evidence-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      padding: 12px;
      border-bottom: 1px solid var(--border);
    }
    @media (max-width: 760px) { .evidence-grid { grid-template-columns: 1fr; } }
    .ev-box {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px 12px;
    }
    .ev-label {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 6px;
      flex-wrap: wrap;
    }
    .ev-text { margin: 0; font-size: 13px; }
    .ev-masked {
      padding: 8px;
      border-radius: 6px;
      border: 1px dashed var(--border);
      color: var(--muted);
      font-size: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .citations { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
    .cite-chip {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: var(--bg-card);
      color: var(--accent);
      cursor: pointer;
    }
    .cite-chip:hover { border-color: var(--accent); }
    .finding-box {
      margin: 0 12px 10px;
      padding: 8px 12px;
      border-radius: 6px;
      background: var(--purple-bg);
      border: 1px solid rgba(188, 140, 255, 0.4);
      font-size: 12px;
    }
    .question-box {
      margin: 0 12px 12px;
      padding: 10px 12px;
      border-radius: 6px;
      background: var(--red-bg);
      border: 1px solid rgba(248, 81, 73, 0.4);
      font-size: 12px;
    }
    .question-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
      flex-wrap: wrap;
    }
    .answer-box {
      margin-top: 8px;
      padding: 8px 10px;
      border-radius: 5px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
    }
    .answer-form {
      display: flex;
      gap: 6px;
      margin-top: 8px;
    }
    .answer-form input {
      flex: 1;
      background: var(--bg-card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 5px 8px;
      font-size: 12px;
    }
    .diff-table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.45;
      overflow-x: auto;
      display: block;
    }
    .diff-table tbody { display: table; width: 100%; }
    .diff-line td { padding: 0 8px; vertical-align: top; }
    .diff-num {
      width: 44px;
      min-width: 44px;
      text-align: right;
      color: var(--muted);
      user-select: none;
      border-right: 1px solid var(--border);
    }
    .diff-code { width: 100%; white-space: pre-wrap; word-break: break-word; }
    .diff-split-code { width: 50%; white-space: pre-wrap; word-break: break-word; border-right: 1px solid var(--border); }
    .diff-split-code:last-child { border-right: none; }
    .line-add { background: var(--diff-add-bg); }
    .line-add .diff-num { background: var(--diff-add-num); }
    .line-del { background: var(--diff-del-bg); }
    .line-del .diff-num { background: var(--diff-del-num); }
    .line-hdr { color: var(--muted); background: var(--bg-elev); }
    .line-highlight { background: var(--diff-hl-bg) !important; outline: 1px solid var(--accent); }
    .line-omitted { background: rgba(210, 153, 34, 0.24) !important; box-shadow: inset 3px 0 0 var(--amber); }
    .stream-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 14px;
      margin-top: 8px;
      border-radius: 8px;
      background: rgba(88, 166, 255, 0.12);
      border: 1px solid rgba(88, 166, 255, 0.35);
      font-size: 12px;
    }
    .stream-banner.active { display: flex; }
    .drop-overlay {
      position: fixed;
      inset: 0;
      z-index: 90;
      background: rgba(15, 15, 16, 0.88);
      border: 3px dashed var(--accent);
      display: none;
      align-items: center;
      justify-content: center;
      flex-direction: column;
      gap: 10px;
      font-size: 18px;
      font-weight: 600;
      color: var(--text);
      pointer-events: none;
    }
    .drop-overlay.active { display: flex; }
    .empty-state {
      text-align: center;
      padding: 48px 20px;
      color: var(--muted);
      border: 1px dashed var(--border);
      border-radius: 10px;
    }
    .kbd-hint { font-family: var(--font-mono); font-size: 11px; color: var(--muted); }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 50;
      background: rgba(0, 0, 0, 0.58);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .modal-backdrop.open { display: flex; }
    .modal-panel {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      width: 100%;
      max-width: 620px;
      max-height: 90vh;
      overflow-y: auto;
      padding: 18px 20px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .modal-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
    }
    .modal-header h2 { margin: 0; font-size: 16px; }
    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-bottom: 10px;
    }
    @media (max-width: 640px) { .form-grid { grid-template-columns: 1fr; } }
    .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
    .field label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .field input, .field select, .field textarea {
      background: var(--bg-card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 9px;
      font-size: 13px;
      font-family: var(--font-sans);
    }
    .field textarea { resize: vertical; min-height: 58px; }
    .preset-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
    .preset-chip {
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 99px;
      border: 1px solid var(--border);
      background: var(--bg-card);
      color: var(--text);
      cursor: pointer;
    }
    .preset-chip.active, .preset-chip:hover { border-color: var(--accent); color: var(--accent); }
    .model-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 4px; }
    .modal-actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-top: 14px;
      flex-wrap: wrap;
    }
    .btn-primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
      font-weight: 600;
    }
    .btn-primary:hover { opacity: 0.92; }
    .status-msg {
      margin-top: 10px;
      padding: 8px 10px;
      border-radius: 6px;
      font-size: 12px;
      display: none;
    }
    .status-msg.ok { display: block; background: var(--green-bg); color: var(--green); border: 1px solid rgba(63,185,80,0.4); }
    .status-msg.err { display: block; background: var(--red-bg); color: var(--red); border: 1px solid rgba(248,81,73,0.4); }
    .status-msg.info { display: block; background: var(--slate-bg); color: var(--text); border: 1px solid var(--border); }
    .check-row { display: flex; gap: 16px; flex-wrap: wrap; margin: 6px 0 10px; font-size: 12px; }
    .check-row label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
    .commit-list {
      max-height: 300px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg-card);
    }
    .commit-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      width: 100%;
      text-align: left;
      background: transparent;
      color: var(--text);
      border: none;
      border-bottom: 1px solid var(--border);
      padding: 9px 12px;
      cursor: pointer;
      font-size: 13px;
    }
    .commit-row:last-child { border-bottom: none; }
    .commit-row:hover { background: var(--accent-soft); }
    .commit-sha {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--accent);
      background: var(--accent-soft);
      padding: 2px 6px;
      border-radius: 4px;
      flex-shrink: 0;
    }
    .commit-subj { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .commit-meta { font-size: 11px; color: var(--muted); flex-shrink: 0; }
    .quick-diff-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }`;
