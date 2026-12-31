/**
 * The whole path of a store we have no access to, driven for real: an invented VTEX IO store on loopback (its
 * runtime serialised in the page the way Store Framework does), an invented plain-Next template in the decofile
 * target's shape, and the hub's own steps from the detection to the first ports and the content. Only the agents are
 * scripted (scout, porters), and only what needs GitHub is stood in: `gh` answers from a script, git pushes to a
 * bare repository on disk. No network, no model call: the capture runs with `--no-llm` and no model key.
 *
 * Run it alone (`bun run test:e2e`): it starts Chromium and takes about a minute.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runContent } from "../../src/hub/content.ts";
import { confirmContract, contractView } from "../../src/hub/contract.ts";
import { runConventions } from "../../src/hub/conventions.ts";
import { readEvents } from "../../src/hub/data.ts";
import { runDiscovery } from "../../src/hub/discovery.ts";
import { type DispatchInput, type DispatchResult, dispatch } from "../../src/hub/dispatch.ts";
import { runPlan } from "../../src/hub/plan-step.ts";
import { type PortingGitHub, runPorting } from "../../src/hub/porting.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { runTemplateBootstrap } from "../../src/hub/template-bootstrap.ts";
import { runTranspile } from "../../src/hub/transpile.ts";
import { localWorker, runProcess } from "../../src/hub/worker.ts";
import { runWorkflows } from "../../src/hub/workflows.ts";
import { detectUrl } from "../../src/intake/detect.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { loadPlan } from "../../src/migrate/plan.ts";
import { registeredSections } from "../../src/migrate/vtex/decofile.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { INIT, fakeSdk, git, success } from "../hub/dispatch.rig.ts";

const CLI = resolve(__dirname, "../../src/cli.ts");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** One page of the store: its runtime's `extensions`, keyed by tree path, and the HTML Store Framework renders. */
function ioPage(
  base: string,
  root: string,
  title: string,
  body: string,
  ext: Record<string, unknown>,
) {
  const extensions = Object.fromEntries(
    Object.entries(ext).map(([k, props]) => [
      `${root}/${k}`,
      { component: `vtex.store@2.x/${k}`, props },
    ]),
  );
  const runtime = { account: "acme", extensions };
  return `<!doctype html><html><head><title>${title}</title>
<meta name="description" content="${title} at Acme">
<script src="${base}/_v/public/vtex.render-runtime.js"></script>
</head><body class="render-container">
<header class="vtex-store-header"><a href="/">Acme</a><nav><a href="/women">Women</a> <a href="/sale">Sale</a></nav></header>
<main>${body}</main>
<footer class="vtex-store-footer"><h4>Help</h4><a href="/faq">FAQ</a><p>© 2026 Acme</p></footer>
<script>window.__RUNTIME__=${JSON.stringify(runtime)};window.__STATE__={};
var checkoutUrl="https://acme.vtexcommercestable.com.br/checkout";</script>
</body></html>`;
}

function store(): Promise<{ server: Server; url: string }> {
  return new Promise((ok) => {
    let base = "";
    const shared = {
      "header.full": null,
      "header.full/menu#top": null,
      "header.full/menu#top/menu-item#a": { itemProps: { text: "Women", href: "/women" } },
      "header.full/menu#top/menu-item#b": { itemProps: { text: "Sale", href: "/sale" } },
      "footer.full": null,
      "footer.full/menu#help": { title: "Help" },
      "footer.full/menu#help/menu-item#faq": { itemProps: { text: "FAQ", href: "/faq" } },
      "footer.full/rich-text#copy": { text: "© 2026 Acme" },
    };
    const pages: Record<string, () => string> = {
      "/": () =>
        ioPage(
          base,
          "store.home",
          "Acme Store",
          `<section class="hero"><img src="/arquivos/ids/1/banner.png" alt="Summer"></section><p class="promo">Free shipping over 100</p><section class="shelf"><h2>Deals</h2><a href="/shirt-a/p">Shirt A</a></section>`,
          {
            ...shared,
            "slider-layout#banners": null,
            "slider-layout#banners/image#1": {
              src: `${base}/arquivos/ids/1/banner.png`,
              alt: "Summer",
              link: { url: "/summer" },
            },
            "rich-text#promo": { text: "Free shipping over 100" },
            "list-context.product-list#deals": {
              collection: "137",
              orderBy: "OrderByTopSaleDESC",
              maxItems: 8,
            },
            "list-context.product-list#deals/product-summary.shelf": null,
          },
        ),
      "/women": () =>
        ioPage(
          base,
          "store.search#category",
          "Women",
          `<h1>Women</h1><ul class="gallery"><li><a href="/shirt-a/p">Shirt A</a></li></ul>`,
          {
            ...shared,
            "search-result-layout": null,
            "search-result-layout/rich-text#seo": { text: "Clothes for women" },
          },
        ),
      "/shirt-a/p": () =>
        ioPage(
          base,
          "store.product",
          "Shirt A",
          `<h1 class="product-name">Shirt A</h1><button>Add to cart</button>`,
          {
            ...shared,
            "flex-layout.row#pdp": null,
            "flex-layout.row#pdp/product-name": null,
          },
        ),
    };
    const server = createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0] as string;
      if (path.endsWith(".png"))
        return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
      if (path === "/sitemap.xml")
        return res.writeHead(200, { "content-type": "application/xml" }).end(
          `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Object.keys(
            pages,
          )
            .map((p) => `<url><loc>${base}${p}</loc></url>`)
            .join("")}</urlset>`,
        );
      const page = pages[path];
      if (!page)
        return res.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
      res.writeHead(200, { "content-type": "text/html", "x-vtex-cache-status": "HIT" }).end(page());
    });
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      ok({ server, url: `${base}/` });
    });
  });
}

