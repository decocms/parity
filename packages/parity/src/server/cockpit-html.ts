/**
 * The cockpit's single page: HTML, CSS and JS in one string.
 *
 * A TS module rather than a file read at runtime, because `package.json`'s
 * `files` ships only `dist/` — a template read from disk works in the repo and
 * 404s for everyone who installed from npm. `src/report/deck-template.ts` holds
 * its markup the same way for the same reason.
 *
 * No framework and no build step. It renders three views over JSON the CLI
 * already produces, and adding a toolchain to this package to do that would be
 * a bigger commitment than the UI is worth. Every value from the API is
 * inserted as a TEXT node, never as HTML: the server reads a client's repo, so
 * component names, page paths and CSS selectors are their content, not ours.
 */
export const COCKPIT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>parity cockpit</title>
<style>
  :root{
    --bg:#0e0f11; --panel:#16181c; --panel-2:#1c1f24; --line:#292d34;
    --ink:#e8eaed; --dim:#9aa0a8; --faint:#6b7280;
    --ok:#8CAA25; --warn:#FFC116; --bad:#e5534b; --accent:#A595FF;
    --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  }
  @media (prefers-color-scheme: light){
    :root{--bg:#fbfbfc;--panel:#fff;--panel-2:#f4f5f7;--line:#e3e5e9;--ink:#16181c;--dim:#5c636e;--faint:#8b929c}
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
    font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif}
  a{color:inherit}
  header.top{display:flex;align-items:center;gap:16px;padding:12px 20px;border-bottom:1px solid var(--line);
    position:sticky;top:0;background:var(--bg);z-index:10;flex-wrap:wrap}
  .brand{font-weight:600;letter-spacing:-.01em}
  .brand span{color:var(--faint);font-weight:400}
  nav.tabs{display:flex;gap:4px;margin-left:8px}
  nav.tabs button{background:none;border:1px solid transparent;color:var(--dim);padding:5px 11px;
    border-radius:7px;cursor:pointer;font:inherit}
  nav.tabs button[aria-selected="true"]{background:var(--panel-2);border-color:var(--line);color:var(--ink)}
  .spacer{flex:1}
  .meta{color:var(--faint);font:12px/1.4 var(--mono)}
  main{padding:20px;max-width:1600px;margin:0 auto}
  .view[hidden]{display:none}
  h2{font-size:15px;margin:0 0 12px;font-weight:600}
  .sub{color:var(--dim);margin:-8px 0 16px}

  /* stat strip */
  .stats{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:20px}
  .stat{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:11px 14px;min-width:120px}
  .stat b{display:block;font-size:20px;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
  .stat small{color:var(--faint);font-size:11px;text-transform:uppercase;letter-spacing:.05em}

  /* board */
  .lanes{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;align-items:start}
  .lane{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px}
  .lane h3{margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim);
    display:flex;justify-content:space-between;align-items:center}
  .lane h3 em{font-style:normal;color:var(--faint);font-variant-numeric:tabular-nums}
  .card{background:var(--panel-2);border:1px solid var(--line);border-radius:9px;padding:10px;margin-bottom:8px;
    cursor:pointer;text-align:left;width:100%;color:inherit;font:inherit;display:block}
  .card:hover{border-color:var(--accent)}
  .card:last-child{margin-bottom:0}
  .card .path{font-family:var(--mono);font-size:12px}
  .card .why{color:var(--dim);font-size:12px;margin-top:5px}
  .empty{color:var(--faint);font-size:12px;font-style:italic}

  .chip{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid var(--line);
    color:var(--dim);font-family:var(--mono)}
  .chip.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}
  .chip.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 40%,transparent)}
  .chip.bad{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 40%,transparent)}

  /* diff */
  .diffgrid{display:grid;grid-template-columns:280px 1fr;gap:14px;align-items:start}
  .list{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:8px;
    max-height:75vh;overflow:auto}
  .list button{display:block;width:100%;text-align:left;background:none;border:0;color:inherit;font:inherit;
    padding:8px 9px;border-radius:7px;cursor:pointer}
  .list button:hover{background:var(--panel-2)}
  .list button[aria-selected="true"]{background:var(--panel-2);box-shadow:inset 2px 0 0 var(--accent)}
  .list .name{font-family:var(--mono);font-size:12px}
  .list .row2{display:flex;gap:6px;align-items:center;margin-top:4px}

  table{width:100%;border-collapse:collapse;font-family:var(--mono);font-size:12px}
  th{text-align:left;color:var(--faint);font-weight:500;padding:6px 10px;border-bottom:1px solid var(--line);
    position:sticky;top:0;background:var(--panel);text-transform:uppercase;font-size:10px;letter-spacing:.06em}
  td{padding:6px 10px;border-bottom:1px solid color-mix(in srgb,var(--line) 55%,transparent);vertical-align:top}
  tr:last-child td{border-bottom:0}
  td.sel{color:var(--dim);word-break:break-all}
  td.prop{color:var(--ink)}
  td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .delta{font-weight:600}
  .delta.neg{color:var(--bad)}
  .delta.pos{color:var(--warn)}
  .panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
  .panel .hd{padding:11px 14px;border-bottom:1px solid var(--line);display:flex;gap:10px;align-items:center;
    flex-wrap:wrap}
  .panel .hd b{font-size:13px}
  .panel .bd{max-height:60vh;overflow:auto}
  .motion{padding:0}
  .motion li{list-style:none;padding:8px 14px;border-bottom:1px solid color-mix(in srgb,var(--line) 55%,transparent);
    display:grid;grid-template-columns:200px 150px 1fr;gap:10px;font-size:12px}
  .motion li:last-child{border-bottom:0}
  .motion .k{font-family:var(--mono);color:var(--dim);word-break:break-all}

  /* panes */
  .panes{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}
  .pane{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
  .pane .hd{padding:8px 12px;border-bottom:1px solid var(--line);font:11px/1.4 var(--mono);color:var(--dim);
    display:flex;justify-content:space-between;gap:8px}
  .pane iframe{width:100%;height:52vh;border:0;background:#fff;display:block}
  .note{background:var(--panel);border:1px dashed var(--line);border-radius:12px;padding:16px;color:var(--dim)}
  .note code{font-family:var(--mono);color:var(--ink);background:var(--panel-2);padding:1px 5px;border-radius:4px}
  .err{color:var(--bad)}
</style>
</head>
<body>
<header class="top">
  <div class="brand">parity <span id="ver"></span></div>
  <nav class="tabs" role="tablist">
    <button role="tab" data-view="board" aria-selected="true">Board</button>
    <button role="tab" data-view="diff" aria-selected="false">Diff</button>
    <button role="tab" data-view="run" aria-selected="false">Run</button>
  </nav>
  <div class="spacer"></div>
  <div class="meta" id="ctx"></div>
</header>

<main>
  <section class="view" id="view-board">
    <div class="stats" id="stats"></div>
    <h2 id="board-title">Pages</h2>
    <p class="sub" id="board-sub"></p>
    <div class="lanes" id="lanes"></div>
    <div id="shell"></div>
  </section>

  <section class="view" id="view-diff" hidden>
    <h2>Component diffs</h2>
    <p class="sub">From <code>parity bench</code> results on disk. Dirty first.</p>
    <div class="diffgrid">
      <div class="list" id="bench-list"></div>
      <div id="bench-detail"></div>
    </div>
  </section>

  <section class="view" id="view-run" hidden>
    <h2>Latest run</h2>
    <div id="run-detail"></div>
  </section>
</main>

<script>
const $ = (s, r = document) => r.querySelector(s);
const el = (t, props = {}, kids = []) => {
  const n = Object.assign(document.createElement(t), props);
  for (const k of [].concat(kids)) n.append(k);
  return n;
};
// Every value from the API lands in the DOM as TEXT, never as HTML. The server
// reads a client's repo — component names, page paths and CSS selectors are
// their content, not ours.
const txt = (v) => document.createTextNode(String(v ?? ""));

// Served at \`/legacy\` or \`/m/<id>/legacy\` (a cockpit listing several migrations):
// the API lives under the same scope.
const SCOPE = location.pathname.replace(/\/legacy\/?$/, "");
const api = async (path) => {
  const r = await fetch(SCOPE + path);
  const body = await r.json().catch(() => ({ error: "unreadable response" }));
  return { ok: r.ok, body };
};

let CTX = {};

function show(view) {
  for (const b of document.querySelectorAll("nav.tabs button"))
    b.setAttribute("aria-selected", String(b.dataset.view === view));
  for (const s of document.querySelectorAll(".view")) s.hidden = s.id !== \`view-\${view}\`;
  if (view === "diff") loadBench();
  if (view === "run") loadRun();
}
for (const b of document.querySelectorAll("nav.tabs button"))
  b.addEventListener("click", () => show(b.dataset.view));

function note(parent, msg, hint) {
  parent.replaceChildren(
    el("div", { className: "note" }, [el("div", {}, txt(msg)), hint ? el("p", {}, hint) : ""]),
  );
}

const LANES = [
  ["backlog", "Backlog"],
  ["building", "Building"],
  ["triage", "Triage"],
  ["review", "Review"],
  ["done", "Done"],
  ["skipped", "Skipped"],
];

async function loadBoard() {
  const [plan, board] = await Promise.all([api("/api/plan"), api("/api/board")]);
  const stats = $("#stats");
  if (!plan.ok) {
    stats.replaceChildren();
    note(
      $("#lanes"),
      plan.body.error || "no plan",
      el("span", {}, [
        txt("Run "),
        el("code", {}, txt("parity migrate --url <prod>")),
        txt(" first — without a plan there is no inventory, and a survey without one silently reports zero missing components."),
      ]),
    );
    return;
  }
  const p = plan.body;
  const stat = (n, label) => el("div", { className: "stat" }, [el("b", {}, txt(n)), el("small", {}, txt(label))]);
  const c = p.components || {};
  stats.replaceChildren(
    stat(\`\${c.byStatus?.done ?? 0}/\${c.total ?? 0}\`, "components done"),
    stat(c.byStatus?.pending ?? 0, "pending"),
    stat(\`\${p.provenance?.library ?? 0}/\${(p.provenance?.library ?? 0) + (p.provenance?.built ?? 0)}\`, "from library"),
    stat(p.touches ?? 0, "human touches"),
  );
  $("#board-sub").replaceChildren(
    txt(\`\${p.url}\${p.target ? \` → \${p.target}\` : ""} · \${board.ok ? board.body.sampled : 0} pages sampled\`),
  );

  if (!board.ok) return note($("#lanes"), board.body.error || "no board");
  const lanes = $("#lanes");
  lanes.replaceChildren();
  const cards = board.body.columns || {};
  for (const [key, label] of LANES) {
    const items = cards[key] || [];
    if (!items.length && (key === "skipped" || key === "triage")) continue;
    const lane = el("div", { className: "lane" }, [
      el("h3", {}, [txt(label), el("em", {}, txt(items.length))]),
    ]);
    if (!items.length) lane.append(el("div", { className: "empty" }, txt("nothing here")));
    for (const item of items) {
      const btn = el("button", { className: "card", type: "button" }, [
        el("div", { className: "path" }, txt(item.path)),
      ]);
      const counts = item.counts || {};
      // blockers is page-scope only, by design: globals block every page, so
      // repeating them per card is noise. They show in the Shell strip instead.
      const why = item.blockers?.length
        ? \`blocked by \${item.blockers.join(", ")}\`
        : counts.validate
          ? \`\${counts.validate} to validate\`
          : item.ready
            ? "nothing left to build or validate"
            : "";
      const meta = el("div", { className: "row2", style: "margin-top:6px" }, [
        el("span", { className: "chip" }, txt(item.kind)),
      ]);
      if (counts.build) meta.append(el("span", { className: "chip bad" }, txt(\`\${counts.build} to build\`)));
      if (counts["as-is"]) meta.append(el("span", { className: "chip" }, txt(\`\${counts["as-is"]} as-is\`)));
      if (counts.upgrade) meta.append(el("span", { className: "chip warn" }, txt(\`\${counts.upgrade} upgrade\`)));
      if (why) btn.append(el("div", { className: "why" }, txt(why)));
      btn.append(meta);
      btn.addEventListener("click", () => loadPage(item.path));
      lane.append(btn);
    }
    lanes.append(lane);
  }

  const shellItems = board.body.shell || [];
  const noPage = board.body.unassigned || [];
  const extra = $("#shell");
  extra.replaceChildren();
  const strip = (title, list, hint) => {
    if (!list.length) return;
    const box = el("div", { className: "lane", style: "margin-top:14px" }, [
      el("h3", {}, [txt(title), el("em", {}, txt(list.length))]),
      el("p", { className: "why", style: "margin:0 0 8px" }, txt(hint)),
    ]);
    for (const s of list)
      box.append(el("span", { className: "chip", style: "margin:0 4px 4px 0" }, txt(s.name ?? s)));
    extra.append(box);
  };
  strip("Shell", shellItems, "Globals. They block every page at once, so they are reported once instead of on each card.");
  strip("No page", noPage, "Components the code defines that no sampled page uses. Listed rather than hidden: real work with no lane.");
}

async function loadPage(path) {
  const r = await api(\`/api/page?path=\${encodeURIComponent(path)}\`);
  show("diff");
  const box = $("#bench-detail");
  if (!r.ok) return note(box, r.body.error || "no worksheet");
  const w = r.body;
  const DISP = { build: "bad", validate: "warn", upgrade: "warn", "as-is": "", settled: "ok" };
  const rows = (w.tasks || []).map((t) =>
    el("tr", {}, [
      el("td", { className: "prop" }, txt(t.name)),
      el("td", {}, el("span", { className: \`chip \${DISP[t.disposition] ?? ""}\`}, txt(t.disposition))),
      el("td", { className: "sel" }, txt(t.against ? \`\${t.against.kind}: \${t.against.url}\` : "")),
      // The worksheet already built the command; showing it is what makes this
      // a place to work from rather than a status page.
      el("td", { className: "sel" }, txt(t.command || t.note || "")),
    ]),
  );
  box.replaceChildren(
    el("div", { className: "panel" }, [
      el("div", { className: "hd" }, [
        el("b", {}, txt(path)),
        el("span", { className: \`chip \${w.ready ? "ok" : "warn"}\` }, txt(w.ready ? "ready" : "not ready")),
      ]),
      el("div", { className: "bd" }, [
        el("table", {}, [
          el("thead", {}, el("tr", {}, [
            el("th", {}, txt("component")),
            el("th", {}, txt("disposition")),
            el("th", {}, txt("measured against")),
            el("th", {}, txt("command")),
          ])),
          el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colSpan: 4 },
            // Not the same as "nothing to do": the capture saw no components on
            // this page, so its scope is unconfirmed. That is the triage lane.
            txt("the capture recorded no components for this page — scope unconfirmed, not done")))),
        ]),
      ]),
    ]),
  );
}

async function loadBench() {
  const list = $("#bench-list");
  const r = await api("/api/bench");
  if (!r.ok || !r.body.length) {
    list.replaceChildren(el("div", { className: "empty", style: "padding:10px" }, txt("no bench results yet")));
    note(
      $("#bench-detail"),
      "Nothing benched yet.",
      el("span", {}, [
        txt("Run "),
        el("code", {}, txt("parity bench --component <Name> --prod <ref> --cand <target>")),
        txt(" — it writes one JSON per component into the bench dir this cockpit is watching."),
      ]),
    );
    return;
  }
  list.replaceChildren();
  for (const b of r.body) {
    const btn = el("button", { type: "button", "aria-selected": "false" }, [
      el("div", { className: "name" }, txt(b.component)),
      el("div", { className: "row2" }, [
        el("span", { className: \`chip \${b.clean ? "ok" : "bad"}\` }, txt(b.clean ? "clean" : \`\${b.deltas} deltas\`)),
        b.motionFindings ? el("span", { className: "chip warn" }, txt(\`\${b.motionFindings} motion\`)) : "",
        el("span", { className: "chip" }, txt(b.viewport)),
      ]),
    ]);
    btn.addEventListener("click", () => {
      for (const o of list.querySelectorAll("button")) o.setAttribute("aria-selected", "false");
      btn.setAttribute("aria-selected", "true");
      loadBenchResult(b.file);
    });
    list.append(btn);
  }
  list.querySelector("button")?.click();
}

async function loadBenchResult(file) {
  const box = $("#bench-detail");
  const r = await api(\`/api/bench/result?file=\${encodeURIComponent(file)}\`);
  if (!r.ok) return note(box, r.body.error || "unreadable");
  const d = r.body;
  const deltas = d.geometry?.deltas || [];
  const rows = deltas.map((x) =>
    el("tr", {}, [
      el("td", { className: "sel" }, txt(x.key)),
      el("td", { className: "prop" }, txt(x.prop)),
      el("td", { className: "num" }, txt(x.prod)),
      el("td", { className: "num" }, txt(x.cand)),
      el("td", {
        className: \`num delta \${x.deltaPx == null ? "" : x.deltaPx < 0 ? "neg" : "pos"}\`,
      }, txt(x.deltaPx == null ? "—" : (x.deltaPx > 0 ? \`+\${x.deltaPx}\` : x.deltaPx))),
    ]),
  );

  const kids = [
    el("div", { className: "panel" }, [
      el("div", { className: "hd" }, [
        el("b", {}, txt(\`Component \${d.component}\`)),
        el("span", { className: \`chip \${d.clean ? "ok" : "bad"}\` }, txt(d.clean ? "clean" : \`\${deltas.length} deltas left\`)),
        el("span", { className: "chip" }, txt(d.viewport)),
        d.geometry?.truncated ? el("span", { className: "chip warn" }, txt("truncated — absence is not proof")) : "",
      ]),
      el("div", { className: "bd" }, [
        el("table", {}, [
          el("thead", {}, el("tr", {}, [
            el("th", {}, txt("selector")),
            el("th", {}, txt("property")),
            el("th", { style: "text-align:right" }, txt("prod")),
            el("th", { style: "text-align:right" }, txt("cand")),
            el("th", { style: "text-align:right" }, txt("Δ")),
          ])),
          el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colSpan: 5 }, txt("geometry clean")))),
        ]),
      ]),
    ]),
  ];

  const findings = d.motion?.findings || [];
  if (findings.length) {
    const ul = el("ul", { className: "motion" });
    for (const f of findings)
      ul.append(el("li", {}, [
        el("span", { className: "k" }, txt(f.key)),
        el("span", { className: \`chip \${f.kind.startsWith("missing") ? "bad" : "warn"}\` }, txt(f.kind)),
        el("span", {}, txt(f.detail)),
      ]));
    kids.push(el("div", { className: "panel", style: "margin-top:14px" }, [
      el("div", { className: "hd" }, [el("b", {}, txt("Motion")), el("span", { className: "chip bad" }, txt(\`\${findings.length} findings\`))]),
      ul,
    ]));
  }

  // Side-by-side only when both URLs are known: an iframe pointed at nothing
  // renders a browser error page that reads like a broken candidate.
  if (CTX.prodUrl && CTX.candUrl) {
    const pane = (label, url) =>
      el("div", { className: "pane" }, [
        el("div", { className: "hd" }, [el("span", {}, txt(label)), el("span", {}, txt(url))]),
        el("iframe", { src: \`/proxy?url=\${encodeURIComponent(url)}\`, loading: "lazy", referrerPolicy: "same-origin" }),
      ]);
    kids.push(el("div", { className: "panes" }, [pane("prod", CTX.prodUrl), pane("cand", CTX.candUrl)]));
  }
  box.replaceChildren(...kids);
}

async function loadRun() {
  const box = $("#run-detail");
  const r = await api("/api/run");
  if (!r.ok) {
    return note(box, r.body.error || "no runs", el("span", {}, [
      txt("Run "), el("code", {}, txt("parity run --prod <url> --cand <url>")), txt(" to produce one."),
    ]));
  }
  const run = r.body;
  const v = run.verdict || {};
  const cls = v.status === "pass" ? "ok" : v.status === "fail" ? "bad" : "warn";
  const trend = run.previousRun ? \` (\${run.previousRun.scoreDelta >= 0 ? "+" : ""}\${run.previousRun.scoreDelta} vs previous)\` : "";
  const checkRows = (run.checks || []).map((c) =>
    el("tr", {}, [
      el("td", { className: "prop" }, txt(c.name)),
      el("td", {}, el("span", { className: \`chip \${c.status === "pass" ? "ok" : c.status === "fail" ? "bad" : "warn"}\` }, txt(c.status))),
      el("td", { className: "num" }, txt(c.issues)),
      el("td", { className: "sel" }, txt(c.summary)),
    ]),
  );
  box.replaceChildren(
    el("div", { className: "stats" }, [
      el("div", { className: "stat" }, [el("b", {}, txt(\`\${v.score ?? "?"}\${trend}\`)), el("small", {}, txt("score"))]),
      el("div", { className: "stat" }, [el("b", {}, txt(v.critical ?? 0)), el("small", {}, txt("critical"))]),
      el("div", { className: "stat" }, [el("b", {}, txt(v.high ?? 0)), el("small", {}, txt("high"))]),
      el("div", { className: "stat" }, [el("b", {}, txt(\`\${v.checksPassed ?? 0}/\${v.checksRun ?? 0}\`)), el("small", {}, txt("checks passed"))]),
    ]),
    el("div", { className: "panel" }, [
      el("div", { className: "hd" }, [
        el("b", {}, txt(run.id)),
        el("span", { className: \`chip \${cls}\` }, txt(v.status ?? "?")),
        el("span", { className: "chip" }, txt(new Date(run.timestamp).toLocaleString())),
      ]),
      el("div", { className: "bd" }, [
        el("table", {}, [
          el("thead", {}, el("tr", {}, [
            el("th", {}, txt("check")), el("th", {}, txt("status")),
            el("th", { style: "text-align:right" }, txt("issues")), el("th", {}, txt("summary")),
          ])),
          el("tbody", {}, checkRows),
        ]),
      ]),
    ]),
  );
}

(async () => {
  const r = await api("/api/context");
  CTX = r.ok ? r.body : {};
  $("#ctx").replaceChildren(txt(\`\${CTX.planDir ?? ""}\`));
  const s = await api("/api/state");
  if (s.ok) $("#ver").replaceChildren(txt(\`· \${s.body.phase ?? ""}\${s.body.stage ? \` / \${s.body.stage}\` : ""}\`));
  loadBoard();
})();
</script>
</body>
</html>
`;
