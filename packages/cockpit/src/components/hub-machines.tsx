/**
 * Configurações › Máquinas (#1071): each computer that works for the hub's migrations, what it has and what is free,
 * how many tasks it runs, how many more fit and why, its mode and its maximum; and how another one joins. A mode is
 * a hub setting (`machineModes`), so a change holds from the next task on, with no restart.
 */
import { Button } from "@ui/components/button.tsx";
import { Input } from "@ui/components/input.tsx";
import { useCopy } from "@ui/hooks/use-copy.ts";
import { Copy01 } from "@untitledui/icons";
import { type ReactNode, useEffect, useState } from "react";
import {
  type Capacity,
  type MachineLimits,
  type MachineMode,
  type OtherMachine,
  type SettingsView,
  loadCapacity,
  loadMigrations,
  loadSettings,
  saveSettings,
} from "../lib/hub.ts";
import { J, MODE, fitText, hasText, joinCommands, joinDefault, lacksText, ruleText, tasksText } from "../lib/machines-text.ts";
import { Pick } from "./hub-add-account.tsx";
import { StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

type Rules = Record<string, { mode: MachineMode; max?: number }>;
const rulesOf = (v: SettingsView | null): Rules => {
  try {
    return JSON.parse(v?.keys.find((k) => k.key === "machineModes")?.value ?? "{}") as Rules;
  } catch {
    return {};
  }
};

export function useMachines(admin: string) {
  const [tick, setTick] = useState(0);
  const capacity = usePoll(loadCapacity, tick, 5_000);
  const settings = usePoll(loadSettings, tick, 60_000) ?? null;
  const save = async (id: string, rule: Rules[string] | null): Promise<string | null> => {
    // Read again first: another tab may have set another computer meanwhile, and the setting is one text.
    const now = await loadSettings();
    if (!now) return "não deu para ler as configurações do hub";
    const { [id]: _, ...rest } = rulesOf(now);
    const next = rule ? { ...rest, [id]: rule } : rest;
    const r = await saveSettings(
      admin,
      Object.keys(next).length ? { set: { machineModes: JSON.stringify(next) } } : { clear: ["machineModes"] },
    );
    setTick((n) => n + 1);
    return "error" in r ? r.error : null;
  };
  return {
    capacity,
    rules: rulesOf(settings),
    save,
    canWrite: Boolean(settings?.canWrite && admin),
    /** The joined one with this credential, when it is there. */
    joined: (id: string): OtherMachine | undefined => capacity?.others?.find((m) => m.machine === id),
  };
}
export type Machines = ReturnType<typeof useMachines>;

/** One computer: what is free, what runs, and the two controls. `live` absent = it is not connected now. */
export function MachineCard({ id, name, live, ms, actions, children }: { id: string; name: string; live?: Partial<Capacity> & Partial<OtherMachine>; ms: Machines; actions?: ReactNode; children?: ReactNode }) {
  const rule = ms.rules[id];
  const hub = id === "hub";
  const limits: Pick<MachineLimits, "mode" | "setBy"> = live?.limits ?? { mode: rule?.mode ?? (hub ? "shared" : "dedicated"), setBy: rule ? "person" : "default" };
  const [max, setMax] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setMax(rule?.max ? String(rule.max) : ""), [rule?.max]);
  const save = async (r: Rules[string] | null) => setError(await ms.save(id, r));
  const typed = max.trim() === "" ? undefined : Number(max);
  const fit = live && fitText(live);
  const connected = hub || (live && !live.silent);
  return (
    <li className="surface grid gap-3 p-4" data-testid={`machine-${id}`}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 truncate text-sm font-medium">{name}</span>
            {!hub && <StatusChip tone={connected ? "ok" : live?.silent ? "warn" : "neutral"}>{connected ? "conectado" : live?.silent ? "parou de responder" : "não conectado"}</StatusChip>}
            {live && <span className="text-sm tabular-nums">{tasksText(live)}</span>}
          </div>
          {live && !live.silent && <p className="text-meta mt-1">{hasText(live)}</p>}
          {fit && !live.silent && <p className="mt-1 text-sm" data-testid="fit">{fit.text}</p>}
          {live && !live.silent && lacksText(live) && <p className="mt-1 text-sm text-tone-warn" data-testid="lacks">{lacksText(live)}</p>}
          {children}
        </div>
        {actions}
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid w-full gap-1 text-xs text-muted-foreground sm:w-52">
          Modo
          <Pick
            label={`Modo de ${name}`}
            value={limits.mode}
            className="h-9! w-full"
            options={(["shared", "dedicated"] as const).map((m) => ({ value: m, label: MODE[m].label }))}
            onChange={(m) => ms.canWrite && void save({ mode: m as MachineMode, ...(rule?.max ? { max: rule.max } : {}) })}
          />
        </label>
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ mode: limits.mode, ...(typed === undefined ? {} : { max: typed }) });
          }}
        >
          <label className="grid gap-1 text-xs text-muted-foreground">
            Máximo de agentes
            <Input value={max} onChange={(e) => setMax(e.target.value)} inputMode="numeric" placeholder="automático" aria-label={`Máximo de agentes de ${name}`} disabled={!ms.canWrite} className="w-32" />
          </label>
          {typed !== rule?.max && <Button type="submit" size="sm" variant="outline" disabled={!ms.canWrite}>Salvar</Button>}
        </form>
        {rule && ms.canWrite && <Button size="sm" variant="ghost" onClick={() => void save(null)}>Voltar ao padrão</Button>}
      </div>
      <p className="text-meta">{MODE[limits.mode].hint}{limits.setBy === "default" && " É o padrão."}{live?.limits && !live.silent && ` Teto de tarefas ao mesmo tempo: ${ruleText(live.limits)}.`}</p>
      {error && <p role="alert" className="text-sm text-tone-bad">{error}</p>}
    </li>
  );
}