/** A template in the decofile target's shape, invented: plain Next files, its build a script with no install. */
function template(at: string) {
  const put = (f: string, body: string) => {
    mkdirSync(dirname(join(at, f)), { recursive: true });
    writeFileSync(join(at, f), body);
  };
  put(
    "package.json",
    `${JSON.stringify({ name: "storefront", private: true, scripts: { build: "node scripts/build.js", generate: "node scripts/build.js" } }, null, 2)}\n`,
  );
  put("yarn.lock", "# yarn lockfile v1\n");
  // The build checks what a real one would refuse: every section a decofile names is registered.
  put(
    "scripts/build.js",
    `const fs = require("fs");\nconst index = fs.readFileSync(".deco/index.ts", "utf8");\nfor (const f of fs.readdirSync(".deco/blocks")) JSON.parse(fs.readFileSync(".deco/blocks/" + f, "utf8"));\nif (!index.includes("page:")) process.exit(1);\nfs.mkdirSync(".next", { recursive: true });\nfs.writeFileSync(".next/BUILD_ID", "drive\\n");\n`,
  );
  put(
    "discovery.config.js",
    "module.exports = {\n  api: {\n    storeId: process.env.VTEX_STORE_ID || 'your-vtex-account',\n  },\n}\n",
  );
  put(
    ".deco/index.ts",
    `export default {\n  page: (input: unknown) => input,\n  "site/sections/Header.tsx": section("site/sections/Header.tsx"),\n  "site/sections/Footer.tsx": section("site/sections/Footer.tsx"),\n  "site/sections/RichText.tsx": section("site/sections/RichText.tsx"),\n}\n`,
  );
  put(
    ".deco/blocks/pages-home.json",
    '{"__resolveType":"page","name":"Home","path":"/","sections":[]}\n',
  );
  put("src/components/sections/Header.tsx", "export default function Header() { return null }\n");
  put("src/styles/tailwind.css", "@import 'tailwindcss';\n");
  put("src/app/[[...slug]]/page.tsx", "export default function Page() { return null }\n");
}

const result = (o: unknown): DispatchResult =>
  ({
    status: "done",
    dispatchId: "d-scripted",
    sessionId: null,
    costUsd: 0,
    stepsLost: 0,
    text: `PARITY_RESULT: ${JSON.stringify(o)}`,
  }) as DispatchResult;

let tmp: ReturnType<typeof makeTmpDir>;
let shop: Awaited<ReturnType<typeof store>>;
let root: string;
let remote: string;
let work: string;
let dir: string;
let bin: string;
let path: string | undefined;

