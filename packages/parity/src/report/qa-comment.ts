import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import {
  type HeatmapReport,
  type HeatmapViewportResult,
  imageHostDelta,
} from "../commands/heatmap.ts";
import { notHeldToProd } from "../diff/pr-delta.ts";

const exec = promisify(execFile);

/**
 * Publish a `parity heatmap` verdict to a pull request, with the diff images
 * rendered inline.
 *
 * GitHub has no documented API for attaching an image to a comment — the web
 * UI's drag-and-drop is the only first-party path, and `gh --attach` (which
 * wraps it) was still a preview build as of September 2026. The two obvious
 * workarounds are both wrong here: committing the PNGs to a branch pollutes the
 * repo being reviewed, and `raw.githubusercontent.com` URLs do not render in a
 * private repo because GitHub's camo proxy cannot authenticate to them — which
 * is every client repo this tool runs against.
 *
 * What does work is the endpoint the drag-and-drop itself posts to. It accepts
 * the same token `gh` already holds and returns a
 * `https://github.com/user-attachments/assets/<uuid>` URL, the one URL GitHub
 * renders inline regardless of repo visibility.
 *
 * Because it is undocumented, everything here degrades instead of failing: a
 * comment with numbers and no pictures is worth more than no comment, and
 * NOTHING in this file may change the verdict. The caller treats a throw as a
 * warning.
 */

export interface PostQaCommentArgs {
  report: HeatmapReport;
  pr: string;
  repo?: string;
  /** Working directory for `gh`. Defaults to the process cwd. */
  cwd?: string;
}

/** Lets a second QA round find and edit its own comment instead of stacking another. */
export const QA_COMMENT_MARKER = "<!-- parity-qa -->";

