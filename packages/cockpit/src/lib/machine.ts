/**
 * The machine chips in the header: what `parity capacity` measured, judged. Pure. It reads the SAME
 * numbers `decideCapacity` used (`terms`, `params`), so a chip can never call "short" what the
 * command calls "fine", and it adds no measurement of its own.
 *
 * Two rules are easy to get wrong, so both are here and tested:
 *  - an unreadable input is `?` in the warning colour, never "ok" (an empty read is not a pass);
 *  - swap in use is sticky: Linux leaves cold pages there long after RAM frees up, so high swap with
 *    RAM to spare is neutral. It alerts only when `decideCapacity` itself capped on it
 *    (`terms.swapCap !== null`: over the threshold AND RAM short).
 */
import type { Capacity, MachineInputs, OtherMachine } from "./hub.ts";
import type { Tone } from "./strings.ts";
import { capacityText } from "./time.ts";

export type ChipId = "ram" | "swap" | "cpu" | "disk";
export type ChipTone = Tone | "unknown";
export interface MachineChip {
  id: ChipId;
  label: string;
  /** What is shown; `?` when the measure could not be read. */
  value: string;
  tone: ChipTone;
  /** Why the chip has this tone. */
  why: string;
  /** What to do about it; empty when nothing is needed. */
  action: string;
}

/** Load at this many times the cores is "bad", not just "warn": the 1-minute load saturates well past 1x. Assumed, like the capacity tolerances. */
const CPU_BAD_RATIO = 2;

const gb = (n: number) => `${n >= 10 ? Math.round(n) : n.toFixed(1)} GB`;
const UNREADABLE = (what: string) => `não deu para ler ${what} nesta máquina: o valor é desconhecido, não está ok`;

/** `null` when the view carries no measurement (a hub that predates the chips): show nothing rather than a guess. */
export function machineChips(c: Capacity | null | undefined): MachineChip[] | null {
  const i = c?.inputs;
  const t = c?.terms;
  const p = c?.params;
  if (!i || !t || !p) return null;

  const ram: MachineChip = (() => {
    const base = { id: "ram" as const, label: "RAM" };
    if (i.availableGB === null) return { ...base, value: "?", tone: "unknown", why: UNREADABLE("a memória disponível"), action: "" };
    const value = `${gb(i.availableGB)} livres`;
    if (t.memSlots >= 1) return { ...base, value, tone: "ok", why: `sobra para ${t.memSlots} agente(s) além da reserva de ${gb(p.reserveGB)}`, action: "" };
    return {
      ...base,
      value,
      tone: i.availableGB < p.reserveGB ? "bad" : "warn",
      why: `abaixo da reserva (${gb(p.reserveGB)}) mais 1 agente (${gb(p.perAgentGB)}): não cabe mais um`,
      action: "liberar memória (fechar o que não é da run) ou rodar menos agentes",
    };
  })();

  const swap: MachineChip = (() => {
    const base = { id: "swap" as const, label: "swap" };
    if (i.swapUsedGB === null || i.swapTotalGB === null) return { ...base, value: "?", tone: "unknown", why: UNREADABLE("o swap"), action: "" };
    if (i.swapTotalGB === 0) return { ...base, value: "sem swap", tone: "ok", why: "não há swap configurado: nada para paginar", action: "" };
    const ratio = i.swapUsedGB / i.swapTotalGB;
    const value = `${gb(i.swapUsedGB)} / ${gb(i.swapTotalGB)}`;
    if (t.swapCap !== null) {
      return {
        ...base,
        value,
        tone: i.availableGB !== null && i.availableGB < p.reserveGB ? "bad" : "warn",
        why: `${Math.round(ratio * 100)}% em uso (limiar ${Math.round(p.swapThreshold * 100)}%) e a RAM está curta: a máquina está paginando`,
        action: "aumentar o swap ou liberar memória",
      };
    }
    if (ratio > p.swapThreshold) {
      return { ...base, value, tone: "neutral", why: `${Math.round(ratio * 100)}% em uso, mas a RAM está sobrando: são páginas antigas que o sistema deixou no swap, não pressão`, action: "" };
    }
    return { ...base, value, tone: "ok", why: `${Math.round(ratio * 100)}% em uso, abaixo do limiar de ${Math.round(p.swapThreshold * 100)}%`, action: "" };
  })();

  const cpu: MachineChip = (() => {
    const base = { id: "cpu" as const, label: "CPU" };
    if (i.cores === null || i.load1 === null) return { ...base, value: "?", tone: "unknown", why: UNREADABLE("a carga"), action: "" };
    const value = `${i.load1.toFixed(1)} / ${i.cores}`;
    if (i.load1 <= i.cores) return { ...base, value, tone: "ok", why: `carga de 1 min (${i.load1.toFixed(1)}) dentro dos ${i.cores} núcleos`, action: "" };
    return {
      ...base,
      value,
      tone: i.load1 >= CPU_BAD_RATIO * i.cores ? "bad" : "warn",
      why: `carga de 1 min (${i.load1.toFixed(1)}) acima dos ${i.cores} núcleos: tudo na máquina fica mais lento`,
      action: "esperar agentes terminarem ou baixar o máximo em Configurações → Máquinas",
    };
  })();

  const disk: MachineChip = (() => {
    const base = { id: "disk" as const, label: "disco" };
    if (i.freeDiskGB === null) return { ...base, value: "?", tone: "unknown", why: UNREADABLE("o disco livre"), action: "" };
    const value = `${gb(i.freeDiskGB)} livres`;
    if (t.diskSlots >= 1) return { ...base, value, tone: "ok", why: `sobra para ${t.diskSlots} agente(s) além da reserva de ${gb(p.reserveDiskGB)}`, action: "" };
    return {
      ...base,
      value,
      tone: i.freeDiskGB < p.reserveDiskGB ? "bad" : "warn",
      why: `abaixo da reserva (${gb(p.reserveDiskGB)}) mais o espaço de 1 agente (${gb(p.perAgentDiskGB)})`,
      action: "limpar worktrees antigos e `parity-output`",
    };
  })();

  return [ram, swap, cpu, disk];
}

