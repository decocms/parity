/**
 * The tools an organization gives the hub a credential for, besides Claude. Only what something here really
 * reads is a kind: `gh` and `git` (every phase), `parity cms` (@decocms/vtex-cms) and the Nuvemshop target of
 * `parity catalog`. The catalog's VTEX source reads public routes, and no code reads a key of another platform.
 *
 * What a tool needs to go with its token (the account, the store) is sealed together with it: a token is
 * never paired with another store, and a Nuvemshop or VTEX command never takes the target from the machine.
 */
export const TOOL_KINDS = ["github", "vtex-cms", "nuvemshop"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];
type Values = Record<string, string>;
export type ChildEnv = Record<string, string | undefined>;

interface Tool {
  /** As it reads inside a Portuguese sentence. */
  who: string;
  fields: Record<string, { ok: RegExp; hint: string }>;
  /** A GET that changes nothing and costs nothing: 200 = the token is accepted, 401 = it is not. */
  check(v: Values): { url: string; headers: Record<string, string> };
  env(v: Values): ChildEnv;
}

const UA = { "user-agent": "parity" };
/** No leading slash: the test that lists this server's own routes reads them out of its strings. */
const VTEX_MANAGE = "api/content-platform/manage";

export const TOOLS: Record<ToolKind, Tool> = {
  github: {
    who: "o GitHub",
    fields: {},
    // Any kind of token may read it, an app's included, and it does not count against the limit it reports.
    check: (v) => ({
      url: "https://api.github.com/rate_limit",
      headers: { ...UA, authorization: `Bearer ${v.token}` },
    }),
    env: (v) => ({ GH_TOKEN: v.token }),
  },
  "vtex-cms": {
    who: "a VTEX",
    fields: {
      // It becomes a host name, so nothing that could end one passes.
      account: { ok: /^[a-z0-9][a-z0-9-]{0,62}$/, hint: "o nome da conta VTEX, em minúsculas" },
      store: { ok: /^[\w.-]{1,80}$/, hint: "o id da loja no CMS, que não é a conta" },
    },
    // `vtex-cms stores`: the read that needs the account and nothing else.
    check: (v) => ({
      url: `https://${v.account}.myvtex.com/${VTEX_MANAGE}/${v.account}/stores?page=1&pageSize=50`,
      headers: { ...UA, accept: "application/json", authorization: `Bearer ${v.token}` },
    }),
    // All three, or the CLI completes the missing one with what `vtex-cms login` saved on the machine.
    env: (v) => ({ VTEX_CMS_TOKEN: v.token, VTEX_CMS_ACCOUNT: v.account, VTEX_CMS_STORE: v.store }),
  },
  nuvemshop: {
    who: "a Nuvemshop",
    fields: { store: { ok: /^\d{1,20}$/, hint: "o id numérico da loja" } },
    // `Authentication`, not `Authorization`: see packages/catalog/src/targets/nuvemshop/client.ts.
    check: (v) => ({
      url: `https://api.nuvemshop.com.br/v1/${v.store}/store`,
      headers: { ...UA, authentication: `bearer ${v.token}` },
    }),
    env: (v) => ({ NUVEMSHOP_ADMIN_TOKEN: v.token, NUVEMSHOP_STORE_ID: v.store }),
  },
};

/** The `exp` of a JWT (a VTEX token lasts about a day), unverified: it only says when to stop handing it out. */
function expiryOf(token: string): string | undefined {
  try {
    const { exp } = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    return Number.isFinite(exp) ? new Date(exp * 1000).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

/** What to seal, out of a request's body; the first problem wins and never echoes a value. */
export function readTool(
  kind: ToolKind,
  body: Record<string, unknown>,
): { secret: string; expiresAt?: string } | { error: string } {
  const token = typeof body.token === "string" ? body.token.trim() : "";
  // Printable ASCII only: a control character would make `fetch` or `spawn` throw with the value in the message.
  if (!/^[\x21-\x7e]{16,8192}$/.test(token))
    return { error: "token: uma linha, sem espaços, ao menos 16 caracteres" };
  const out: Values = { token };
  for (const [name, { ok, hint }] of Object.entries(TOOLS[kind].fields)) {
    const v = typeof body[name] === "string" ? (body[name] as string).trim() : "";
    if (!ok.test(v)) return { error: `${name}: ${hint}` };
    out[name] = v;
  }
  return { secret: JSON.stringify(out), expiresAt: expiryOf(token) };
}

/** Every variable that `gh`, `git`, `vtex-cms` or the catalog would authenticate with instead. */
export const TAKEN_OUT = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST",
  "SSH_AUTH_SOCK",
  "SSH_ASKPASS",
  "GIT_SSH",
  "GIT_CONFIG_PARAMETERS",
  "VTEX_CMS_TOKEN",
  "VTEX_CMS_ACCOUNT",
  "VTEX_CMS_STORE",
  "PARITY_CMS_TOKEN",
  "PARITY_CMS_ACCOUNT",
  "PARITY_CMS_STORE",
  "NUVEMSHOP_ADMIN_TOKEN",
  "NUVEMSHOP_STORE_ID",
];

/**
 * The environment of a child that has the tools in `given` (their `env`s) and no other. `git` does not read
 * GH_TOKEN: left alone, a push would go out with the machine's keychain or SSH key and nobody would notice.
 * So its credential helpers are emptied, `gh` (which does read it) answers for github.com, GitHub's SSH
 * remotes go over https, and SSH to anywhere else fails. The user name in the address makes git ask that helper
 * at once: without it curl tries the machine's `~/.netrc` first, and may get in with it.
 *
 * `vtex-cms` without a token opens the session saved on the machine, and renews it. A token VTEX refuses keeps
 * it from looking.
 */
export function toolsEnv(given: ChildEnv): ChildEnv {
  const github = `url.https://${given.GH_TOKEN ? "x-access-token@" : ""}github.com/.insteadOf`;
  const git: Array<[string, string]> = [
    ["credential.helper", ""], // forgets every helper configured before it, those set by address too
    [github, "git@github.com:"],
    [github, "ssh://git@github.com/"],
    [github, "https://github.com/"],
    ...(given.GH_TOKEN
      ? [["credential.https://github.com.helper", "!gh auth git-credential"] as [string, string]]
      : []),
  ];
  return {
    ...Object.fromEntries(TAKEN_OUT.map((k) => [k, undefined])),
    VTEX_CMS_TOKEN: "not-granted",
    GIT_ASKPASS: "", // empty also silences core.askPass
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "false",
    GIT_CONFIG_COUNT: String(git.length),
    ...Object.fromEntries(
      git.flatMap(([k, v], i) => [
        [`GIT_CONFIG_KEY_${i}`, k],
        [`GIT_CONFIG_VALUE_${i}`, v],
      ]),
    ),
    ...given,
  };
}