export async function postQaComment(args: PostQaCommentArgs): Promise<void> {
  const repoArgs = args.repo ? ["--repo", args.repo] : [];
  const uploads = new Map<string, string>();

  const repositoryId = await ghRepositoryId(repoArgs, args.cwd);
  if (repositoryId) {
    for (const path of imagePathsToUpload(args.report)) {
      const url = await uploadAttachment(path, repositoryId, args.cwd);
      if (url) uploads.set(path, url);
    }
  }

  const body = buildQaComment(args.report, uploads);
  const existing = await findOwnComment(args.pr, repoArgs, args.cwd);
  if (existing) {
    await exec("gh", ["api", "--method", "PATCH", existing, "-f", `body=${body}`], {
      cwd: args.cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return;
  }
  await exec("gh", ["pr", "comment", args.pr, ...repoArgs, "--body", body], {
    cwd: args.cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
}

/** Only the diff images, and only for the viewports that failed. */
export function imagePathsToUpload(report: HeatmapReport): string[] {
  return report.viewports
    .filter((v) => v.verdict === "differs" && v.heatmapPath)
    .map((v) => v.heatmapPath as string);
}

async function ghRepositoryId(repoArgs: string[], cwd?: string): Promise<number | null> {
  try {
    const target = repoArgs.length > 0 ? repoArgs[1] : "{owner}/{repo}";
    const { stdout } = await exec("gh", ["api", `repos/${target}`, "--jq", ".id"], { cwd });
    const id = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Upload one PNG and return a renderable URL, or null.
 *
 * The verification at the end is the point. On 2026-09-23 GitHub's attachment
 * service accepted uploads and handed back URLs that 404'd until an incident
 * backlog cleared — a comment full of broken image icons, from a step that
 * reported success. Printing the URL is not the check; fetching it back is.
 */
export async function uploadAttachment(
  path: string,
  repositoryId: number,
  cwd?: string,
): Promise<string | null> {
  try {
    const token = await githubToken(cwd);
    if (!token) return null;
    const bytes = await readFile(path);
    const qs = new URLSearchParams({
      name: basename(path),
      content_type: "image/png",
      repository_id: String(repositoryId),
    });
    const res = await fetch(`https://uploads.github.com/user-attachments/assets?${qs}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "image/png",
      },
      body: new Uint8Array(bytes),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { href?: string; url?: string };
    const url = json.href ?? json.url;
    if (!url) return null;
    // Authenticated, and no redirect following. An attachment on a private
    // repo is served against the caller's credentials, so a bare HEAD gets a
    // 404 (degrading every private-repo run, the only case this exists for) or
    // a 302 to the login page that `fetch` would follow to a cheerful 200 on a
    // sign-in form — passing the check without checking anything, which is the
    // 2026-09-23 failure this guard was written against.
    const head = await fetch(url, {
      method: "HEAD",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
    });
    return head.ok ? url : null;
  } catch {
    return null;
  }
}

/**
 * `GH_TOKEN`/`GITHUB_TOKEN` first, then `gh auth token`. CI already exports the
 * env var and often has no `gh` on PATH; a developer's machine is the reverse.
 */
async function githubToken(cwd?: string): Promise<string | null> {
  const fromEnv = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    return (await exec("gh", ["auth", "token"], { cwd })).stdout.trim() || null;
  } catch {
    return null;
  }
}

async function findOwnComment(
  pr: string,
  repoArgs: string[],
  cwd?: string,
): Promise<string | null> {
  try {
    const { stdout } = await exec("gh", ["pr", "view", pr, ...repoArgs, "--json", "comments"], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as { comments?: { body?: string; url?: string }[] };
    const mine = (parsed.comments ?? []).filter((c) => c.body?.includes(QA_COMMENT_MARKER));
    const last = mine[mine.length - 1];
    if (!last?.url) return null;
    // `…/pull/7#issuecomment-123` → the REST path that can PATCH it.
    const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/\d+#issuecomment-(\d+)/.exec(last.url);
    if (!m) return null;
    return `repos/${m[1]}/${m[2]}/issues/comments/${m[3]}`;
  } catch {
    return null;
  }
}

const HEADLINE: Record<HeatmapReport["verdict"], string> = {
  identical: "✓ approved",
  differs: "✗ rejected",
  inconclusive: "? inconclusive",
};

/**
 * The comment body. English, per the repo's output-artifact rule — the chat
 * around a migration follows the user's language, everything committed or
 * posted does not.
 *
 * Pure so it can be tested without a network: `uploads` is whatever survived
 * the upload step, and every image the map does not carry degrades to its local
 * path rather than to a broken `![]()`.
 */
export function buildQaComment(report: HeatmapReport, uploads: Map<string, string>): string {
  const failing = report.viewports.filter((v) => v.verdict !== "identical");
  const byBase = report.viewports.filter(notHeldToProd).length;
  const lines: string[] = [
    QA_COMMENT_MARKER,
    `## Parity QA — ${HEADLINE[report.verdict]}`,
    "",
    `Zero-tolerance pixel gate · ${report.mode} mode · ${report.viewports.length} viewports · ${failing.length} not clean.${
      byBase ? ` ${byBase} judged against the base branch only, not a match with prod.` : ""
    }`,
    "",
  ];
  if (report.reason) lines.push(`> ${report.reason}`, "");

  for (const v of report.viewports) {
    lines.push(...viewportBlock(v, uploads));
  }

  if (report.verdict !== "identical") {
    lines.push(
      "**To approve, every viewport must reach 0 differing pixels.** An `inconclusive` viewport is not a pass — it means nothing was compared there.",
    );
  }
  return lines.join("\n");
}

function viewportBlock(v: HeatmapViewportResult, uploads: Map<string, string>): string[] {
  const old = notHeldToProd(v);
  if (old) return [`### ${v.label} — nothing introduced`, "", old, ""];
  if (v.verdict === "identical") return [`### ${v.label} — clean`, ""];

  const head =
    v.verdict === "differs"
      ? `### ${v.label} — ${(v.diffPixels ?? 0).toLocaleString("en-US")} differing pixels`
      : `### ${v.label} — not compared`;
  const out = [head, ""];
  if (v.reason) out.push(v.reason, "");

  const uploaded = v.heatmapPath ? uploads.get(v.heatmapPath) : undefined;
  if (uploaded) out.push(`![diff](${uploaded})`, "");
  else if (v.heatmapPath && v.verdict === "differs") {
    out.push(`_Diff image could not be uploaded; it is on the runner at_ \`${v.heatmapPath}\``, "");
  }

  // The findings already name the element, the property and the number. Fall
  // back to raw hotspot coordinates only when attribution produced nothing —
  // a bare box is worse than a sentence, but better than silence.
  if (v.findings.length > 0) {
    for (const f of v.findings.slice(0, 5)) out.push(`- **${f.type}** — ${f.summary}`);
    if (v.findings.some((f) => f.truncated)) {
      out.push(
        "- _The box tree hit its size cap, so an unattributed region above is not proof that no element sits there._",
      );
    }
  } else {
    for (const h of v.hotspots.slice(0, 5)) {
      out.push(`- Hotspot at ${h.x},${h.y} — ${h.width}×${h.height} (${h.pixelCount} px).`);
    }
  }
  const hosts = hostsOnlyOnOneSide(v);
  if (hosts.onlyProd.length > 0 || hosts.onlyCand.length > 0) {
    const where = [
      hosts.onlyProd.length ? `prod only: ${hosts.onlyProd.join(", ")}` : null,
      hosts.onlyCand.length ? `cand only: ${hosts.onlyCand.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join("; ");
    out.push(
      `- Images come from different hosts (${where}). Pixel parity is unreachable until both sides use the same image provider.`,
    );
  }
  out.push("");
  return out;
}

function hostsOnlyOnOneSide(v: HeatmapViewportResult): { onlyProd: string[]; onlyCand: string[] } {
  return imageHostDelta(v.prod.imageHosts, v.cand.imageHosts);
}
