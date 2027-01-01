import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveReset } from "../../src/hub/component-live.ts";
import { readPreviews, stopPreviews } from "../../src/hub/preview-run.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The live preview asks the machine for room: what else runs on it is not this test's subject.
vi.mock("../../src/commands/capacity.ts", async (original) => ({
  ...(await original<typeof import("../../src/commands/capacity.ts")>()),
  capacityExitCode: () => 0,
}));

// A target that installs, builds and serves in a second: `npm install` runs its postinstall, which puts a stand-in
// `next` where the adapter looks for it. Its page has a newsletter that answers what is typed in it.
const FAKE_NEXT = `#!/usr/bin/env node
const fs = require("node:fs");
const [cmd, ...a] = process.argv.slice(2);
if (cmd === "build") process.exit(0);
const port = Number(a[a.indexOf("--port") + 1]);
require("node:http").createServer((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(fs.readFileSync("page.html", "utf8")); }).listen(port, a[a.indexOf("--hostname") + 1]);
`;
const PAGE = `<!doctype html><html><body><div style="height:2400px">acme</div>
<section id="newsletter"><input id="email" aria-label="E-mail"><button id="send" type="button"
onclick="document.getElementById('thanks').textContent='Obrigado, '+document.getElementById('email').value">Quero receber</button>
<p id="thanks"></p></section></body></html>`;

const hasNpm = (() => {
  try {
    execFileSync("npm", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasNpm)("in Chromium, a finished component alive on the new site", () => {
  let t: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  let browser: Browser | undefined;
  beforeEach(() => {
    liveReset();
    t = makeTmpDir("hub-live-browser-");
    const repo = join(t.path, "target");
    mkdirSync(repo);
    const g = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    const files: Record<string, string> = {
      ".gitignore": ".parity\nnode_modules\n",
      "fake-next.js": FAKE_NEXT,
      "page.html": PAGE,
      "setup.js":
        'const fs=require("node:fs");fs.mkdirSync("node_modules/.bin",{recursive:true});fs.copyFileSync("fake-next.js","node_modules/.bin/next");fs.chmodSync("node_modules/.bin/next",0o755);',
      "package.json": JSON.stringify({
        name: "acme",
        private: true,
        scripts: { build: "next build", start: "next start", postinstall: "node setup.js" },
      }),
    };
    for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
    g("init", "-q", "-b", "main");
    g("add", "-A");
    g("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "acme");
    g("init", "-q", "--bare", join(t.path, "origin.git"));
    g("remote", "add", "origin", join(t.path, "origin.git"));
    g("push", "-q", "origin", "main:parity/migration");
    dir = join(repo, ".parity");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        phase: "porting",
        target: { platform: "faststore-deco-file", branch: "parity/migration" },
        conventions: { packageManager: "npm" },
      }),
    );
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
        source: { kind: "live-only", label: "x", dir: null, notes: [] },
        target: { name: "faststore-deco-file" },
        pages: [{ path: "/", kind: "home", status: "code", components: ["AcmeNewsletter"] }],
        components: [
          {
            name: "AcmeNewsletter",
            role: "x",
            scope: "page",
            origin: "both",
            status: "done",
            selector: "#newsletter",
          },
        ],
      }),
    );
    mkdirSync(join(t.path, "ui"));
    writeFileSync(join(t.path, "ui", "index.html"), "<!doctype html><html><body>APP</body></html>");
  });
  afterEach(async () => {
    await browser?.close();
    await hub?.close();
    await stopPreviews(dir).catch(() => []);
    liveReset();
    t.cleanup();
  });

  it("starts it, frames it sandboxed on the panes' origin, and what is typed in the component answers", async () => {
    hub = await startHub({
      port: 0,
      uiDir: join(t.path, "ui"),
      localAdmin: true,
      migrations: [{ id: "m", dir }],
      settingsFile: join(t.path, "hub-settings.json"),
    });
    browser = await chromium.launch();
    const p = await browser.newPage();
    await p.goto(hub.adminAddress as string);
    const key = decodeURIComponent(/#admin=([\w-]+)/.exec(p.url())?.[1] ?? "");
    expect(key).toHaveLength(43);
    const ask = (path: string, body?: object) =>
      p.evaluate(
        async ([path, body, key]) => {
          const r = await fetch(
            path as string,
            body
              ? {
                  method: "POST",
                  headers: { "content-type": "application/json", "x-parity-admin": key as string },
                  body: JSON.stringify(body),
                }
              : {},
          );
          return { status: r.status, body: await r.json() };
        },
        [path, body, key] as const,
      );
    const started = await ask("/api/live/start", { component: "AcmeNewsletter" });
    expect(started.status).toBe(202);
    let live: { state?: string; url?: string } = {};
    for (let i = 0; i < 240 && live.state !== "up" && live.state !== "failed"; i++) {
      live = (await ask("/api/live?component=AcmeNewsletter&looking=1")).body.live ?? {};
      if (live.state !== "up") await p.waitForTimeout(500);
    }
    expect(live).toMatchObject({ state: "up" });
    const url = live.url as string;

    // What hub-live.tsx does: the pane route, in a sandboxed frame, walked to the component.
    await p.evaluate(
      ([url]) => {
        const f = document.createElement("iframe");
        f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups");
        f.src = `/api/pane?url=${encodeURIComponent(`${url}/`)}&scrollTo=${encodeURIComponent("#newsletter")}`;
        f.style.width = "600px";
        f.style.height = "500px";
        document.body.append(f);
      },
      [url] as const,
    );
    const frame = p.frameLocator("iframe");
    await frame.locator("#email").fill("ana@example.com");
    await frame.locator("#send").click();
    await expect
      .poll(() => frame.locator("#thanks").textContent())
      .toBe("Obrigado, ana@example.com");
    const inner = p.frames().find((f) => f !== p.mainFrame());
    expect(new URL(inner?.url() ?? "").hostname).toMatch(/^[0-9a-f]{32}\.localhost$/);
    // Outlined where it is, and the hub's window is not the frame's to read.
    await expect
      .poll(() =>
        inner?.evaluate(
          () => getComputedStyle(document.getElementById("newsletter") as HTMLElement).outlineStyle,
        ),
      )
      .toBe("solid");
    expect(
      await inner?.evaluate(() => {
        try {
          return parent.document.body.textContent;
        } catch {
          return "blocked";
        }
      }),
    ).toBe("blocked");

    expect((await ask("/api/live/stop", {})).body).toEqual({ stopped: true });
    expect(readPreviews(dir).some((r) => r.key === "live")).toBe(false);
    expect(
      await fetch(url).then(
        () => "answers",
        () => "gone",
      ),
    ).toBe("gone");
  }, 180_000);
});