/** The chip that says why the run does not parallelise: how many agents fit now, and what limits it. */
export function fitChip(c: Capacity): { text: string; tone: ChipTone; title: string } {
  const by = { memory: "RAM", cpu: "CPU", swap: "swap", disk: "disco", max: "teto do orçamento", unknown: "medida incompleta" }[c.limitedBy];
  const text = c.slots < 1 ? `sem folga · ${by}` : `cabem ${c.slots} · ${by}`;
  const tone: ChipTone = c.slots < 1 ? "bad" : c.unknown.length > 0 ? "unknown" : "neutral";
  return { text, tone, title: `${capacityText(c)}${c.advice ? `. ${c.advice}` : ""}` };
}

/** One measure as the header shows it: short enough for three to fit beside the run's own controls. */
export interface HeaderMeasure {
  id: ChipId | "machines" | "fit";
  text: string;
  tone: ChipTone;
  title: string;
}

/**
 * The header's machine: memory, processor and disk, always, so a person sees the room shrink before it limits the
 * run. Swap joins them only when it alerts. The load goes as a share of the cores, and can pass 100%.
 */
export function headerMachine(c: Capacity | null | undefined): HeaderMeasure[] | null {
  const chips = machineChips(c);
  const i = c?.inputs;
  if (!chips || !i) return null;
  // "RAM 2.3 GB" did not say whether that was used or free: each says which, and its total where one is measured.
  const short: Record<ChipId, string> = {
    ram: i.availableGB === null ? "?" : `${gb(i.availableGB)} livres`,
    swap: i.swapUsedGB === null || i.swapTotalGB === null ? "?" : `${gb(i.swapUsedGB)} de ${gb(i.swapTotalGB)} em uso`,
    cpu: i.load1 === null || !i.cores ? "?" : `${Math.round((i.load1 / i.cores) * 100)}% de ${i.cores} núcleos`,
    disk: i.freeDiskGB === null ? "?" : `${gb(i.freeDiskGB)} livres`,
  };
  const others = c.others ?? [];
  const one = chips
    .filter((k) => k.id !== "swap" || k.tone === "warn" || k.tone === "bad")
    .map((k): HeaderMeasure => ({
      id: k.id,
      text: `${k.label} ${short[k.id]}`,
      tone: k.tone,
      title: `${k.label} ${k.value}: ${k.why}${k.action ? `. O que fazer: ${k.action}` : ""}`,
    }));
  const row = others.length ? machinesSum(c, others) : one;
  // No room for one more agent, and no measure above says so (a busy processor is short of an agent before it alerts).
  const room = [c, ...others.filter((m) => !m.silent)].some((m) => (m.slots ?? 0) >= 1);
  if (!room && !row.some((m) => m.id !== "machines" && m.tone !== "ok" && m.tone !== "neutral")) {
    const fit = fitChip(c);
    row.push({ id: "fit", text: fit.text, tone: fit.tone, title: fit.title });
  }
  return row;
}

