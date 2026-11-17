import { describe, expect, it } from "vitest";
import {
  isColdCandidate,
  needsRetry,
  planCandPrime,
  primeSequentially,
} from "../../src/engine/cand-prime.ts";

const LOCAL = "http://localhost:5173";
const REMOTE = "https://cand.example.com";

describe("planCandPrime", () => {
  it("lists each distinct URL once, in order, for a local candidate", () => {
    expect(planCandPrime(LOCAL, ["/", "/a", "/a", "/b?x=1"], new Set())).toEqual([
      "http://localhost:5173/",
      "http://localhost:5173/a",
      "http://localhost:5173/b?x=1",
    ]);
  });

  it("skips URLs a previous pass already primed (once per run, across the three passes)", () => {
    const primed = new Set(["http://localhost:5173/"]);
    expect(planCandPrime(LOCAL, ["/", "/p/1"], primed)).toEqual(["http://localhost:5173/p/1"]);
  });

  it("never primes a remote candidate (false-positive fixture)", () => {
    expect(planCandPrime(REMOTE, ["/", "/a"], new Set())).toEqual([]);
  });

  it("covers a golden or live list the same way: it only sees paths", () => {
    // The caller passes the golden's cand paths for --golden and sitemap picks otherwise.
    expect(planCandPrime("http://127.0.0.1:3000", ["/x", "/y"], new Set())).toHaveLength(2);
  });
});

describe("primeSequentially", () => {
  it("runs one URL at a time, in order, and records failures without aborting", async () => {
    const urls = ["u1", "u2", "u3", "u4"];
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const primed = new Set<string>();
    const res = await primeSequentially(urls, primed, async (u) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push(u);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (u === "u2") throw new Error("timeout");
      return u !== "u3";
    });
    expect(calls).toEqual(urls);
    expect(maxInFlight).toBe(1);
    expect(res.attempted).toBe(4);
    expect(res.failed).toEqual(["u2", "u3"]);
    expect([...primed]).toEqual(urls);
  });
});

describe("needsRetry", () => {
  it("retries a local candidate capture that never answered", () => {
    expect(needsRetry("cand", LOCAL, { status: 0 })).toBe(true);
    expect(needsRetry("cand", LOCAL, undefined)).toBe(true);
  });

  it("never retries a real HTTP answer (false-positive fixture)", () => {
    expect(needsRetry("cand", LOCAL, { status: 404 })).toBe(false);
    expect(needsRetry("cand", LOCAL, { status: 500 })).toBe(false);
    expect(needsRetry("cand", LOCAL, { status: 200 })).toBe(false);
  });

  it("never retries prod, or a remote candidate", () => {
    expect(needsRetry("prod", LOCAL, { status: 0 })).toBe(false);
    expect(needsRetry("cand", REMOTE, { status: 0 })).toBe(false);
  });

  it("retries at most once: a retried capture is not selected again", () => {
    expect(needsRetry("cand", LOCAL, { status: 0, retried: true })).toBe(false);
  });
});

describe("isColdCandidate", () => {
  it("flags the pilot's 18 of 22", () => {
    expect(isColdCandidate({ total: 22, failed: 18 })).toBe(true);
  });

  it("does not flag a healthy local candidate (false-positive fixture)", () => {
    expect(isColdCandidate({ total: 22, failed: 0 })).toBe(false);
    expect(isColdCandidate({ total: 0, failed: 0 })).toBe(false);
  });

  it("does not flag one flaky load, or a small share", () => {
    expect(isColdCandidate({ total: 2, failed: 1 })).toBe(false);
    expect(isColdCandidate({ total: 22, failed: 2 })).toBe(false);
    expect(isColdCandidate({ total: 8, failed: 2 })).toBe(false);
    expect(isColdCandidate({ total: 7, failed: 2 })).toBe(true);
  });
});