beforeAll(async () => {
  tmp = makeTmpDir();
  root = realpathSync(tmp.path);
  shop = await store();
  remote = join(root, "remote.git");
  work = join(root, "target");
  dir = join(work, ".parity");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, work], { stdio: "ignore" });
  git(work, "config", "user.email", "drive@example.com");
  git(work, "config", "user.name", "drive");
  git(work, "checkout", "-q", "-B", "main");
  writeFileSync(join(work, "README.md"), "# store\n");
  git(work, "add", "README.md");
  git(work, "commit", "-qm", "Initial commit");
  git(work, "push", "-q", "origin", "main", "main:parity/migration");
  mkdirSync(dir, { recursive: true });
  template(join(root, "template"));
  // This machine has no yarn: the template's package manager, stood in by a shim that installs nothing (the
  // template has no dependency) and runs scripts with node.
  bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "yarn"),
    '#!/bin/sh\ncase "$1" in install) exit 0;; run) shift; exec npm run --silent "$@";; *) exec npm run --silent "$@";; esac\n',
    { mode: 0o755 },
  );
  // The worker that installs and runs the gates spawns with this process's PATH.
  path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
}, 30_000);
afterAll(async () => {
  process.env.PATH = path;
  await new Promise((ok) => shop?.server.close(ok));
  tmp?.cleanup();
});

/** Every environment of the drive: no model key, the yarn shim first. */
const env = () => {
  const e: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  for (const k of Object.keys(e)) if (/^ANTHROPIC|^CLAUDE_CODE_OAUTH/.test(k)) delete e[k];
  return e;
};
/** `gh` from a script; everything else for real. */
const run: Run = async (argv, o) => {
  if (argv[0] !== "gh")
    return runProcess(argv, {
      ...o,
      env: { ...env(), ...o.env, PATH: `${bin}:${process.env.PATH}` },
    });
  if (argv[1] === "api") return { exit: 0, out: "abc\n", err: "" };
  if (argv[1] === "pr" && argv[2] === "list") return { exit: 0, out: "[]", err: "" };
  return { exit: 1, out: "", err: `unscripted gh: ${argv.join(" ")}` };
};
/** The real CLI, as the hub runs it (`parityProcess`), with no model. */
const parity = async (args: string[], signal: AbortSignal) =>
  runProcess(
    [process.execPath.includes("bun") ? process.execPath : "bun", CLI, ...args, "--no-llm"],
    {
      cwd: work,
      env: env(),
      signal,
      timeoutMs: 240_000,
    },
  );
const state = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));

