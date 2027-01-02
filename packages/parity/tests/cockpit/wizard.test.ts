import { describe, expect, it } from "vitest";
import {
  type Ctx,
  type Form,
  OPTION_KEYS,
  PRESETS,
  applyPreset,
  brandOf,
  buildIntake,
  changedOptions,
  contractWords,
  deriveKind,
  detected,
  emptyForm,
  foundLine,
  latest,
  launchNoteQuery,
  matchStoreRows,
  missing,
  newRepoName,
  optimizeBlocked,
  otherStore,
  recommendedTarget,
  summary,
  toUrl,
} from "../../../cockpit/src/lib/wizard.ts";
import { S } from "../../../cockpit/src/lib/strings.ts";
import { detectFromPage } from "../../src/intake/detect.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { listTargets } from "../../src/migrate/targets/index.ts";

/** A VTEX IO store read by the detection, headed for FastStore: the case the form is shaped around. */
const io = (over: Partial<Form> = {}): Form => ({ ...emptyForm(), prodUrl: "https://www.acme.com.br/", brand: "acme", platform: "vtex-io", targetId: "faststore-v4", ...over });
const ready: Ctx = { detection: "done", needsToken: false, blocked: null };

describe("presets are a table over existing options", () => {
  it("as-is is the default: keeps navigation, rendering and markup, nothing changed", () => {
    const f = emptyForm();
    expect(f.preset).toBe("as-is");
    expect(f).toMatchObject({ navigation: "as-source", rendering: "as-source", markup: "as-source" });
    expect(changedOptions(f)).toEqual([]);
  });
  it("faster frees navigation, rendering and markup; figma is a redesign", () => {
    expect(applyPreset(io(), "faster")).toMatchObject({ preset: "faster", navigation: "decide", rendering: "free", markup: "free", designMode: "" });
    expect(applyPreset(io(), "figma")).toMatchObject({ preset: "figma", designMode: "redesign", markup: "free" });
    // With no live site, a design is a new site: there is nothing to redesign.
    expect(applyPreset(emptyForm(), "figma").designMode).toBe("new-site");
  });
  it("every preset sets only options that exist on the form and in the intake schema", () => {
    const keys = Object.keys(PRESETS["as-is"]);
    expect(keys.length).toBe(4);
    for (const p of Object.values(PRESETS)) expect(Object.keys(p).sort()).toEqual([...keys].sort());
    for (const k of keys) expect(OPTION_KEYS).toContain(k);
    for (const p of ["as-is", "faster", "figma"] as const) expect(parseIntake(buildIntake(applyPreset(io(), p))).errors).toEqual([]);
  });
  it("an option changed by hand counts as personalised, and choosing the preset again is the way back", () => {
    const edited = { ...applyPreset(io(), "faster"), rendering: "as-source" as const, fixRounds: "4" };
    expect(changedOptions(edited).sort()).toEqual(["fixRounds", "rendering"]);
    const back = applyPreset(edited, "faster");
    expect(changedOptions(back)).toEqual([]);
    // The store, the target and the repo are not options: a preset never touches them.
    expect(back).toMatchObject({ prodUrl: io().prodUrl, targetId: "faststore-v4", platform: "vtex-io" });
  });
  it("every preset has the hub merge by itself, and switched off a person merges (#1078)", () => {
    const presets = ["as-is", "faster", "figma", "optimize"] as const;
    expect(presets).toHaveLength(Object.keys(PRESETS).length);
    for (const p of presets) {
      // Only make it faster changes the site's own code: it is an intake only with its repository.
      const f = p === "optimize" ? io({ sourceRepo: "acme/store" }) : io();
      const i = parseIntake(buildIntake(applyPreset(f, p))).intake;
      expect(i?.autonomy?.merge, p).toBe("hub");
    }
    expect(buildIntake(io({ hubMerges: false })).autonomy).toMatchObject({ merge: "person" });
    // The migration's own repository is a fact the person ticks, and only about an existing one.
    const existing = { repoMode: "existing" as const, targetRepo: "acme/store", targetBranch: "parity/one" };
    expect(buildIntake(io({ ...existing, migrationOnly: true })).target).toMatchObject({ migrationOnly: true });
    expect(buildIntake(io({ migrationOnly: true })).target).not.toHaveProperty("migrationOnly");
    expect(buildIntake(io({ ...existing })).target).not.toHaveProperty("migrationOnly");
  });
  it("the spending ceiling: empty is no ceiling and says so; a typed amount reaches the intake as dollars", () => {
    expect(emptyForm().maxUsd).toBe("");
    expect(buildIntake(io()).budget).not.toHaveProperty("maxUsd");
    expect(contractWords(io()).join(" ")).toContain("sem teto de gasto");
    for (const [typed, usd] of [["80", 80], ["50,5", 50.5], ["US$ 120", 120]] as const) {
      const i = parseIntake(buildIntake(io({ maxUsd: typed }))).intake;
      expect(i?.budget?.maxUsd, typed).toBe(usd);
    }
    expect(contractWords(io({ maxUsd: "80" })).join(" ")).toContain("gasto total até US$ 80 (preço de tabela)");
    // A limit that cannot be read stops the start: it must never launch as "no ceiling".
    for (const bad of ["oitenta", "1.000", "-5", "0"])
      expect(missing(io({ maxUsd: bad }), ready), bad).toMatchObject({ field: "maxUsd" });
    expect(missing(io({ maxUsd: "80" }), ready)).toBeNull();
    expect(changedOptions(io({ maxUsd: "80" }))).toEqual(["maxUsd"]);
  });
  it("the backend sees the options the preset set, never a preset name", () => {
    const i = parseIntake(buildIntake(applyPreset(io(), "faster"))).intake;
    expect(i?.scope).toMatchObject({ navigation: "decide", rendering: "free", markup: "free" });
    expect(JSON.stringify(i)).not.toContain("faster");
  });
});

