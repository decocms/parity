import { describe, expect, it } from "vitest";
import { createLogins, strip } from "../../src/server/hub-login.ts";

// What `claude setup-token` printed on a Linux hub after a refused code (shape kept, secrets none):
// Ink spaces the words with absolute column moves, ESC[<n>G, not with spaces.
const G = (n: number) => `\x1b[${n}G`;
const REFUSED = `\x1b[2K${G(1)}OAuth${G(7)}error:${G(14)}That${G(19)}code${G(24)}wasn't${G(31)}accepted.${G(41)}It${G(44)}may${G(48)}be${G(51)}incomplete,${G(63)}expired,${G(72)}already${G(80)}used.\r\n`;
const WANT = "OAuth error: That code wasn't accepted. It may be incomplete, expired, already used.";

const URL_LINE =
  "Open https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=s1 to sign in\r\n";

async function finishWith(out: string, code = "abc123def456#state789") {
  // The fake prints the URL first, then `out` after the code arrives.
  const l = createLogins({
    command: [
      process.execPath,
      "-e",
      `process.stdout.write(${JSON.stringify(URL_LINE)});process.stdin.once("data",()=>{process.stdout.write(${JSON.stringify(out)});setTimeout(()=>process.exit(0),20)})`,
    ],
    waitMs: 3000,
  });
  const s = await l.start();
  expect(s).toHaveProperty("id");
  return { r: await l.finish((s as { id: string }).id, code), s };
}

describe("strip", () => {
  it("turns ESC[<n>G into a space, so the CLI's words stay apart", () => {
    expect(REFUSED.split("\x1b").length, "fixture has column moves").toBeGreaterThan(10);
    expect(strip(REFUSED).replace(/\s+/g, " ").trim()).toBe(WANT);
  });
});

describe("the sign-in link", () => {
  it("is found in plain text on claude.com/cai as well as claude.ai", async () => {
    const l = createLogins({
      command: [
        process.execPath,
        "-e",
        `process.stdout.write(${JSON.stringify(URL_LINE)});setTimeout(()=>{},3000)`,
      ],
      waitMs: 3000,
    });
    const s = await l.start();
    expect(s).toMatchObject({
      url: "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=s1",
    });
    l.cancel((s as { id: string }).id);
  });
});

describe("finish relays the CLI's refusal", () => {
  it("returns the OAuth error line, not the generic message", async () => {
    const { r } = await finishWith(REFUSED);
    expect(r).toEqual({ error: WANT });
  });

  it("false positive: no OAuth error and no token still yields the generic error", async () => {
    const { r } = await finishWith("Working...\r\n");
    expect(r).toMatchObject({ error: expect.stringContaining("não aceitou o código") });
    expect(JSON.stringify(r)).not.toContain("OAuth error");
  });

  it("never echoes the submitted code", async () => {
    const code = "abc123def456#state789";
    const { r } = await finishWith(`OAuth error: bad code ${code}\r\n`, code);
    expect(JSON.stringify(r)).not.toContain(code);
    expect(r).toMatchObject({ error: expect.stringContaining("não aceitou o código") });
  });

  it("an unexplained failure shows what the CLI printed, masking each half of the code", async () => {
    const code = "abc123def456#state789xyz";
    const { r } = await finishWith(
      "Checking subscription for abc123def456\r\nstate789xyz\r\nSomething else went wrong\r\n",
      code,
    );
    const e = (r as { error: string }).error;
    expect(e).toContain("o Claude Code mostrou: ");
    expect(e).toContain("Something else went wrong");
    for (const secret of ["abc123def456", "state789xyz"]) expect(e).not.toContain(secret);
  });

  it("sends the code as a paste and Enter on its own, so a long code is submitted", async () => {
    // Like Claude Code: bracketed paste on; a chunk carrying the code AND the Enter is a paste whose \r is a
    // newline, so nothing happens. Only a lone \r after the code submits. A ~90-character code is what a real
    // sign-in gives, and what used to hang until the wait ran out.
    const code = `${"A".repeat(48)}#${"B".repeat(43)}`;
    const fake = `let got="";process.stdout.write(${JSON.stringify(URL_LINE)});process.stdin.on("data",(b)=>{const s=b.toString();if(s==="\\r"&&got.includes(${JSON.stringify(code)})){process.stdout.write("sk-ant-oat01-${"t".repeat(40)} \\r\\n");setTimeout(()=>process.exit(0),20)}else got+=s})`;
    const l = createLogins({ command: [process.execPath, "-e", fake], waitMs: 3000 });
    const s = await l.start();
    const r = await l.finish((s as { id: string }).id, code);
    expect(r).toEqual({ token: `sk-ant-oat01-${"t".repeat(40)}` });
  });
});
