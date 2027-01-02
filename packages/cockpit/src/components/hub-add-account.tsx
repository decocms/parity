import { useState } from "react";
import { Copy01, LinkExternal01 } from "@untitledui/icons";
import { Button } from "@ui/components/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@ui/components/dialog.tsx";
import { Input } from "@ui/components/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui/components/select.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import { useCopy } from "@ui/hooks/use-copy.ts";
import { type AccountsView, accountsCall } from "../lib/hub.ts";
import { type OrgCredentialText, ORG_CLAUDE, planOptions } from "../lib/accounts.ts";

/** The DS select for a short fixed list. */
export function Pick({ value, onChange, options, label, className = "w-full" }: { value: string; onChange: (v: string) => void; options: Array<{ value: string; label: string }>; label: string; className?: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className={className}><SelectValue /></SelectTrigger>
      <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
    </Select>
  );
}

type Way = "login" | "token" | "apiKey" | "import";
type Login = { id: string; url: string } | null;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

/**
 * "Adicionar conta": four ways in, one form shape. The secret (token, key, code) is cleared after
 * every send, success or not; nothing here ever reads one back from the hub. An organization (`org`)
 * pastes a key or token, and the operator's own may also sign in: the hub refuses the rest, so the dialog does not offer it.
 */
export function AddAccountDialog({ open, onOpenChange, admin, plans, onAdded, org }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  admin: string;
  plans: string[];
  onAdded: (v: AccountsView, label: string) => void;
  org?: OrgCredentialText;
}) {
  const [way, setWay] = useState<Way>(org && !org.login ? "apiKey" : "login");
  const [label, setLabel] = useState("");
  const [plan, setPlan] = useState("other");
  const [secret, setSecret] = useState("");
  const [extra, setExtra] = useState<Record<string, string>>({});
  const [login, setLogin] = useState<Login>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { copied, handleCopy } = useCopy();

  const reset = () => {
    setSecret("");
    setExtra({});
    setLogin(null);
    setError("");
    setBusy(false);
  };
  // Closing mid-login kills the `claude setup-token` the hub is holding open.
  const close = (v: boolean) => {
    if (!v && login) void accountsCall(admin, "DELETE", `/login/${login.id}`, undefined, org?.base);
    if (!v) {
      reset();
      setLabel("");
    }
    onOpenChange(v);
  };
  const done = (r: AccountsView | { error: string }) => {
    setSecret("");
    setBusy(false);
    if (!("accounts" in r)) return setError(r.error ?? "erro");
    const added = label.trim();
    reset();
    setLabel("");
    onAdded(r, added);
  };

  const fields = { label: label.trim(), type: plan };
  const submit = async () => {
    setError("");
    if (!fields.label) return setError("Dê um nome à conta.");
    setBusy(true);
    if (way === "login") {
      if (!login) {
        const r = await accountsCall<{ login: { id: string; url: string } }>(admin, "POST", "/login", org ? { label: fields.label } : fields, org?.base);
        setBusy(false);
        if ("error" in r) return setError(r.error);
        return setLogin(r.login);
      }
      if (!secret.trim()) return (setBusy(false), setError("Cole o código que a Anthropic mostrou."));
      const r = await accountsCall(admin, "POST", `/login/${login.id}`, { code: secret.trim() }, org?.base);
      // A refused code ends that sign-in on the hub: the next try starts a new link.
      if (!("accounts" in r)) setLogin(null);
      return done(r);
    }
    if (way === "import") return done(await accountsCall(admin, "POST", "/import", org ? { label: fields.label } : fields, org?.base));
    if (!secret.trim()) return (setBusy(false), setError(way === "apiKey" && (org ?? ORG_CLAUDE).unit === "API key" ? "Cole a API key." : "Cole o token."));
    const body = way === "apiKey" ? { ...extra, label: fields.label, token: secret.trim(), source: "apiKey" } : { ...fields, token: secret.trim(), source: "token" };
    done(await accountsCall(admin, "POST", "", body, org?.base));
  };

  const primary = way === "login" ? (login ? "Concluir login" : "Gerar link de login") : way === "import" ? "Importar" : "Adicionar";
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{org ? `Adicionar ${org.unit}${org.base === ORG_CLAUDE.base ? "" : ` · ${org.title}`}` : "Adicionar conta"}</DialogTitle>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Tabs value={way} className="gap-4" onValueChange={(v) => { if (login) void accountsCall(admin, "DELETE", `/login/${login.id}`, undefined, org?.base); reset(); setWay(v as Way); }}>
            {!org && (
              <TabsList className="w-full">
                <TabsTrigger value="login">Login</TabsTrigger>
                <TabsTrigger value="token">Token</TabsTrigger>
                <TabsTrigger value="apiKey">API key</TabsTrigger>
                <TabsTrigger value="import">Deste computador</TabsTrigger>
              </TabsList>
            )}
            {org?.login && (
              <TabsList className="w-full">
                <TabsTrigger value="login">Entrar com a conta</TabsTrigger>
                <TabsTrigger value="apiKey">Token ou API key</TabsTrigger>
                <TabsTrigger value="import">Deste computador</TabsTrigger>
              </TabsList>
            )}

          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3">
            <Field label="Nome">
              <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="conta-a" disabled={busy || Boolean(login)} autoFocus />
            </Field>
            {way !== "apiKey" && !org && (
              <Field label="Plano">
                <Pick label="Plano" value={plan} onChange={setPlan} options={planOptions(plans.filter((p) => p !== "api"))} className="w-32" />
              </Field>
            )}
          </div>

            <TabsContent value="login" className="grid min-w-0 gap-3">
              {!login ? (
                <p className="text-meta">O hub roda <code>claude setup-token</code> e te dá o link. Você entra com a conta e cola o código aqui.</p>
              ) : (
                <>
                  <div className="surface-inset flex min-w-0 items-center gap-2 p-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={login.url}>{login.url}</span>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label={copied ? "Copiado" : "Copiar link"} onClick={() => void handleCopy(login.url)}><Copy01 className="size-4" /></Button>
                    <Button type="button" size="sm" variant="outline" asChild>
                      <a href={login.url} target="_blank" rel="noreferrer"><LinkExternal01 className="size-4" />Abrir</a>
                    </Button>
                  </div>
                  <Field label="Código">
                    <Input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="cole o código da página da Anthropic" autoComplete="off" className="font-mono" disabled={busy} autoFocus />
                  </Field>
                  <p className="text-meta -mt-1.5">Cole o código inteiro, incluindo a parte depois do #.</p>
                </>
              )}
            </TabsContent>
            <TabsContent value="token">
              <Field label="Token">
                <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="sk-ant-oat01-…" autoComplete="off" className="font-mono" disabled={busy} />
              </Field>
              <p className="text-meta mt-1.5">O de <code>claude setup-token</code>, rodado em qualquer computador.</p>
            </TabsContent>
            <TabsContent value="apiKey" className="grid gap-3">
              {org?.fields.map((f) => (
                <Field key={f.key} label={f.label}>
                  <Input value={extra[f.key] ?? ""} onChange={(e) => setExtra((p) => ({ ...p, [f.key]: e.target.value }))} placeholder={f.placeholder} autoComplete="off" disabled={busy} />
                </Field>
              ))}
              <Field label={org?.unit === "token" ? "Token" : "API key"}>
                <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={(org ?? ORG_CLAUDE).placeholder} autoComplete="off" className="font-mono" disabled={busy} />
              </Field>
              <p className="text-meta -mt-1.5">{(org ?? ORG_CLAUDE).hint}</p>
            </TabsContent>
            <TabsContent value="import">
              <p className="text-meta">Usa o login do Claude Code do computador onde o hub roda. Essa credencial vence em horas e o hub não a renova: para uma conta fixa, use Login.</p>
            </TabsContent>
          </Tabs>

          {error && <p role="alert" className="text-sm text-tone-bad">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => close(false)}>Cancelar</Button>
            <Button type="submit" disabled={busy}>{busy ? "Aguarde…" : primary}</Button>
          </div>
          <p className="text-meta">{org ? "Fica cifrada no hub e nunca mais aparece." : "O segredo fica só no hub (arquivo 0600) e nunca mais aparece."}</p>
        </form>
      </DialogContent>
    </Dialog>
  );
}