describe("the kind is derived, never asked", () => {
  it("from source, target, design and the platform the target puts the store on", () => {
    expect(deriveKind(io())).toBe("storefront-replatform");
    expect(deriveKind(io({ platform: "deco-fresh", targetId: "tanstack-deco" }))).toBe("framework");
    expect(deriveKind(io({ platform: "deco-fresh", targetId: "faststore-v4" }))).toBe("storefront-replatform");
    expect(deriveKind(io({ platform: "faststore", targetId: "faststore-v4" }))).toBe("commerce-backend-swap");
    expect(deriveKind(io({ platform: "deco-tanstack", targetId: "tanstack-deco" }))).toBe("commerce-backend-swap");
    expect(deriveKind({ ...applyPreset(emptyForm(), "figma"), designFile: "/x.fig", targetId: "tanstack-deco" })).toBe("new-site");
    // A redesign of a live store is the store's kind, not a new site.
    expect(deriveKind({ ...applyPreset(io(), "figma"), designFile: "/x.fig" })).toBe("storefront-replatform");
  });
  it("cannot tell without a platform or a target: left out, for discovery to ask", () => {
    expect(deriveKind(io({ platform: "unknown" }))).toBe("");
    expect(deriveKind(io({ targetId: "" }))).toBe("");
    expect(buildIntake(io({ platform: "unknown" })).kind).toBeUndefined();
  });
  it("a kind set under the options wins over the derived one", () => {
    expect(buildIntake(io({ kind: "commerce-backend-swap", commerce: "vtex" })).kind).toBe("commerce-backend-swap");
    expect(buildIntake(io()).kind).toBe("storefront-replatform");
  });
});

