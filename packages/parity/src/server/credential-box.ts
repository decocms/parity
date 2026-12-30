import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Encryption at rest for the credentials organizations trust the hub with: AES-256-GCM, one random
 * nonce per value. The organization and the credential's name are authenticated with it, so a value
 * copied into another organization's record, or under another name, does not open. So is its kind, when it has
 * one: a Claude key is sealed without, exactly as before there were kinds, so what was stored then still opens.
 *
 * It fails closed. A key that is lost, wrong or readable by others opens nothing and seals nothing: a new
 * key is made only when nothing was ever sealed here (`.key-check`, a constant sealed with the first key,
 * is what remembers that). Nothing ever falls back to plain text.
 *
 * What it does not protect from: whoever runs code as the hub's own user, who can read the key file or
 * the hub's memory. That boundary is a separate machine or user, not this file.
 */
export const KEY_ENV = "PARITY_HUB_CREDENTIALS_KEY";

/** The message is for a person and never carries a key, a secret or a path. */
export class CredentialLocked extends Error {}

export interface CredentialBox {
  seal(org: string, id: string, secret: string, kind?: string): string;
  open(org: string, id: string, sealed: string, kind?: string): string;
  /** Why nothing can be sealed or opened now; null = nothing wrong (a key not made yet included). */
  problem(): string | null;
}

const PREFIX = "v1.";
const NONCE = 12;
const TAG = 16;
const CHECK = "parity-hub";

const blocked = (why: string) =>
  new CredentialLocked(`as credenciais das organizações estão bloqueadas neste hub: ${why}`);
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;

const aad = (org: string, id: string, kind?: string) =>
  Buffer.from(JSON.stringify(["parity-hub-credential", 1, org, id, ...(kind ? [kind] : [])]));

function encrypt(key: Buffer, org: string, id: string, secret: string, kind?: string): string {
  const nonce = randomBytes(NONCE);
  const c = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
  c.setAAD(aad(org, id, kind));
  const body = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return PREFIX + Buffer.concat([nonce, c.getAuthTag(), body]).toString("base64url");
}

function decrypt(
  key: Buffer,
  org: string,
  id: string,
  sealed: string,
  kind?: string,
): string | null {
  if (!sealed.startsWith(PREFIX)) return null;
  const raw = Buffer.from(sealed.slice(PREFIX.length), "base64url");
  if (raw.length <= NONCE + TAG) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE), { authTagLength: TAG });
    d.setAAD(aad(org, id, kind));
    d.setAuthTag(raw.subarray(NONCE, NONCE + TAG));
    return Buffer.concat([d.update(raw.subarray(NONCE + TAG)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** 32 bytes, as `openssl rand -hex 32` or `-base64 32` print them. A passphrase is refused: it is not a key. */
function parseKey(text: string): Buffer {
  const t = text.trim();
  if (/^[0-9a-f]{64}$/i.test(t)) return Buffer.from(t, "hex");
  if (/^[\w+/-]{43}=?$/.test(t)) return Buffer.from(t, "base64");
  throw blocked("a chave não tem 32 bytes em hex ou base64");
}

/** `dir` holds what is sealed. `key` (the environment's) wins over `keyFile`, which is made on first use. */
export function credentialBox(o: { dir: string; key?: string; keyFile?: string }): CredentialBox {
  const checkFile = join(o.dir, ".key-check");
  const readOr = (file: string): string | null => {
    try {
      return readFileSync(file, "utf8");
    } catch (e) {
      if (code(e) === "ENOENT") return null;
      throw blocked(`não deu para ler um arquivo do hub (${code(e) ?? "erro"})`);
    }
  };
  const fromFile = (): string | null => {
    const text = o.keyFile ? readOr(o.keyFile) : null;
    // Like ssh with its own: a key others can read is not one.
    if (text !== null && statSync(o.keyFile as string).mode & 0o077)
      throw blocked("o arquivo da chave pode ser lido por outros usuários (precisa ser 0600)");
    return text;
  };
  /** `wx`: with two hubs starting together, the first one's file counts and the other reads it. */
  const writeOnce = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, text, { mode: 0o600, flag: "wx" });
    } catch (e) {
      if (code(e) !== "EEXIST")
        throw blocked(`não deu para gravar um arquivo do hub (${code(e) ?? "erro"})`);
    }
  };

  /** The key, proved against what was sealed before. `make`: this call may create the first one. */
  function key(make: boolean): Buffer | null {
    const check = readOr(checkFile);
    let text = o.key ?? fromFile();
    if (text === null) {
      if (check !== null) throw blocked("a chave que as cifrou não está mais aqui");
      if (!make) return null;
      if (!o.keyFile) throw blocked(`falta a chave (${KEY_ENV})`);
      writeOnce(o.keyFile, `${randomBytes(32).toString("hex")}\n`);
      text = fromFile() ?? "";
    }
    const k = parseKey(text);
    if (check === null && make) writeOnce(checkFile, encrypt(k, "", CHECK, CHECK));
    const proof = make ? readOr(checkFile) : check;
    if (proof !== null && decrypt(k, "", CHECK, proof) !== CHECK)
      throw blocked("a chave não é a que as cifrou");
    return k;
  }

  return {
    seal: (org, id, secret, kind) => encrypt(key(true) as Buffer, org, id, secret, kind),
    open(org, id, sealed, kind) {
      const k = key(false);
      const secret = k && decrypt(k, org, id, sealed, kind);
      if (!secret)
        throw new CredentialLocked(
          "esta credencial não abre: foi alterada ou não é desta organização. Remova e adicione de novo",
        );
      return secret;
    },
    problem() {
      try {
        key(false);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
  };
}
