/**
 * `.parity/steps/<dispatchId>.jsonl` — everything one dispatch did, one step per line (#904).
 *
 * One writer (the process that consumes the dispatch's SDK stream) and one reader, both here. A step
 * belongs to its dispatch because it is in that dispatch's file, so two agents of the same type
 * running together cannot take each other's steps, which the attribution by name and time window of
 * `events.jsonl` allows.
 *
 * The rule the whole file serves: a step may be lost, but never in silence. Whatever is not on disk
 * shows up in the reader as a gap with a count.
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { redact, redactValue } from "../agent-runtime/redact.mjs";
import { emitEvent } from "../events.ts";
import { type CallerStep, type SdkStep, type StepAgent, mapMessage } from "./map.ts";

/** One stored step: the identity every step has, plus the fields of its type (see `map.ts`). */
export interface Step {
  dispatchId: string;
  /** Position in the dispatch, from 1. Only grows, also across a restart that resumes it. */
  seq: number;
  ts: string;
  type: string;
  toolUseId: string | null;
  parentAgent: StepAgent | null;
  /** field → its original size in bytes, for each field cut to `FIELD_CAP` (characters, not bytes). */
  truncated?: Record<string, number>;
  [field: string]: unknown;
}

/** Characters kept of any one field (an input, an output, a text), counted after redaction. */
export const FIELD_CAP = 64 * 1024;
const MAX_QUEUE_CHARS = 16 * 1024 * 1024;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
const CLOSE_ATTEMPTS = 5;

/** The id names a file, and it reaches the reader from a request: no separator, no dot. */
const DISPATCH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

export function stepsFile(dir: string, dispatchId: string): string {
  if (!DISPATCH_ID.test(dispatchId)) throw new Error("invalid dispatch id");
  return join(resolve(dir), "steps", `${dispatchId}.jsonl`);
}

// ---------------------------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------------------------

export interface StepGap {
  /** The gap sits after this seq (0 = before the first step). */
  afterSeq: number;
  /** How many steps are missing; for `corrupt-line`, at least this many. */
  count: number;
  /**
   * `steps-lost`: the writer gave them up. `missing-seq`: the numbers skip. `corrupt-line`: a line
   * that does not parse, or is not this dispatch's next step. On the last line it may be a write
   * in progress: the next read settles it.
   */
  reason: "steps-lost" | "missing-seq" | "corrupt-line";
}

function parseSteps(text: string, dispatchId: string) {
  const steps: Step[] = [];
  const gaps: StepGap[] = [];
  let lastSeq = 0;
  let corrupt = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let step: Step | null = null;
    try {
      step = JSON.parse(line) as Step;
    } catch {
      /* counted below */
    }
    if (step?.dispatchId !== dispatchId || !Number.isInteger(step.seq) || step.seq <= lastSeq) {
      corrupt++;
      continue;
    }
    const missing = step.seq - lastSeq - 1;
    if (corrupt || missing)
      gaps.push({
        afterSeq: lastSeq,
        count: Math.max(corrupt, missing),
        reason: corrupt ? "corrupt-line" : "missing-seq",
      });
    corrupt = 0;
    if (step.type === "steps-lost")
      gaps.push({ afterSeq: step.seq - 1, count: Number(step.count) || 1, reason: "steps-lost" });
    steps.push(step);
    lastSeq = step.seq;
  }
  if (corrupt) gaps.push({ afterSeq: lastSeq, count: corrupt, reason: "corrupt-line" });
  return { steps, gaps, lastSeq, tornTail: corrupt };
}

/** A step without its payload, for a list. The whole step is `readStep`. */
export interface StepSummary {
  seq: number;
  ts: string;
  type: string;
  toolUseId: string | null;
  parentAgent: StepAgent | null;
  toolName?: unknown;
  isError?: unknown;
  durationMs?: unknown;
  truncated?: true;
  /** The start of its main field, on one line. */
  summary: string;
}