describe("form -> intake", () => {
  it("is accepted by the real intake schema, for every registered target", () => {
    const targets = listTargets();
    expect(targets.length).toBeGreaterThan(1);
    for (const t of targets) expect(parseIntake(buildIntake(io({ targetId: t.id, commerce: "vtex" }))).errors, t.id).toEqual([]);
  });
  it("an empty code field is the statement 'no code', and a typed one is read-only code", () => {
    expect(buildIntake(io()).source).toEqual({ stack: "vtex-io", codeAccess: "none" });
    expect(buildIntake(io({ sourceRepo: "acme/store" })).source).toEqual({ stack: "vtex-io", codeAccess: "repo", repo: "acme/store" });
  });
  it("deco TanStack is not a source.stack word: it is sent as other, and the kind still knows it", () => {
    const i = buildIntake(io({ platform: "deco-tanstack", targetId: "faststore-v4" })) as { source: { stack: string } };
    expect(i.source.stack).toBe("other");
    expect(parseIntake(i).errors).toEqual([]);
  });
  it("a new repository is authorised by its full name; an existing one sends repo and branch, and creates nothing", () => {
    const fresh = buildIntake(io()) as { target: Record<string, unknown>; autonomy: { authorized?: string[] } };
    expect(fresh.target.repo).toBeUndefined();
    expect(fresh.autonomy.authorized).toEqual(["create-repo:deco-sites/acme-faststore"]);
    expect((buildIntake(io({ newRepo: "acme/new-store" })) as typeof fresh).autonomy.authorized).toEqual(["create-repo:acme/new-store"]);
    const there = parseIntake(buildIntake(io({ repoMode: "existing", targetRepo: "acme/store", targetBranch: "parity/migration" }))).intake;
    expect(there?.target).toMatchObject({ repo: "acme/store", branch: "parity/migration" });
    expect(there?.autonomy?.authorized).toBeUndefined();
  });
  it("a design is in the intake only with the Figma preset", () => {
    const staged = { designFile: "/hub/drafts/acme.fig", designName: "Acme.fig", designFrames: ["0:2"] };
    expect((buildIntake(io(staged)) as { source: { design?: unknown } }).source.design).toBeUndefined();
    const fig = buildIntake({ ...applyPreset(io(), "figma"), ...staged }) as { source: { design: unknown } };
    expect(fig.source.design).toEqual({ file: "/hub/drafts/acme.fig", frames: ["0:2"], mode: "redesign" });
    const only = parseIntake(buildIntake({ ...applyPreset(emptyForm(), "figma"), ...staged, targetId: "tanstack-deco" }));
    expect(only.errors).toEqual([]);
    expect(only.intake?.site.prodUrl).toBeUndefined();
    expect(only.intake?.kind).toBe("new-site");
  });
  it("an unanswered number is absent, not a default nobody chose", () => {
    const i = buildIntake(io({ fixRounds: "abc", maxParallel: "-2", huntMinutes: "" })) as { budget?: unknown; autonomy: { huntMinutes?: number } };
    expect(i.budget).toBeUndefined();
    expect(i.autonomy.huntMinutes).toBeUndefined();
    expect((buildIntake(io({ huntMinutes: "0" })) as typeof i).autonomy.huntMinutes).toBe(0);
  });
});

