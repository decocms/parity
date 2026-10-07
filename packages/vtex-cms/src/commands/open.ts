/**
 * `open`: the Admin page for an entry. Everything else here names entries by uuid, and the moment a
 * human has to look at one — to review a branch, to finish what an agent handed over — the uuid is
 * the thing standing between them and the page.
 */

import { type ManageCaller, adminUrl, callManage, listEntries } from "../client.ts";
import { config, fail, openInBrowser, resolveBranch } from "./shared.ts";

export async function openCommand(
  opts: { entry?: string; branch?: string; contentType?: string; print?: boolean },
  call: ManageCaller = callManage,
  browse: (url: string) => void = openInBrowser,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  // Reading is fine on main — this only builds a URL.
  const branch = resolveBranch(opts.branch ?? "main", true);
  if (branch instanceof Error) return fail(branch);

  let url = adminUrl(cfg);
  if (opts.entry) {
    let contentType = opts.contentType;
    if (!contentType) {
      try {
        contentType = (await listEntries(cfg, {}, call)).find(
          (e) => e.id === opts.entry,
        )?.contentTypeId;
      } catch (err) {
        return fail(err);
      }
      if (!contentType) return fail(new Error(`No entry ${opts.entry} on ${cfg.account}.`));
    }
    url = adminUrl(cfg, { branchId: branch, contentType, entryId: opts.entry });
  } else if (opts.branch) {
    url = `${url}?branchId=${branch}`;
  }

  console.log(url);
  // An agent's shell has no screen: print, and only reach for a browser when a human is at a TTY.
  if (!opts.print && process.stdout.isTTY) browse(url);
  return 0;
}