export const HubMachine = ({ ms }: { ms: Machines }) =>
  ms.capacity ? <MachineCard id="hub" name={J.here} live={ms.capacity} ms={ms} /> : null;

function Line({ text, secret }: { text: string; secret?: boolean }) {
  const { copied, handleCopy } = useCopy();
  return (
    <div className="surface-inset flex items-center gap-2 p-2">
      <code className="min-w-0 flex-1 break-all text-xs" data-testid={secret ? "new-credential" : undefined}>{text}</code>
      <Button size="icon-sm" variant="ghost" aria-label={copied ? "Copiado" : "Copiar"} onClick={() => void handleCopy(text)}><Copy01 className="size-4" /></Button>
    </div>
  );
}

/** The two commands that join a computer, typed on it. With its credential only while the hub shows it, once. */
export function JoinSteps({ credential }: { credential: string | null }) {
  const list = usePoll(loadMigrations, 0, 60_000);
  const local = (list ?? []).filter((m) => m.kind === "local");
  const [picked, setPicked] = useState("");
  const migration = picked || joinDefault(local) || "<id da migração>";
  const { commands, tunnel } = joinCommands({ origin: location.origin, migration, credential });
  return (
    <div className="mt-2 grid gap-2" data-testid="join-steps">
      <p className="text-sm">No outro computador, com a mesma versão do parity, rode estes dois comandos:</p>
      {local.length > 1 && <Pick label="Migração em que ele entra" value={migration} options={local.map((m) => ({ value: m.id, label: m.name }))} onChange={setPicked} />}
      <Line text={commands[0]} secret={credential !== null} />
      <Line text={commands[1]} />
      <p className="text-meta">{J.ownAccountHint}</p>
      {tunnel && (
        <>
          <p className="text-meta">O endereço deste hub só abre neste computador. Antes, rode aqui e deixe aberto (ou abra esta página pelo endereço https do hub):</p>
          <Line text={tunnel} />
        </>
      )}
    </div>
  );
}
