/**
 * An approval only a person can give (#905).
 *
 * The agent runs as the same OS user as the hub: it can write any line in `questions.jsonl`, remove any
 * event, read every token on disk and run any script. So with sign-in, a yes is not a line. It is a seal
 * the hub makes when a signed-in admin answers on its screen: an HMAC over the migration, the question,
 * the content that person was shown and the decision, under a key made at start and never written
 * anywhere. The seals already spent are kept beside the key, in the same memory. A file can be edited by
 * the agent; this process's memory cannot be read by it (with Linux's default `ptrace_scope` of 1 a
 * process may trace only its descendants, and the agent is the hub's descendant, never its ancestor).
 *
 * What follows from that:
 *   - Only a dispatch inside the hub's process can check a seal. One in another process (`parity loop page
 *     --run`) has no key, and every way to hand it one, or to ask the hub, goes through a file or an address
 *     the agent can rewrite (`hub.json`, the hub's token, its port): there it fails closed (`closedApprovals`).
 *   - A restart of the hub makes a new key and forgets what was spent: every yes is asked again.
 *   - The answer line still says who answered what, for the screens and the record. It is never the authority.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

/** What a seal is bound to, besides its decision. */
export interface SealBound {
  /** The migration's `.parity/`: a seal of another migration does not open this one. */
  dir: string;
  /** The question it answers. */
  id: string;
  /** `approvalContent` of the call: what the person was shown, and what is about to run. */
  content: string;
}

export type Redeemed = { ok: true; by: string } | { ok: false; why: string };

/** What `dispatch()` asks before it takes a yes. Given, a yes without a valid unspent seal is not one. */
export interface ApprovalVerifier {
  /** Set: no yes can be taken here at all, and nothing is asked that could not be taken. */
  closed?: string;
  /** Spends the seal: a second call with the same one is refused. */
  redeem(seal: unknown, at: SealBound): Redeemed;
}

export interface ApprovalSeal extends ApprovalVerifier {
  sign(at: SealBound & { decision: string; by: string }): string;
}

const migrationOf = (dir: string) => {
  const d = resolve(dir);
  return existsSync(d) ? realpathSync(d) : d;
};

/**
 * The call as the question records it. The hub computes it from the line it showed; the dispatch from
 * the call it is about to let through, redacted the same way and through JSON as the line was. Equal =
 * what runs is what was shown; an edit of the shown call (to make it look harmless) makes them differ.
 */
export function approvalContent(c: {
  task: string;
  tool: string;
  cwd?: string;
  input: unknown;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([c.task, c.tool, c.cwd ?? null, JSON.parse(JSON.stringify(c.input))]))
    .digest("hex");
}

interface Payload {
  m: string;
  q: string;
  c: string;
  d: string;
  by: string;
  /** What makes it one use: spent by its nonce, not by the question (a question is asked again under a new id). */
  n: string;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** One per hub process. The key and the spent seals exist only here. */
export function createApprovalSeal(): ApprovalSeal {
  const key = randomBytes(32);
  const spent = new Set<string>();
  const mac = (body: string) => createHmac("sha256", key).update(body).digest();
  return {
    sign({ dir, id, content, decision, by }) {
      const p: Payload = {
        m: migrationOf(dir),
        q: id,
        c: content,
        d: decision,
        by,
        n: randomUUID(),
      };
      const body = b64(JSON.stringify(p));
      return `v1.${body}.${b64(mac(body))}`;
    },
    redeem(seal, at) {
      if (typeof seal !== "string" || !seal)
        return { ok: false, why: "the answer carries no seal of this hub" };
      const [v, body, sig, extra] = seal.split(".");
      if (v !== "v1" || !body || !sig || extra !== undefined)
        return { ok: false, why: "the seal is not one this hub makes" };
      const want = mac(body);
      const got = Buffer.from(sig, "base64url");
      // Also a seal of a hub that has restarted since: its key is gone, so it is asked again.
      if (got.length !== want.length || !timingSafeEqual(got, want))
        return { ok: false, why: "the seal was not made by this hub, or not since it started" };
      let p: Payload;
      try {
        p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload;
      } catch {
        return { ok: false, why: "the seal does not read" };
      }
      if (p.m !== migrationOf(at.dir))
        return { ok: false, why: "the seal is of another migration" };
      if (p.q !== at.id) return { ok: false, why: "the seal answers another question" };
      if (p.c !== at.content)
        return { ok: false, why: "the call is not the one the person was shown" };
      if (p.d !== "approve") return { ok: false, why: "the sealed answer is not approve" };
      if (spent.has(p.n)) return { ok: false, why: "this approval was already used" };
      spent.add(p.n);
      return { ok: true, by: p.by };
    },
  };
}

/** A dispatch outside the hub while people sign in: it has no key, so no yes is taken and none is asked for. */
export const closedApprovals = (why: string): ApprovalVerifier => ({
  closed: why,
  redeem: () => ({ ok: false, why }),
});