/**
 * Several computers as one: each measure is the sum of those that could be read, its title has each of them, and its
 * colour is the best one's, since a full computer beside a free one holds nothing. One that stopped answering is out
 * of the sum, and the count says so.
 */
function machinesSum(c: Capacity, others: OtherMachine[]): HeaderMeasure[] {
  const live: Array<Partial<Capacity> & { name: string }> = [{ ...c, name: "este computador" }, ...others.filter((m) => !m.silent)];
  const silent = others.filter((m) => m.silent);
  const each = live.map((m) => ({ name: m.name, i: m.inputs, chips: machineChips(m as Capacity) }));
  const total = live.length + silent.length;
  const count: HeaderMeasure = {
    id: "machines",
    text: silent.length ? `${live.length} de ${total} máquinas` : `${total} máquinas`,
    tone: silent.length ? "warn" : "neutral",
    title: [...live.map((m) => m.name), ...silent.map((m) => `${m.name}: parou de responder, fora da soma`)].join("\n"),
  };
  const rank: ChipTone[] = ["ok", "neutral", "warn", "bad"];
  const sum = (id: ChipId, of: (i: MachineInputs) => [number | null | undefined, number | null | undefined], say: (x: number, all: number | null) => string): HeaderMeasure => {
    const read = each.flatMap((m) => {
      const chip = m.chips?.find((k) => k.id === id);
      const [x, all] = m.i ? of(m.i) : [];
      return chip && chip.tone !== "unknown" && typeof x === "number" ? [{ x, all: all ?? null, tone: chip.tone }] : [];
    });
    const label = id === "ram" ? "RAM" : id === "cpu" ? "CPU" : id === "disk" ? "disco" : "swap";
    const all = read.reduce<number | null>((n, r) => (n === null || r.all === null ? null : n + r.all), 0);
    return {
      id,
      text: `${label} ${read.length ? say(read.reduce((n, r) => n + r.x, 0), all) : "?"}`,
      tone: rank.find((t) => read.some((r) => r.tone === t)) ?? "unknown",
      title: each
        .map((m) => {
          const k = m.chips?.find((x) => x.id === id);
          return `${m.name}: ${k ? `${k.tone === "unknown" ? "" : `${k.value}, `}${k.why}` : "ainda não disse o que tem"}`;
        })
        .join("\n"),
    };
  };
  const row = [
    sum("ram", (i) => [i.availableGB, i.totalGB], (x, all) => `${gb(x)} livres${all === null ? "" : ` de ${gb(all)}`}`),
    sum("swap", (i) => [i.swapUsedGB, i.swapTotalGB], (x, all) => `${gb(x)} de ${gb(all ?? 0)} em uso`),
    sum("cpu", (i) => [i.load1, i.cores], (x, all) => `${Math.round((x / (all || 1)) * 100)}% de ${all} núcleos`),
    sum("disk", (i) => [i.freeDiskGB, null], (x) => `${gb(x)} livres`),
  ];
  return [count, ...row.filter((m) => m.id !== "swap" || m.tone === "warn" || m.tone === "bad")];
}
