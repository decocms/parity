/**
 * The hub page, one self-contained document. It is served twice: as `/` for a
 * phone's browser, and as the MCP App resource `ui://parity/hub` for hosts that
 * render one. Same bytes, two transports — `call()` is the only seam: a POST to
 * `/api/tool/<NAME>` on the web, a `tools/call` over the app bridge in a host.
 *
 * Everything from the run is inserted with `textContent` (event text, task
 * text and agent prompts are arbitrary), never as markup. No framework: it is
 * a status page and a textarea.
 */
export const HUB_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0d1117">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<title>parity hub</title>
<style>
:root{color-scheme:dark;--bg:#0d1117;--card:#161b22;--line:#30363d;--fg:#e6edf3;--dim:#8b949e;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--acc:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,sans-serif;padding:env(safe-area-inset-top) 12px 40px}
main{max-width:720px;margin:0 auto}h1{font-size:17px;margin:14px 0 8px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim);margin:0 0 8px}
section,details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;margin:10px 0}
summary{cursor:pointer;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim);min-height:24px}
.alert{border-color:var(--bad);background:#3b1219;font-weight:600}.alert.warn{border-color:var(--warn);background:#2d2208}.alert.wait{border-color:var(--line);background:var(--card);font-weight:400}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}.k{color:var(--dim)}.big{font-size:30px;font-weight:700}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;border:1px solid var(--line);font-size:12px}
.high,.critical,.bad{color:var(--bad)}.medium,.warn{color:var(--warn)}.low,.ok{color:var(--ok)}
.item{padding:8px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}.item:first-of-type{border-top:0}
.t{color:var(--dim);font-size:12px}textarea,input,select{width:100%;background:var(--bg);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:10px;font:inherit}
button{background:var(--acc);color:#04111f;border:0;border-radius:8px;padding:10px 14px;font:inherit;font-weight:600;min-height:44px}button.alt{background:var(--line);color:var(--fg)}
#events,#questions,#tasks,#agents{max-height:70vh;overflow:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;margin:0;max-height:60vh;overflow:auto}.err{color:var(--bad)}
.steps{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px}.step{flex:none;padding:3px 10px;border-radius:99px;border:1px solid var(--line);font-size:12px;color:var(--dim)}
.step.current{border-color:var(--acc);color:var(--fg);font-weight:700}.step.done{border-color:var(--ok);color:var(--ok)}.step.skipped{text-decoration:line-through;opacity:.5}
.rc{padding:10px 0;border-top:1px solid var(--line)}.rc:first-child{border-top:0}
</style></head><body><main>
<h1>parity hub <span id="live" class="t"></span></h1>
<div id="alert"></div>
<section><div id="head">loading…</div></section>
<section><h2>Where the run is</h2><div id="steps" class="steps"></div><div id="rsteps" class="steps" style="margin-top:6px"></div><div id="stepnote" class="t"></div></section>
<section><h2>Owner tasks</h2>
<textarea id="task" rows="3" maxlength="8000" placeholder="What should the run do? It decides the round and tells you why."></textarea>
<div class="row" style="margin-top:8px"><button id="send">Send to the run</button><span id="sent" class="t"></span></div>
<div id="tasks"></div></section>
<section><h2>Parked questions</h2><div id="questions"></div></section>
<section><h2>Agents running</h2><div id="agents"></div></section>
<section><h2>Rounds</h2><div id="summaries"></div></section>
<section><h2>Events <label class="t"><input type="checkbox" id="all" style="width:auto"> include noise</label></h2><div id="events"></div></section>
<details><summary>Rounds</summary><div id="rounds"></div><pre id="roundText"></pre></details>
<details><summary>Hunter findings</summary><div id="hunt"></div></details>
<details><summary>Queue and cards</summary><div id="cards"></div></details>
</main><script>
"use strict";
var APP = window.parent !== window;
// Served at /lite (one migration) or /m/<id>/lite; every call is relative to that scope.
var BASE = location.pathname.replace(/\\/lite$/, "").replace(/\\/$/, "");
var MIG = null; // inside a host with several migrations: the one chosen
var $ = function (id) { return document.getElementById(id); };
function h(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = String(text); return e; }
function put(id) { var box = $(id); box.replaceChildren.apply(box, Array.prototype.slice.call(arguments, 1)); }
function ago(ts) { var m = Math.round((Date.now() - Date.parse(ts)) / 60000); return m < 1 ? "now" : m < 90 ? m + " min ago" : Math.round(m / 60) + " h ago"; }

var pending = {}, nid = 1;
function rpc(method, params) {
  return new Promise(function (res, rej) { var id = nid++; pending[id] = { res: res, rej: rej }; window.parent.postMessage({ jsonrpc: "2.0", id: id, method: method, params: params }, "*"); });
}
window.addEventListener("message", function (e) {
  var m = e.data;
  if (!m || m.jsonrpc !== "2.0" || !pending[m.id]) return;
  var p = pending[m.id]; delete pending[m.id];
  if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
});

function call(name, args) {
  var done = function (r) {
    var text = (r.content && r.content[0] && r.content[0].text) || "";
    if (r.isError) throw new Error(text);
    return name === "ROUNDS" && args && args.name ? text : JSON.parse(text);
  };
  if (APP) { var a2 = Object.assign({}, args || {}); if (MIG) a2.migration = MIG; return rpc("tools/call", { name: name, arguments: a2 }).then(done); }
  var headers = { "content-type": "application/json" }, org = document.documentElement.dataset.org;
  if (org) headers["x-parity-page-org"] = org; // 409: another tab moved the session to another organization
  return fetch(BASE + "/api/tool/" + name, { method: "POST", headers: headers, body: JSON.stringify(args || {}) })
    .then(function (r) { if (r.status === 401 || (org && r.status === 409)) { location.reload(); } return r.json(); }).then(done);
}
function fail(id, e) { put(id, h("div", "err", e.message)); }

function renderHead(o) {
  var rs = o.runState, s = o.state || {}, kids = [];
  var a = $("alert"); a.replaceChildren();
  if (rs.status !== "running") {
    var kind = { stopped: ["", "RUN STOPPED"], "no-events": ["", "NO EVENTS YET"], paused: [" warn", "PAUSED"], waiting: [" wait", "WAITING"] }[rs.status] || [" warn", rs.status.toUpperCase()];
    a.appendChild(h("section", "alert" + kind[0], kind[1] + " — " + (rs.reason || "")));
  }
  var r1 = h("div", "row");
  r1.append(h("span", "pill", s.phase || "no state"), h("span", "k", "stage " + (s.stage || "-")), h("span", "k", "round " + (s.round == null ? "-" : s.round) + (s.budget ? " / budget " + s.budget.used + " of " + s.budget.fixRounds : "")));
  // The score of record (#816), with the run it came from; the score events are only the trail.
  var sr = o.scoreOfRecord, r2 = h("div", "row");
  r2.append(
    h("span", "big", sr && sr.measured && sr.score != null ? sr.score : "-"),
    h("span", "k", !sr ? "no score yet" : !sr.measured ? sr.reason : "run " + sr.runId + (sr.caveat ? " (" + sr.caveat + ")" : "")),
  );
  var trail = h("div", "t", "scores: " + (o.scores.map(function (x) { return x.score; }).join(" → ") || "-"));
  var v = o.verdict ? h("div", "t", "last run verdict: " + o.verdict.status + " (" + o.verdict.score + ")") : null;
  var cp = h("div", "t", ((s.currentPages || []).join(", ") || s.currentPage || "").slice(0, 160));
  var live = h("div", "t", "last event " + (rs.lastEventAt ? ago(rs.lastEventAt) : "never") + " · " + o.counts.openQuestions + " open question(s) · queue " + o.counts.queue);
  put("head", r1, r2, trail, v || h("span"), cp, live);
}

function chooser(list) {
  put("head", h("div", "t", "Several migrations — pick one"), ...list.map(function (m) {
    var b = h("button", "alt", m.name + " · " + (m.runState ? m.runState.status : "unreachable"));
    b.style.margin = "6px 6px 0 0";
    b.onclick = function () { if (APP) { MIG = m.id; refresh(); } else location.href = "/m/" + m.id + "/lite"; };
    return b;
  }));
}

function renderSteps(o) {
  var mk = function (list) { return list.map(function (p) { return h("span", "step " + p.state, p.label + (p.state === "done" ? " ✓" : "")); }); };
  put("steps", ...mk(o.phases || []));
  put("rsteps", ...(o.round ? mk(o.round.steps) : []));
  put("stepnote", h("span", "", o.stepSince ? "this step running since " + ago(o.stepSince) : ""));
}

function renderSummaries(list) {
  if (!list || !list.length) return put("summaries", h("div", "t", "no round has closed yet"));
  put("summaries", ...list.slice(0, 10).map(function (r) {
    var d = h("div", "rc"), d1 = r.scoreDelta == null ? "" : " (" + (r.scoreDelta >= 0 ? "+" : "") + r.scoreDelta + ")";
    d.append(h("div", "", "Round " + r.round + (r.score == null ? "" : " — score " + r.score + d1)));
    if (r.text) d.append(h("div", "t", r.text.slice(0, 600)));
    var bits = [];
    if (r.prs && r.prs.length) bits.push("PRs " + r.prs.map(function (p) { return "#" + p.n; }).join(" "));
    if (r.cardsClosed != null || r.cardsOpened != null) bits.push("cards closed " + (r.cardsClosed || 0) + " / opened " + (r.cardsOpened || 0));
    if (r.hunt) bits.push("hunter " + (r.hunt.found || 0) + " found, " + (r.hunt.filed || 0) + " filed");
    if (bits.length) d.append(h("div", "t", bits.join(" · ")));
    (r.deferred || []).forEach(function (x) { d.append(h("div", "t", "deferred: " + x.item + " — " + x.reason)); });
    if (r.next && r.next.length) d.append(h("div", "t", "next: " + r.next.slice(0, 3).join(" · ")));
    if (r.file) { var b = h("button", "alt", "full " + r.file); b.style.marginTop = "6px"; b.onclick = function () { call("ROUNDS", { name: r.file }).then(function (t) { $("roundText").textContent = t; }); }; d.append(b); }
    return d;
  }));
}

function renderTasks(list) {
  put("tasks", ...list.slice(0, 20).map(function (t) {
    var d = h("div", "item"), meta = h("div", "t", t.status + (t.round != null ? " · round " + t.round : "") + (t.pr ? " · PR #" + t.pr : "") + " · " + ago(t.ts));
    d.append(h("div", "", t.text), meta);
    if (t.reason) d.append(h("div", "t", "why: " + t.reason));
    return d;
  }));
}

function renderQuestions(qs) {
  var open = qs.filter(function (q) { return q.status === "open"; });
  if (!open.length) return put("questions", h("div", "t", "nothing parked"));
  put("questions", ...open.map(function (q) {
    var d = h("div", "item");
    d.append(h("div", "t", q.id + " · " + (q.kind || "") + " · " + (q.phase || "")), h("div", "", q.question));
    if (q.untrusted_client_note) { var note = h("pre", "", q.untrusted_client_note); d.append(h("div", "t", "the client wrote:"), note); }
    if (q.applied) d.append(h("div", "t", "run applied: " + q.applied));
    var input = h("input"); input.placeholder = "answer or pick an option";
    var row = h("div", "row"); row.style.marginTop = "6px";
    (q.options || []).forEach(function (o) { var b = h("button", "alt", o.length > 40 ? o.slice(0, 40) + "…" : o); b.onclick = function () { input.value = o; }; row.appendChild(b); });
    var send = h("button", "", "Answer"), msg = h("span", "t");
    send.onclick = function () {
      call("ANSWER_QUESTION", { id: q.id, answer: input.value, revision: q.revision }).then(function () { msg.textContent = "sent"; refresh(); }, function (e) { msg.textContent = e.message; msg.className = "err"; });
    };
    d.append(input, row, h("div", "row"), send, msg);
    return d;
  }));
}

function renderAgents(as, lost) {
  if (!as.length) return put("agents", h("div", "t", "none" + (lost ? " · " + lost + " lost (session ended)" : "")));
  put("agents", ...as.map(function (a) {
    var d = h("div", "item"); d.append(h("div", "", a.agent + (a.component ? " [" + a.component + "]" : "") + " — " + a.task), h("div", "t", a.ageMin + " min" + (a.page ? " · " + a.page : "")));
    return d;
  }).concat(lost ? [h("div", "t", lost + " lost (session ended)")] : []));
}

function eventLine(e) {
  var d = h("div", "item"), rest = Object.keys(e).filter(function (k) { return k !== "ts" && k !== "type"; }).map(function (k) { return k + "=" + (typeof e[k] === "string" ? e[k] : JSON.stringify(e[k])); }).join(" ");
  d.append(h("div", "t", ago(e.ts) + " · " + e.type), h("div", "", rest.slice(0, 140)));
  return d;
}
function renderEvents(r) {
  put("events", ...r.events.slice(-25).reverse().map(eventLine));
}

function sev(x) { return h("span", String(x.severity || ""), (x.severity || "-") + " "); }
function renderHunt(r) {
  var head = h("div", "t", r.round == null ? "no hunt rounds" : "round " + r.round + " of " + r.rounds.join(", ") + " · not reached " + (r.notReached == null ? "-" : r.notReached));
  put("hunt", head, ...r.findings.map(function (f) { var d = h("div", "item"); d.append(sev(f), h("span", "", f.title || f.id), h("div", "t", [f.class, f.disposition].filter(Boolean).join(" · "))); return d; }));
}
function renderCards(c) {
  var items = c.queue.map(function (x) { var d = h("div", "item"); d.append(sev(x), h("span", "", String(x.card || x.title || "").slice(0, 400)), h("div", "t", [x.status, x.from, x.queueStatus ? "fila desatualizada: " + x.queueStatus : "", x.note].filter(Boolean).join(" · "))); return d; });
  c.qa.forEach(function (f) { items.push(h("div", "t", f.file + " · " + f.total + " issue(s)")); f.issues.slice(0, 15).forEach(function (i) { var d = h("div", "item"); d.append(sev(i), h("span", "", i.summary || i.id)); items.push(d); }); });
  put("cards", ...(items.length ? items : [h("div", "t", "empty")]));
}
function renderRounds(list) {
  put("rounds", ...list.slice(0, 15).map(function (r) {
    var b = h("button", "alt", r.name); b.style.margin = "0 6px 6px 0";
    b.onclick = function () { call("ROUNDS", { name: r.name }).then(function (t) { $("roundText").textContent = t; }, function (e) { $("roundText").textContent = e.message; }); };
    return b;
  }));
}

var busy = false;
function refresh() {
  if (busy) return; busy = true;
  var done = function () { busy = false; };
  call("RUN_OVERVIEW").then(function (o) {
    if (o.migrations) { chooser(o.migrations); return done(); }
    renderHead(o); renderSteps(o); renderSummaries(o.summaries); renderAgents(o.agents, o.lostAgents);
    return Promise.all([
      call("TASK_LIST").then(renderTasks, function (e) { fail("tasks", e); }),
      call("QUESTIONS").then(renderQuestions, function (e) { fail("questions", e); }),
      call("EVENTS_TAIL", { limit: 40, all: $("all").checked }).then(renderEvents, function (e) { fail("events", e); }),
      call("ROUNDS").then(renderRounds, function (e) { fail("rounds", e); }),
      call("HUNT").then(renderHunt, function (e) { fail("hunt", e); }),
      call("CARDS").then(renderCards, function (e) { fail("cards", e); })
    ]).then(done);
  }, function (e) {
    // /lite on a hub with several migrations has no migration of its own: offer them.
    if (!APP && BASE === "") return fetch("/api/migrations").then(function (r) { return r.json(); }).then(chooser, function () { fail("head", e); }).then(done);
    fail("head", e); done();
  });
}

$("send").onclick = function () {
  var t = $("task").value; if (!t.trim()) return;
  call("TASK_ADD", { text: t }).then(function () { $("task").value = ""; $("sent").textContent = "sent"; refresh(); }, function (e) { $("sent").textContent = e.message; });
};
$("all").onchange = refresh;

function start() {
  refresh();
  if (APP || !window.EventSource) { setInterval(refresh, 15000); return; }
  var es = new EventSource(BASE + "/api/stream"), t = null;
  es.onopen = function () { $("live").textContent = "● live"; };
  es.onerror = function () { $("live").textContent = "○ reconnecting"; };
  es.onmessage = function () { clearTimeout(t); t = setTimeout(refresh, 800); };
  setInterval(refresh, 60000);
}
if (APP) {
  rpc("ui/initialize", { protocolVersion: "2026-01-26", clientInfo: { name: "parity-hub", version: "1" }, appInfo: { name: "parity-hub", version: "1" }, appCapabilities: {} })
    .then(function () { window.parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*"); }, function () {})
    .then(start);
} else start();
</script></body></html>
`;