function summarize(s: Step): StepSummary {
  const main = s.text ?? s.reason ?? s.output ?? s.input ?? s.event ?? s.error ?? s.sdkType ?? "";
  const line = (typeof main === "string" ? main : JSON.stringify(main)).replace(/\s+/g, " ").trim();
  return {
    seq: s.seq,
    ts: s.ts,
    type: s.type,
    toolUseId: s.toolUseId,
    parentAgent: s.parentAgent,
    ...(s.toolName !== undefined ? { toolName: s.toolName } : {}),
    ...(s.isError !== undefined ? { isError: s.isError } : {}),
    ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
    ...(s.truncated ? { truncated: true as const } : {}),
    summary: line.slice(0, 200),
  };
}

export interface StepList {
  /** `missing`: this dispatch has no file. Neither it nor `unreadable` means "it did nothing". */
  status: "ok" | "missing" | "unreadable";
  steps: StepSummary[];
  gaps: StepGap[];
  /** The next `since`. */
  lastSeq: number;
}

/**
 * The steps after `since`, and the gaps at or after it.
 * ponytail: parses the whole file on every call; keep a byte offset per cursor if a poll gets slow.
 */
export function readSteps(dir: string, dispatchId: string, since = 0): StepList {
  const { steps, gaps, ...rest } = readWholeSteps(dir, dispatchId);
  return {
    ...rest,
    steps: steps.filter((s) => s.seq > since).map(summarize),
    gaps: gaps.filter((g) => g.afterSeq >= since),
  };
}

/** Every step with its payload, for a reader that shows what the agent said and ran. */
export function readWholeSteps(
  dir: string,
  dispatchId: string,
): Omit<StepList, "steps"> & { steps: Step[] } {
  const file = stepsFile(dir, dispatchId);
  let status: StepList["status"] = "ok";
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    status = (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  const { steps, gaps, lastSeq } = parseSteps(text, dispatchId);
  // Given up, and the disk has not taken even the marker that says so.
  const unwritten = OPEN.get(file)?.unwrittenLoss ?? 0;
  if (unwritten) gaps.push({ afterSeq: lastSeq, count: unwritten, reason: "steps-lost" });
  return { status, steps, gaps, lastSeq };
}

/** One whole step, or null when the ledger has no step with that number. */
export function readStep(dir: string, dispatchId: string, seq: number): Step | null {
  const file = stepsFile(dir, dispatchId);
  if (!existsSync(file)) return null;
  return (
    parseSteps(readFileSync(file, "utf8"), dispatchId).steps.find((s) => s.seq === seq) ?? null
  );
}

// ---------------------------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------------------------

/** Ids are what steps are joined on, so an id-shaped one skips the "long random run" pattern. */
const id = (v: string | null | undefined): string | null =>
  v == null ? null : /^[\w.:-]{1,128}$/.test(v) ? v : redact(v).slice(0, 128);

/** Everything but `dispatchId` and `seq`, as the inside of a JSON object. */
function serialize(step: SdkStep | CallerStep, ts: string, extra: Record<string, unknown>): string {
  const { type, toolUseId, parentAgent, ...fields } = { ...step, ...extra } as SdkStep;
  const out: Record<string, unknown> = {
    ts,
    type,
    toolUseId: id(toolUseId),
    parentAgent: parentAgent
      ? { id: id(parentAgent.id), type: id(parentAgent.type), toolUseId: id(parentAgent.toolUseId) }
      : null,
  };
  const truncated: Record<string, number> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if ((name === "sessionId" || name === "taskId") && typeof value === "string") {
      out[name] = id(value);
      continue;
    }
    // Redact the whole value, THEN cut: half a secret is one no pattern recognises.
    const clean = redactValue(value, name);
    const text = typeof clean === "string" ? clean : (JSON.stringify(clean) ?? "");
    if (text.length > FIELD_CAP) {
      out[name] = text.slice(0, FIELD_CAP);
      truncated[name] = Buffer.byteLength(
        typeof value === "string" ? value : JSON.stringify(value),
      );
    } else out[name] = clean;
  }
  if (Object.keys(truncated).length) out.truncated = truncated;
  return JSON.stringify(out).slice(1);
}

