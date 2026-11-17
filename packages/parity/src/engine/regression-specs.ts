import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Issue } from "../types/schema.ts";

/**
 * Run the store's regression suite — the Playwright tests the sweeper wrote for past bugs, which
 * the board's agent committed to `tests/qa/` with each fix — against the swept site.
 *
 * A card fixes a bug once; this is what keeps it fixed. A test that passed when its fix merged
 * and fails now is a regression, filed `high` with the test's own name and error.
 *
 * Uses the repo's own `@playwright/test` (the specs import it, and Node resolves it from their
 * directory), so `repoDir` must be an installed checkout. `BASE_URL` is how each spec finds the
 * site; the sweeper writes them against `baseURL`, never a hardcoded host.
 */
export function runRegressionSpecs(repoDirArg: string, baseUrl: string): unknown | null {
  // Absolute: the runner spawns with cwd = repoDir AND passes the config path, so a relative
  // `--specs ../repo` was resolved twice ("…/.context/.context/repo/tests/qa/…") and the suite
  // reported "nothing ran".
  const repoDir = resolve(repoDirArg);
  const dir = join(repoDir, "tests", "qa");
  if (!existsSync(dir)) return null;
  // The suite's config lives in tests/qa (it is what sets baseURL from BASE_URL); run from the
  // repo root without -c and Playwright never finds it, so every goto("/…") is an invalid URL.
  // The store pins its own @playwright/test; its browser build is not the one parity uses. Without
  // this every test died at browserType.launch and was filed as a "Regressão" — six high cards for
  // a missing binary. Idempotent: a no-op when the build is already there.
  spawnSync("npx", ["playwright", "install", "chromium"], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 10 * 60_000,
  });
  const config = join(dir, "playwright.config.ts");
  const args = existsSync(config)
    ? ["playwright", "test", "-c", config, "--reporter=json"]
    : ["playwright", "test", "tests/qa", "--reporter=json"];
  const res = spawnSync("npx", args, {
    cwd: repoDir,
    env: { ...process.env, BASE_URL: baseUrl, CI: "1" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15 * 60_000,
  });
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { errors: [{ message: (res.stderr || res.stdout || "no output").slice(0, 500) }] };
  }
}

const SETUP_FAILURE =
  /Executable doesn't exist|browserType\.launch|Cannot find module|ERR_MODULE_NOT_FOUND|Please run the following command to download new browsers/i;

interface PwResult {
  status?: string;
  error?: { message?: string };
}
interface PwSpec {
  title: string;
  file?: string;
  tests?: { results?: PwResult[] }[];
}
interface PwSuite {
  title?: string;
  file?: string;
  specs?: PwSpec[];
  suites?: PwSuite[];
}

function* specsOf(suite: PwSuite): Generator<PwSpec & { file?: string }> {
  for (const s of suite.specs ?? []) yield { ...s, file: s.file ?? suite.file };
  for (const child of suite.suites ?? []) yield* specsOf(child);
}

/**
 * Playwright JSON report → issues. Pure, exported for the test.
 *
 * A suite that ran nothing is `inconclusive`, never a pass: a missing install, a config that
 * matched no file, or a crash before the first test all print "0 failed", which is exactly the
 * green a regression gate must not show when it compared nothing.
 */
export function regressionIssues(report: unknown): Issue[] {
  const r = (report ?? {}) as { suites?: PwSuite[]; errors?: { message?: string }[] };
  const specs = (r.suites ?? []).flatMap((s) => [...specsOf(s)]);
  const ran = specs.filter((s) =>
    (s.tests ?? []).some((t) => (t.results ?? []).some((x) => x.status && x.status !== "skipped")),
  );
  if (ran.length === 0) {
    const why = r.errors?.[0]?.message?.split("\n")[0] ?? "no test ran";
    return [
      {
        id: "sweep:regression:none-ran",
        severity: "high",
        category: "functional",
        check: "regression-spec",
        summary: `Suíte de regressão (tests/qa) não executou nenhum teste — ${why.slice(0, 160)}`,
        inconclusive: true,
      },
    ];
  }
  const issues: Issue[] = [];
  const setupFailures: string[] = [];
  for (const s of ran) {
    const results = (s.tests ?? []).flatMap((t) => t.results ?? []);
    const last = results[results.length - 1];
    if (!last || last.status === "passed" || last.status === "skipped") continue;
    const file = (s.file ?? "").split("/").pop() ?? "";
    // The test never reached the site: a missing browser, a launch crash, an import that does not
    // resolve. That is the runner, not a regression — said as not verified, never as a bug.
    if (SETUP_FAILURE.test(last.error?.message ?? "")) {
      setupFailures.push(
        `${file}: ${stripVTControlCharacters(last.error?.message ?? "")
          .split("\n")[0]
          ?.slice(0, 120)}`,
      );
      continue;
    }
    issues.push({
      id: `sweep:regression:${file}:${s.title}`,
      severity: "high",
      category: "functional",
      check: "regression-spec",
      summary: `Regressão: "${s.title}" voltou a falhar (${file})`,
      details: [
        "Esperado: o teste passa — ele foi escrito para um bug já corrigido e commitado junto com a correção.",
        `Observado: ${last.status}. ${stripVTControlCharacters(last.error?.message ?? "").slice(0, 600)}`,
      ].join("\n"),
      reproduction: `1. No repositório da loja: \`BASE_URL=<site> npx playwright test -c tests/qa/playwright.config.ts ${file}\`.`,
    });
  }
  if (setupFailures.length)
    issues.push({
      id: "sweep:regression:setup-failed",
      severity: "high",
      category: "functional",
      check: "regression-spec",
      summary: `Suíte de regressão: ${setupFailures.length} teste(s) não chegaram ao site (falha de setup, não do site)`,
      details: setupFailures.slice(0, 10).join("\n"),
      inconclusive: true,
    });
  return issues;
}