describe("a VTEX IO store we have no access to, into faststore-deco-file", () => {
  it("goes from the detection to the content and the first ports", async () => {
    const reached: string[] = [];
    // ---- 1. detection, and the recommendation it returns -----------------------------------------------------------
    const d = await detectUrl(shop.url, undefined, { access: { repo: "none", config: "none" } });
    expect(d.platform).toBe("vtex-io");
    expect(d.vtexAccount).toBe("acme");
    expect(d.faststore?.target).toBe("faststore-deco-file");
    reached.push("detect");

    // ---- 2. the intake the form would write, and the owner's confirmation ------------------------------------------
    const intake = {
      site: { prodUrl: shop.url },
      kind: "storefront-replatform",
      source: { codeAccess: "none", vtexAccount: d.vtexAccount },
      target: { id: d.faststore?.target, repo: "acme/store" },
      autonomy: { mode: "autonomous", decisions: "delegated" },
    };
    expect(parseIntake(intake).errors).toEqual([]);
    writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "discovery", source: { prodUrl: shop.url } }),
    );
    const confirmed = confirmContract(dir, { revision: contractView(dir).revision, by: "drive" });
    expect(confirmed.ok, JSON.stringify(confirmed)).toBe(true);
    expect(state().target.platform).toBe("faststore-deco-file");
    reached.push("contract");

    // ---- 3. discovery, scout scripted --------------------------------------------------------------------------------
    const disc = await runDiscovery(
      { dir, cwd: work },
      {
        dispatch: async () =>
          result({
            refsUsed: [],
            source: {
              kind: "vtex-io",
              dir: null,
              prodUrl: shop.url,
              liveKind: "vtex-io",
              confidence: "high",
              evidence: ["__RUNTIME__"],
              // The owner said there is no code: nothing searched, and that is the answer.
              searched: [],
            },
            siteProfile: "commerce",
            routes: null,
            milestones: [
              { id: "first", name: "First", pages: ["/", "/women", "/shirt-a/p"], flows: [] },
            ],
          }),
      },
    );
    expect(disc, JSON.stringify(disc)).toMatchObject({ status: "discovered" });
    expect(state().source).toMatchObject({ confirmed: "live-only", liveKind: "vtex-io" });
    reached.push("discovery");

    // ---- 4. plan: the real capture of the loopback store --------------------------------------------------------------
    writeFileSync(
      join(dir, "routes.json"),
      JSON.stringify({ allow: ["/", "/women", "/shirt-a/p"] }),
    );
    const plan = await runPlan({ dir }, { parity });
    expect(plan, JSON.stringify(plan)).toMatchObject({ status: "planned" });
    const host = new URL(shop.url).host;
    expect(existsSync(join(dir, "migrate", host, "blocks.json"))).toBe(true);
    expect(existsSync(join(dir, "migrate", host, "theme.css"))).toBe(true);
    reached.push("plan");

    // ---- 5. target repo (repo-setup's record, GitHub stood in) and the template ----------------------------------
    const s = state();
    s.target = { ...s.target, dir: work, branch: "parity/migration", defaultBranch: "main" };
    writeFileSync(join(dir, "migration.json"), JSON.stringify(s));
    const tpl = await runTemplateBootstrap(
      { dir },
      {
        env: env(),
        run,
        clone: async (_t, into) => {
          cpSync(join(root, "template"), into, { recursive: true });
          return null;
        },
      },
    );
    expect(tpl, JSON.stringify(tpl)).toMatchObject({
      status: "bootstrapped",
      account: "account acme (from intake) in discovery.config.js",
    });
    expect(state().conventions?.packageManager).toBe("yarn");
    reached.push("template");

    // ---- 6. conventions (scout scripted), workflows and transpile, real -------------------------------------------------
    const conv = await runConventions(
      { dir },
      {
        env: env(),
        run,
        dispatch: async () =>
          result({
            refsUsed: [],
            files: ["package.json", ".deco/index.ts"],
            rules: ["sections flat in src/components/sections"],
            gates: ["yarn run build"],
            packageManager: "yarn",
          }),
      },
    );
    expect(conv, JSON.stringify(conv)).toMatchObject({ status: "recorded" });
    expect(await runWorkflows({ dir }, { env: env(), run })).toMatchObject({ status: "done" });
    expect(await runTranspile({ dir }, { env: env(), run })).toMatchObject({ status: "none" });
    reached.push("conventions", "workflows", "transpile");

    // ---- 7. the first ports, porters scripted ------------------------------------------------------------------------
    expect(loadPlan(dir)?.components.length).toBeGreaterThan(0);
    // In parallel, as the contract allows: every porter registers its key at the same line of `.deco/index.ts`, and
    // the hub keeps both sides' entries when it lands them (`Target.landing`, #1078).
    const load = { now: 0, max: 0 };
    const prs: Array<{ pr: number; branch: string; state: "open" | "merged" | "closed" }> = [];
    const github: PortingGitHub = {
      find: async (branch) => {
        const p = prs.filter((x) => x.branch === branch).at(-1);
        return p
          ? { pr: p.pr, state: p.state, head: git(remote, "rev-parse", `refs/heads/${branch}`) }
          : null;
      },
      open: async (p) => prs.push({ branch: p.branch, pr: prs.length + 1, state: "open" }),
    };
    const files: string[] = [];
    const stop = new AbortController();
    const ported = runPorting(
      { dir, signal: stop.signal },
      {
        github,
        repoDir: work,
        admits: () => true,
        pollMs: 50,
        worker: localWorker({
          ...{ dir, repoDir: work, pollMs: 50 },
          // The scripted porter calls no model: an empty credential, so nothing leases a real one.
          credential: () => ({ label: "drive", env: {} }),
          dispatch: async (i: DispatchInput) => {
            const file = /^target_file: (.*)$/m.exec(i.prompt)?.[1] ?? "";
            // The key the content will name it by (`section-keys.ts`), registered as the target's skill says.
            const keys = /^register_as: (.*)$/m.exec(i.prompt)?.[1]?.split(", ") ?? [];
            files.push(file);
            const sdk = fakeSdk(async function* () {
              yield INIT;
              load.max = Math.max(load.max, ++load.now);
              // Long enough for the next porter to start beside it.
              await new Promise((ok) => setTimeout(ok, 300));
              const at = join(i.cwd, file);
              mkdirSync(dirname(at), { recursive: true });
              writeFileSync(at, "export default function S() { return null }\n");
              const index = join(i.cwd, ".deco/index.ts");
              const known = registeredSections(readFileSync(index, "utf8"));
              const add = keys
                .filter((k) => !known.has(k))
                .map((k) => `  "${k}": section("${k}"),\n`);
              writeFileSync(
                index,
                readFileSync(index, "utf8").replace(/}\n$/, `${add.join("")}}\n`),
              );
              git(i.cwd, "add", "-A");
              git(i.cwd, "commit", "-qm", `port ${i.task?.component}`);
              git(i.cwd, "push", "-q", "origin", "HEAD");
              yield success({
                result: 'PARITY_RESULT: {"ok": true, "provenance": "built", "notes": "ported"}',
              });
            });
            return dispatch(i, sdk.deps).finally(() => load.now--);
          },
        }),
      },
    );
    const timer = setTimeout(
      () => stop.abort(new Error("the drive's porting window ended")),
      150_000,
    );
    const out = await ported.finally(() => clearTimeout(timer));
    reached.push(`porting: ${out.end}${out.why ? ` (${out.why})` : ""}`);
    const ends = readEvents(dir)
      .filter((e) => e.type === "port-end")
      .map(
        (e) =>
          `${e.step} ${e.component ?? ""} ${e.outcome}: ${String(e.reason ?? "").slice(0, 400)}`,
      );
    console.log(ends.join("\n"));
    // Every section key ported once, under the key the content names (rows that are one key are one port), every
    // row done, the batch built green, and its PR waits for a person: the hub merges nothing on this contract, so
    // that is where a run with no one to answer stops.
    const rows = loadPlan(dir)?.components ?? [];
    expect(files.length, JSON.stringify(out)).toBeGreaterThan(0);
    expect(new Set(files).size, files.join(", ")).toBe(files.length);
    // Ported side by side, and none sent back for a conflict on the registry.
    expect(load.max).toBeGreaterThan(1);
    expect(ends.filter((e) => / conflict:/.test(e))).toEqual([]);
    for (const f of files) expect(f).toMatch(/^src\/components\/sections\/[\w/]+\.tsx$/);
    expect(files).toContain("src/components/sections/BannerCarousel.tsx");
    // The home's rows, its layout's included; the other pages are later slices.
    const onHome = new Set(loadPlan(dir)?.pages.find((p) => p.path === "/")?.components ?? []);
    const homeRows = rows.filter((r) => r.scope === "global" || onHome.has(r.name));
    expect(homeRows.length).toBeGreaterThan(0);
    expect(homeRows.filter((r) => r.status !== "done").map((r) => r.name)).toEqual([]);
    expect(out.end).toBe("waiting");
    expect(out.reason).toContain(`PR 1 with ${files.length} ported components is ready`);
    // The person merges it.
    git(remote, "update-ref", "refs/heads/parity/migration", `refs/heads/${prs[0]?.branch}`);

    // ---- 8. the content, from what the capture saw --------------------------------------------------------------------
    const content = await runContent(
      { dir },
      { env: env(), run, cms: async () => ({ exit: 1, out: "", err: "no cms" }) },
    );
    expect(content, JSON.stringify(content)).toMatchObject({
      status: "written",
      written: ["/", "/women", "/shirt-a/p"],
      unsourced: [],
    });
    const home = JSON.parse(git(remote, "show", "parity/migration:.deco/blocks/pages-home.json"));
    const homeKeys: string[] = home.sections.map((x: { __resolveType: string }) => x.__resolveType);
    expect(homeKeys).toContain("site/sections/BannerCarousel.tsx");
    // After porting and content, every key the home names, its layout's too, is registered: none renders blank.
    const registered = registeredSections(git(remote, "show", "parity/migration:.deco/index.ts"));
    const named = [...homeKeys, "site/sections/Header.tsx", "site/sections/Footer.tsx"];
    expect(named.filter((k) => !registered.has(k))).toEqual([]);
    expect(git(remote, "show", "parity/migration:discovery.config.js")).toContain("'acme'");
    const open = JSON.parse(readFileSync(join(dir, "content-open.json"), "utf8")).items;
    expect(open.length).toBeGreaterThanOrEqual(3);
    const said = open.map((o: { what: string }) => o.what).join("\n");
    expect(said).toContain("collection 137");
    expect(said).not.toContain("is not registered");
    expect(said).toMatch(/^login: /m);
    reached.push("content");
    // What the drive reached, for the report.
    writeFileSync(
      join(root, "reached.json"),
      JSON.stringify({ reached, porting: out, content, ports: files }, null, 2),
    );
    console.log(JSON.stringify({ reached, porting: out, content, ports: files.length }, null, 2));
  }, 600_000);
});
