import { detectUrl } from "../intake/detect.ts";
import { intakeJsonSchema, parseIntake } from "../intake/schema.ts";
import { listTargets } from "../migrate/targets/index.ts";

/**
 * The wizard's read-only backend, transport-agnostic so the hub can mount it
 * behind its own auth: `GET /api/intake/{schema,targets,detect?url=}` and
 * `POST /api/intake/validate` (body = the intake). Returns null for any other
 * path. Launching a migration is deliberately NOT here — that is a privileged
 * action (`launchMigration`), and the hub gates it with the admin token.
 *
 * `detect` fetches an arbitrary URL on the caller's behalf, so only http(s) is
 * accepted; the hub must still keep it behind the token.
 */
export async function intakeApi(
  method: string,
  pathname: string,
  query: URLSearchParams,
  body?: unknown,
): Promise<{ status: number; json: unknown } | null> {
  if (!pathname.startsWith("/api/intake/")) return null;
  const route = `${method} ${pathname.slice("/api/intake/".length)}`;
  if (route === "GET schema") return { status: 200, json: intakeJsonSchema() };
  if (route === "GET targets") return { status: 200, json: listTargets() };
  if (route === "POST validate") {
    const { errors } = parseIntake(body);
    return { status: 200, json: { ok: errors.length === 0, errors } };
  }
  if (route === "GET detect") {
    const url = query.get("url") ?? "";
    if (!/^https?:\/\//i.test(url)) return { status: 400, json: { error: "url must be http(s)" } };
    try {
      return { status: 200, json: await detectUrl(url) };
    } catch (e) {
      return { status: 502, json: { error: (e as Error).message } };
    }
  }
  return { status: 404, json: { error: "not found" } };
}
