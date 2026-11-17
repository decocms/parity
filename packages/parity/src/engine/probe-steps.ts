import type { Page } from "playwright";

/**
 * The interaction sequence of `parity probe`: clicks, typing and option choices run, in the order
 * given, on a page BEFORE the read. Same sequence on both sides; a step that fails on one side
 * makes that side's read not-judged (a side that never got to the state cannot be compared, and an
 * empty read there would look like a defect, or worse, like a match).
 */

export type StepKind = "click" | "click-text" | "click-role" | "type" | "select-option";

export interface ProbeStep {
  kind: StepKind;
  arg: string;
}

export interface StepFailure {
  /** 1-based, as a human counts. */
  index: number;
  step: string;
  error: string;
}

export interface StepsRun {
  ran: number;
  failed?: StepFailure;
  /** Steps that changed the URL's path or query. */
  navigations: Array<{ atStep: number; from: string; to: string }>;
}

export const describeStep = (s: ProbeStep): string => `--${s.kind} ${s.arg}`;

/**
 * Commander keeps one array per option, so the relative order of `--click a --type b --click c` is
 * lost. One shared list, appended to by every step option's parser, keeps argument order.
 */
export function stepCollector(): {
  steps: ProbeStep[];
  collect: (kind: StepKind) => (value: string, previous?: string) => string;
} {
  const steps: ProbeStep[] = [];
  return {
    steps,
    collect: (kind) => (value) => {
      steps.push({ kind, arg: value });
      return value;
    },
  };
}

/** `css=text` / `css=value`: split at the first `=` outside square brackets. */
export function splitTarget(arg: string): { target: string; value: string } | null {
  // The selector may hold `=` (`input[name=q]`) and so may the value: only a `=` outside square
  // brackets separates them.
  let depth = 0;
  for (let i = 0; i < arg.length; i++) {
    const c = arg[i];
    if (c === "[") depth++;
    else if (c === "]") depth = Math.max(0, depth - 1);
    else if (c === "=" && depth === 0) return { target: arg.slice(0, i), value: arg.slice(i + 1) };
  }
  return null;
}

/** `role:accessible name`; the role is a word, so the first `:` splits. */
export function splitRole(arg: string): { role: string; name: string } | null {
  const i = arg.indexOf(":");
  if (i <= 0) return null;
  return { role: arg.slice(0, i).trim(), name: arg.slice(i + 1).trim() };
}

/** Reject malformed steps before any browser starts. */
export function validateSteps(steps: ProbeStep[]): string | null {
  for (const s of steps) {
    if (s.kind === "type" || s.kind === "select-option") {
      const t = splitTarget(s.arg);
      if (!t || !t.target)
        return `${describeStep(s)}: expected <css>=<${s.kind === "type" ? "text" : "value|label"}>`;
    }
    if (s.kind === "click-role" && !splitRole(s.arg))
      return `${describeStep(s)}: expected <role>:<accessible name>`;
  }
  return null;
}

const pathAndSearch = (u: string): string => {
  try {
    const x = new URL(u);
    return x.pathname + x.search;
  } catch {
    return u;
  }
};

const STEP_TIMEOUT = 5_000;
export const TYPE_DELAY_MS = 60;
const SETTLE_MS = 500;

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
  await page.waitForTimeout(SETTLE_MS).catch(() => undefined);
}

async function runOne(page: Page, s: ProbeStep): Promise<void> {
  switch (s.kind) {
    case "click":
      if (s.arg.startsWith("text:")) {
        await page.getByText(s.arg.slice(5)).first().click({ timeout: STEP_TIMEOUT });
      } else {
        await page.locator(s.arg).first().click({ timeout: STEP_TIMEOUT });
      }
      return;
    case "click-text":
      await page.getByText(s.arg).first().click({ timeout: STEP_TIMEOUT });
      return;
    case "click-role": {
      const r = splitRole(s.arg) as { role: string; name: string };
      await page
        .getByRole(r.role as Parameters<Page["getByRole"]>[0], { name: r.name })
        .first()
        .click({ timeout: STEP_TIMEOUT });
      return;
    }
    case "type": {
      const t = splitTarget(s.arg) as { target: string; value: string };
      // Char by char with a delay: autocomplete listens to key events and debounces on them.
      await page.locator(t.target).first().pressSequentially(t.value, {
        delay: TYPE_DELAY_MS,
        timeout: STEP_TIMEOUT,
      });
      return;
    }
    case "select-option": {
      const t = splitTarget(s.arg) as { target: string; value: string };
      await page
        .locator(t.target)
        .first()
        .selectOption([{ value: t.value }, { label: t.value }], { timeout: STEP_TIMEOUT });
      return;
    }
  }
}

/** Runs the steps in order, stops at the first failure. Never throws. */
export async function runSteps(page: Page, steps: ProbeStep[]): Promise<StepsRun> {
  const run: StepsRun = { ran: 0, navigations: [] };
  for (const [i, s] of steps.entries()) {
    const before = page.url();
    try {
      await runOne(page, s);
      await settle(page);
    } catch (err) {
      run.failed = {
        index: i + 1,
        step: describeStep(s),
        error: ((err as Error).message ?? String(err)).split("\n")[0]?.slice(0, 200) ?? "failed",
      };
      return run;
    }
    run.ran++;
    const after = page.url();
    if (pathAndSearch(after) !== pathAndSearch(before)) {
      run.navigations.push({
        atStep: i + 1,
        from: pathAndSearch(before),
        to: pathAndSearch(after),
      });
    }
  }
  return run;
}