/** All of `lines` or none: a half-written batch is cut back off, so a retry cannot repeat a step. */
function append(file: string, lines: string): void {
  const steps = dirname(file);
  mkdirSync(steps, { recursive: true });
  // The documented `.parity/*` rule covers this directory; a target repo without the rule must not
  // commit what its agents read and ran.
  const ignore = join(steps, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const fd = openSync(file, "a+", 0o600);
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    if (size) readSync(fd, last, 0, 1, size - 1);
    try {
      // A process that died mid-write left no newline: do not glue the next step to its torn line.
      writeFileSync(fd, (size && last.toString() !== "\n" ? "\n" : "") + lines);
    } catch (e) {
      ftruncateSync(fd, size);
      throw e;
    }
  } finally {
    closeSync(fd);
  }
}

interface RecorderOptions {
  retryMs?: number;
  maxQueueChars?: number;
}

/** The recorders of this process by file: one writer per dispatch, and the losses the disk refused. */
const OPEN = new Map<string, StepRecorder>();

/**
 * Open (or resume) the ledger of a dispatch. Throws only on an invalid id; from then on nothing here
 * throws or waits for the disk, because the run matters more than its record.
 */
export function openSteps(
  dir: string,
  dispatchId: string,
  opts: RecorderOptions = {},
): StepRecorder {
  const file = stepsFile(dir, dispatchId);
  const recorder = OPEN.get(file)?.reopen() ?? new StepRecorder(dir, dispatchId, file, opts);
  OPEN.set(file, recorder);
  return recorder;
}

class StepRecorder {
  /** Redacted and serialized, waiting for a disk that takes them. `seq` is given on the way out. */
  #queue: string[] = [];
  #queued = 0;
  #seq = 0;
  /** Does `#seq` account for what is on disk? Not before the first read, nor after a failed write. */
  #loaded = false;
  #closed = false;
  #lost = 0;
  /** Lost steps the disk has no `steps-lost` marker for yet. */
  #unwritten = 0;
  /** Lost steps `events.jsonl` has not been told about yet. */
  #unannounced = 0;
  #timer: NodeJS.Timeout | null = null;
  #delay: number;
  #tools = new Map<string, { at: number; toolName: unknown }>();
  #subagents = new Map<string, string | null>();

  constructor(
    private readonly dir: string,
    private readonly dispatchId: string,
    private readonly file: string,
    private readonly opts: RecorderOptions,
  ) {
    this.#delay = opts.retryMs ?? RETRY_MS;
    try {
      this.#load();
    } catch {
      /* tried again before the first write, which cannot number a step without it */
    }
  }

  reopen(): this {
    this.#closed = false;
    return this;
  }

  get unwrittenLoss(): number {
    return this.#unwritten;
  }