describe("the store field", () => {
  it("an address is detected, a name is searched", () => {
    expect(toUrl("www.acme.com.br")).toBe("https://www.acme.com.br/");
    expect(toUrl("https://acme.example.com/x")).toBe("https://acme.example.com/x");
    expect(toUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
    for (const q of ["acme", "", "acme store", "ftp://acme.com"]) expect(toUrl(q), q).toBeNull();
  });
  it("the brand comes from the address", () => {
    expect(brandOf("https://www.acme.com.br/")).toBe("acme");
    expect(brandOf("http://127.0.0.1:8080/")).toBe("127.0.0.1");
  });
  it("a stale detection never overwrites the newer store", () => {
    const seq = latest();
    const first = seq.next(); // the person picks store-a; its reading starts
    const second = seq.next(); // then changes to store-b before store-a answers
    expect(seq.isCurrent(first)).toBe(false);
    expect(seq.isCurrent(second)).toBe(true);
    // Typing alone (no new reading) still makes the old answer stale.
    seq.next();
    expect(seq.isCurrent(second)).toBe(false);
  });
  it("what was found is one line, and an unknown is said as unknown", () => {
    const line = foundLine({ platform: "vtex-io", commerce: "vtex", vtexAccount: "acme", login: "platform", checkout: "platform", sitemap: { present: true, sampled: 1234 } });
    expect(line).toBe("VTEX IO · e-commerce VTEX · conta acme · login e checkout na plataforma");
    expect(foundLine({ platform: "unknown", commerce: "unknown", login: "unknown", checkout: "platform", sitemap: { present: false } })).toBe("Plataforma não reconhecida · login não deu para ver · checkout na plataforma · sem sitemap");
  });
});

describe("the organization's own list of stores, in the store field", () => {
  const rows = [
    { name: "Store B", host: "store-b.example.com", platform: "shopify" },
    { name: "Acme Calçados", host: "www.acme.example.com", platform: "vtex" },
    { name: "Bacme", host: "bacme.example.com" },
    { name: "Third", host: "third.example.com", platform: "vtex" },
  ];
  it("shows the list before anything is typed, up to the limit", () => {
    expect(matchStoreRows(rows, "")).toHaveLength(4);
    expect(matchStoreRows(rows, "  ", 2).map((r) => r.name)).toEqual(["Store B", "Acme Calçados"]);
  });
  it("narrows as the person types: what starts with it first, accents and case aside", () => {
    expect(matchStoreRows(rows, "acme").map((r) => r.name)).toEqual(["Acme Calçados", "Bacme"]);
    expect(matchStoreRows(rows, "CALCADOS").map((r) => r.name)).toEqual(["Acme Calçados"]);
    expect(matchStoreRows(rows, "vtex").map((r) => r.name)).toEqual(["Acme Calçados", "Third"]);
    // An address typed or pasted matches the host it names.
    expect(matchStoreRows(rows, "https://www.acme.example.com/p").map((r) => r.name)).toEqual(["Acme Calçados"]);
    expect(matchStoreRows(rows, "acme.example.com").map((r) => r.name)).toEqual(["Acme Calçados", "Bacme"]);
    expect(matchStoreRows(rows, "nothing-like-it")).toEqual([]);
  });
  it("no list, no suggestions: an empty list matches nothing", () => {
    expect(matchStoreRows([], "")).toEqual([]);
    expect(matchStoreRows([], "acme")).toEqual([]);
  });
});

describe("what stops Start, said on the button", () => {
  it("names the first missing thing, in the page's order", () => {
    expect(missing(emptyForm(), ready)).toEqual({ field: "store", text: "Digite a loja" });
    expect(missing(io({ platform: "" }), { ...ready, detection: "busy" })?.text).toBe("Lendo a loja…");
    expect(missing(io({ platform: "" }), { ...ready, detection: "idle" })?.text).toBe("Ler a loja");
    expect(missing(io({ platform: "" }), { ...ready, detection: "failed" })).toEqual({ field: "platform", text: "Diga a plataforma da loja" });
    expect(missing(io({ targetId: "" }), ready)).toEqual({ field: "target", text: "Escolha o destino" });
    expect(missing(io({ platform: "deco-fresh", targetId: "tanstack-deco" }), ready)?.field).toBe("code");
    expect(missing(io({ platform: "deco-fresh", targetId: "tanstack-deco", sourceRepo: "acme/site" }), ready)).toBeNull();
    expect(missing(io({ repoMode: "existing", targetRepo: "nope" }), ready)?.field).toBe("repo");
    expect(missing(io({ platform: "faststore" }), ready)).toEqual({ field: "commerce", text: "Escolha o e-commerce da nova loja" });
    expect(missing(applyPreset(io(), "figma"), ready)?.field).toBe("design");
    expect(missing(io(), { ...ready, needsToken: true })?.field).toBe("token");
    expect(missing(io(), { ...ready, blocked: "Conecte as contas" })).toEqual({ field: "blocked", text: "Conecte as contas" });
    expect(missing(io(), ready)).toBeNull();
  });
});

describe("the summary above the button", () => {
  it("says the whole run in one or two sentences, the missing code in words", () => {
    expect(summary(io(), "FastStore v4")).toBe(
      "VTEX IO para FastStore v4, igual ao atual, em repositório novo. Sem código-fonte: usamos o site no ar. Até 10 rodadas de correção por página, o número de agentes que o computador aguentar, sem pedir confirmação a cada passo.",
    );
  });
  it("counts the adjustments, names an existing repo and branch, and a supervised run", () => {
    const s = summary({ ...applyPreset(io(), "faster"), fixRounds: "4", mode: "supervised", repoMode: "existing", targetRepo: "acme/store", sourceRepo: "acme/io" }, "FastStore v4");
    expect(s).toContain("igual, só que mais rápido, com 2 ajustes");
    expect(s).toContain("na branch parity/migration de acme/store");
    expect(s).toContain("Código-fonte de acme/io, só leitura.");
    expect(s).toContain("Até 4 rodadas de correção");
    expect(s).toContain("pedindo confirmação a cada passo");
    expect(summary(emptyForm())).toContain("o destino que você escolher");
  });
  it("every count and sentence about the limits is what the intake carries, for every combination", () => {
    const ROUNDS = ["10", "4", "1", "0", "", "abc", " 10 ", "010"];
    const AGENTS = ["3", "1", "0", ""];
    const HUNT = ["30", "0", "", "15", "abc", "00"];
    const CAP = ["", "80", "  "];
    let seen = 0;
    for (const fixRounds of ROUNDS)
      for (const maxParallel of AGENTS)
        for (const huntMinutes of HUNT)
          for (const maxUsd of CAP) {
            const f = io({ fixRounds, maxParallel, huntMinutes, maxUsd });
            const at = JSON.stringify({ fixRounds, maxParallel, huntMinutes, maxUsd });
            const i = buildIntake(f) as { budget?: { fixRounds?: number; maxParallel?: number; maxUsd?: number }; autonomy?: { huntMinutes?: number } };
            const b = i.budget ?? {};
            const hunt = i.autonomy?.huntMinutes ?? 30;
            // What changed, as the run reads it, against the preset's 10 rounds, no number of agents, 30 minutes, no ceiling.
            const changed = [b.fixRounds !== 10, b.maxParallel !== undefined, hunt !== 30, b.maxUsd !== undefined].filter(Boolean).length;
            const s = summary(f, "FastStore v4");
            const words = contractWords(f).find((w) => w.startsWith("Orçamento:")) ?? "";
            expect(changedOptions(f), at).toHaveLength(changed);
            if (changed) expect(s, at).toContain(`com ${changed} ${changed === 1 ? "ajuste" : "ajustes"}`);
            else expect(s, at).not.toContain("ajuste");
            for (const text of [s, words]) {
              const r = b.fixRounds;
              expect(text, at).toMatch(r ? new RegExp(`[Aa]té ${r} ${r === 1 ? "rodada" : "rodadas"} de correção`) : /[Ss]em número de rodadas \(o loop de correção não começa sem um\)/);
              const n = b.maxParallel;
              expect(text, at).toContain(n ? `${n} ${n === 1 ? "agente" : "agentes"} ao mesmo tempo` : "o número de agentes que o computador aguentar");
              expect(text, at).not.toMatch(/undefined|abc|até 0 | 0 agentes|padrão de rodadas|Rodadas no padrão/);
              if (b.maxUsd) expect(text, at).toContain(`gasto total até US$ ${b.maxUsd}`);
              else expect(text, at).not.toContain("US$");
            }
            // The full contract says the hunt and the ceiling always; the summary only when they differ from the run as it was.
            expect(words, at).toContain(hunt === 0 ? "sem caça a defeitos" : `${hunt} minutos de caça a defeitos por rodada`);
            expect(words, at).toContain(b.maxUsd ? "ao chegar nele" : "sem teto de gasto");
            if (hunt === 0) expect(s, at).toContain("sem caça a defeitos");
            else if (hunt !== 30) expect(s, at).toContain(`${hunt} minutos de caça`);
            else expect(s, at).not.toContain("caça");
            seen++;
          }
    expect(seen).toBe(ROUNDS.length * AGENTS.length * HUNT.length * CAP.length);
    expect(seen).toBe(576);
  });
  it("the full contract names the markup rule and does not invent a site", () => {
    const text = contractWords(io(), { label: "FastStore v4", platformLogin: true }).join(" ");
    expect(text).toContain("acme (www.acme.com.br)");
    expect(text).toContain("login e checkout continuam na plataforma");
    expect(text).toContain("o HTML segue a estrutura de produção");
    expect(text).toContain("deco-sites/acme-faststore");
    const fig = contractWords({ ...applyPreset(emptyForm(), "figma"), designFile: "/x.fig", designName: "Acme.fig" }).join(" ");
    expect(fig).toContain("a partir do arquivo do Figma");
    expect(fig).not.toContain("undefined");
  });
});

describe("a launch that did not start", () => {
  it("goes to the migration with what is missing in the address, and a started one goes there clean", () => {
    expect(launchNoteQuery({ started: true })).toBe("");
    expect(launchNoteQuery({})).toBe("");
    const q = new URLSearchParams(launchNoteQuery({ started: false, step: "run", error: "no GitHub account", fix: "accounts" }).slice(1));
    expect(Object.fromEntries(q)).toEqual({ inicio: "run", falta: "accounts", motivo: "no GitHub account" });
    expect(new URLSearchParams(launchNoteQuery({ started: false, step: "contract", error: "x".repeat(900) }).slice(1)).get("motivo")?.length).toBe(400);
  });
});

describe("the recommended destination comes selected", () => {
  const url = "https://www.acme.com.br/";
  const page = '<script src="https://acme.vtexassets.com/_v/public/assets/v1/published/bundles/public/react/asset.min.js"></script><script>__RUNTIME__={"account":"acme"}</script><div class="vtex-store-components-3-x-container vtex-render-runtime"></div>';
  const read = (access: Parameters<typeof detectFromPage>[3]) => detectFromPage(url, page, {}, access);
  const none = read({ access: { repo: "none", config: "none" } });
  const typed = otherStore(emptyForm(), url);

  it("a VTEX IO store with no access goes to FastStore with decofiles, with a reason on the screen", () => {
    expect(none.platform).toBe("vtex-io");
    expect(detected(typed, none)).toMatchObject({ platform: "vtex-io", targetId: "faststore-deco-file", targetChosen: false });
    expect(detected(typed, read({ access: { repo: "yes", config: "yes" } })).targetId).toBe("faststore-v4");
    for (const t of ["faststore-deco-file", "faststore-v4"]) expect(S.form.recommendedWhy[t]).toBeTruthy();
  });
  it("the person's choice survives a later detection and another store", () => {
    const chosen = { ...typed, targetId: "tanstack-deco", targetChosen: true };
    expect(detected(chosen, none).targetId).toBe("tanstack-deco");
    expect(otherStore(detected(chosen, none), "https://www.example.com/").targetId).toBe("tanstack-deco");
  });
  it("another store takes the recommendation away until it is read, and only a VTEX IO one gets it back", () => {
    const next = otherStore(detected(typed, none), "https://www.example.com/");
    expect(next).toMatchObject({ targetId: "", platform: "", brand: "example" });
    const other = { platform: "wake", faststore: { target: "faststore-v4" } };
    expect([recommendedTarget(other), detected(next, other).targetId]).toEqual([undefined, ""]);
  });
});

describe("only make it faster (#1069)", () => {
  /** A deco TanStack site with its repository: what an optimize run needs. */
  const site = (over: Partial<Form> = {}): Form =>
    applyPreset(
      {
        ...emptyForm(),
        prodUrl: "https://www.acme.com.br/",
        brand: "acme",
        platform: "deco-tanstack",
        sourceRepo: "acme/store",
        ...over,
      },
      "optimize",
    );

  it("is not the default, and is offered only with the site's repository and a stack we support", () => {
    expect(emptyForm().preset).toBe("as-is");
    expect(optimizeBlocked(site())).toBeNull();
    expect(optimizeBlocked(site({ sourceRepo: "" }))).toBe(S.form.optimizeNeedsRepo);
    expect(optimizeBlocked(site({ platform: "vtex-io" }))).toBe(S.form.optimizeNeedsStack);
    expect(optimizeBlocked(site({ platform: "faststore" }))).toBeNull();
    expect(missing(site({ sourceRepo: "" }), ready)).toMatchObject({ field: "code" });
  });

  it("sends the site's own repository as source and target, on a branch of its own, and creates nothing", () => {
    const raw = buildIntake(
      site({ repoMode: "existing", targetRepo: "acme/other", allowCreateRepo: true }),
    );
    const i = parseIntake(raw).intake;
    expect(i).toBeDefined();
    expect(i).toMatchObject({
      kind: "optimize",
      source: { repo: "acme/store", codeAccess: "repo" },
      target: { id: "tanstack-deco", repo: "acme/store", branch: "parity/optimize" },
    });
    expect(i?.target?.branch).not.toBe("main");
    expect(i?.autonomy?.authorized).toBeUndefined();
    expect(i?.scope?.cmsContent).toBeUndefined();
    // FastStore may be either target: none is guessed.
    expect(buildIntake(site({ platform: "faststore" })).target).not.toHaveProperty("id");
  });

  it("needs no destination nor repository answer to start: the same clicks as a migration", () => {
    // No target picked, no repository mode touched: the store, its repository and this choice are enough.
    expect(missing(site({ targetId: "" }), ready)).toBeNull();
    expect(missing(site({ targetId: "" }), { ...ready, needsToken: true })).toMatchObject({
      field: "token",
    });
  });

  it("says what it does and what it leaves out, in words", () => {
    expect(summary(site())).toContain("parity/optimize");
    const words = contractWords(site()).join(" ");
    expect(words).toContain("nada é migrado");
    expect(words).toContain("de 3 a 8 páginas");
    expect(words).toContain("não medida");
    expect(words).toContain("não necessários");
  });

  it("a migration's intake is as before: no kind optimize, no branch of its own", () => {
    const i = parseIntake(buildIntake(io())).intake;
    expect(i?.kind).toBe("storefront-replatform");
    expect(i?.target).not.toHaveProperty("branch");
  });
});