  /** Record one message of the SDK stream. */
  message(message: unknown): void {
    for (const step of mapMessage(message, this.#subagents)) this.#record(step);
  }

  /** Record a step the stream does not carry. */
  record(step: CallerStep): void {
    this.#record(step);
  }

  /**
   * Write what is still queued, waiting a few retries for a failing disk, then give up on the rest.
   * Always call it: a queue in memory dies with the process.
   */
  async close(): Promise<{ lost: number }> {
    for (let i = 1; i < CLOSE_ATTEMPTS && this.#queue.length + this.#unwritten; i++) {
      if (this.#drain()) break;
      await new Promise((r) => setTimeout(r, this.opts.retryMs ?? RETRY_MS));
    }
    if (this.#queue.length + this.#unwritten && !this.#drain()) {
      this.#giveUp(this.#queue.length);
      this.#announce();
      // The disk refused the step, the marker and maybe the event: stderr is what is left. The
      // recorder stays in OPEN, still retrying the marker, so this process's reader shows the gap.
      console.error(
        `[steps] dispatch ${this.dispatchId}: ${this.#lost} step(s) lost, the disk refused the write`,
      );
    } else OPEN.delete(this.file);
    this.#closed = true;
    return { lost: this.#lost };
  }

  #record(step: SdkStep | CallerStep): void {
    const now = Date.now();
    const ts = new Date(now).toISOString();
    let body: string;
    try {
      body = serialize(step, ts, this.#follow(step, now));
    } catch (e) {
      // Not JSON, or too deep to walk. Unredacted content must not be written, so only its name is.
      body = JSON.stringify({
        ts,
        type: step.type,
        toolUseId: null,
        parentAgent: null,
        unrecordable: (e as Error).name,
      }).slice(1);
    }
    this.#queue.push(body);
    this.#queued += body.length;
    let drop = 0;
    for (let over = this.#queued - (this.opts.maxQueueChars ?? MAX_QUEUE_CHARS); over > 0; drop++)
      over -= this.#queue[drop]?.length ?? over;
    // While a retry is due the disk is known bad: only queue, so the run does not pay for it.
    if (this.#timer) this.#giveUp(drop);
    else this.#drain();
  }

  /** Remember what a later step needs, and add to this one what an earlier step knew. */
  #follow(step: SdkStep | CallerStep, at: number): Record<string, unknown> {
    const { type, toolUseId, toolName, taskId, agentType } = step as SdkStep;
    if (type === "subagent-start")
      this.#subagents.set(String(taskId), (agentType as string) ?? null);
    if (!toolUseId) return {};
    if (type === "tool-start") this.#tools.set(toolUseId, { at, toolName });
    const start = type === "tool-end" ? this.#tools.get(toolUseId) : undefined;
    if (!start) return {}; // no start on record: no duration, never a zero
    this.#tools.delete(toolUseId);
    return { toolName: start.toolName, durationMs: Math.max(0, at - start.at) };
  }

  /** Where the dispatch stopped, when this process resumes one. */
  #load(): void {
    let text = "";
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const { steps, lastSeq, tornTail } = parseSteps(text, this.dispatchId);
    // The torn lines held steps: skip their numbers, so the gap is in the numbering too.
    this.#seq = Math.max(this.#seq, lastSeq + tornTail);
    this.#loaded = true;
    // Tools and subagents that were open when the last process stopped may still end in this one.
    for (const s of steps) this.#follow(s as unknown as SdkStep, Date.parse(s.ts));
  }

  /** Oldest first, so what survives is contiguous and the marker stands exactly where they were. */
  #giveUp(count: number): void {
    for (const body of this.#queue.splice(0, count)) this.#queued -= body.length;
    this.#lost += count;
    this.#unwritten += count;
    this.#unannounced += count;
  }

  /** `emitEvent` swallows a failed write; what it did not take is told again on the next retry. */
  #announce(): void {
    const count = this.#unannounced;
    if (count && emitEvent(this.dir, "steps-lost", { dispatchId: this.dispatchId, count }))
      this.#unannounced = 0;
  }

  /** Write the whole queue in order. False = still failing, and a retry is scheduled. */
  #drain(): boolean {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    try {
      if (!this.#loaded) this.#load();
      let seq = this.#seq;
      const marker = {
        ts: new Date().toISOString(),
        type: "steps-lost",
        toolUseId: null,
        parentAgent: null,
      };
      const bodies = this.#unwritten
        ? [JSON.stringify({ ...marker, count: this.#unwritten }).slice(1), ...this.#queue]
        : this.#queue;
      const head = `{"dispatchId":${JSON.stringify(this.dispatchId)},"seq":`;
      if (bodies.length) append(this.file, bodies.map((b) => `${head}${++seq},${b}\n`).join(""));
      this.#seq = seq;
      this.#queue = [];
      this.#queued = 0;
      this.#unwritten = 0;
      this.#delay = this.opts.retryMs ?? RETRY_MS;
      this.#announce();
      if (this.#closed) OPEN.delete(this.file);
      return true;
    } catch {
      this.#loaded = false;
      this.#announce();
      // unref: a failing disk must not keep the process alive. `close()` is what waits.
      this.#timer = setTimeout(() => this.#drain(), this.#delay).unref();
      this.#delay = Math.min(this.#delay * 2, MAX_RETRY_MS);
      return false;
    }
  }
}
