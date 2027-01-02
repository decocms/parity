/**
 * What the screens say of each computer that works for the migrations (#1071), for someone who does not write code.
 * Apart from `strings.ts`: only the browser's app draws these, and the one-file App of a host has no bytes to spare.
 */
import type { Capacity, MachineLimits, MachineMode, MigrationCard, OtherMachine } from "./hub.ts";

export const J = {
  title: "Computadores desta migração",
  hint: "O hub decide tudo: cada computador só faz a tarefa que recebe e devolve o trabalho.",
  here: "Este computador (onde o hub roda)",
  alone: "Só este computador trabalha nesta migração.",
  add: "Somar outro computador",
  waiting: "parado: nenhuma tarefa pronta para ele agora",
  /** No task, because what runs now runs on the hub's computer alone (`hub-only.ts`). */
  hubOnly: (setup: boolean) =>
    setup
      ? "sem tarefa agora: a preparação roda no computador do hub; recebe agentes quando a migração das páginas começar"
      : "sem tarefa agora: o passo em andamento roda no computador do hub",
  /** The hub's own, meanwhile: it runs those steps itself, outside the queue of tasks, so it is not idle. */
  hubDoes: (steps: string[]) =>
    steps.length ? `trabalhando em: ${steps.join(", ")}` : "trabalhando no passo em andamento",
  doing: (what: string) => `fazendo: ${what}`,
  command: "rodar o código do site (instalar, construir, conferir)",
  forHow: "há",
  joinedAgo: "conectado há",
  browser: "com navegador",
  noBrowser: "sem navegador: não pega tarefas que abrem páginas",
  ownAccount: "usa a conta dele",
  hubAccount: "usa a conta do hub",
  ownAccountHint: "Este computador não precisa de login do Claude: o hub escolhe a conta, com o limite e o horário dela, e a empresta junto com cada tarefa. Num hub sem login pelo Studio que roda com assinatura, acrescente --own-account ao segundo comando para ele usar o login que já tem; sem isso ele só roda código, sem agentes.",
  queued: (n: number) => (n === 1 ? "1 tarefa esperando um computador livre" : `${n} tarefas esperando um computador livre`),
  removeAfter: "Tirar depois desta tarefa",
  removeNow: "Tirar agora",
  removeNowHint: "A tarefa em andamento volta para a fila e outro computador refaz do começo.",
  removeFailed: "Não deu para tirar este computador",
  adminOnly: "Só quem administra a migração pode tirar um computador.",
};

export const MODE: Record<MachineMode, { label: string; hint: string }> = {
  shared: { label: "Uso compartilhado", hint: "Alguém trabalha nele: guarda memória e processador para a pessoa, e segura tarefa nova quando ela usa mais." },
  dedicated: { label: "Só para migrações", hint: "Usa quase tudo: guarda só o que evita o computador travar." },
};

const gb = (n: number) => `${n >= 10 ? Math.round(n) : n.toFixed(1).replace(".0", "").replace(".", ",")} GB`;

/** What it has and what is free, in one line; what could not be read is said as that. */
export function hasText(m: Pick<Capacity, "inputs">): string {
  const i = m.inputs;
  if (!i) return "ainda não disse o que tem";
  const of = i.totalGB ? ` de ${gb(i.totalGB)}` : "";
  return [
    i.availableGB === null ? "memória: não deu para ler" : `${gb(i.availableGB)} de memória livres${of}`,
    i.load1 === null || !i.cores ? "processador: não deu para ler" : `processador ${Math.round((i.load1 / i.cores) * 100)}% em uso, de ${i.cores} núcleos`,
    i.freeDiskGB === null ? "disco: não deu para ler" : `${gb(i.freeDiskGB)} de disco livres`,
  ].join(" · ");
}

/** The rule that holds its ceiling. */
export const ruleText = (l: MachineLimits): string =>
  ({
    manual: `o máximo posto à mão, ${l.max}`,
    budget: `o teto escolhido para esta migração, ${l.max}`,
    local: `o limite dado no próprio computador (--parallel ${l.max})`,
    machine: `o tamanho do computador, ${l.max} no total`,
  })[l.rule];

/** How many more tasks fit now, and what holds the number: its ceiling or what is free. `null` = nobody can say. */
export function fitText(m: Partial<Capacity> & Partial<Pick<OtherMachine, "silent" | "leaving" | "limitedUntil" | "commandsOnly" | "lacks">>): { more: number | null; text: string } {
  if (m.silent) return { more: null, text: "parou de responder: fora da conta até voltar" };
  if (m.leaving) return { more: 0, text: "sai assim que terminar a tarefa atual" };
  const { limits: l, params: p, inputs } = m;
  if (!l || !p || !inputs) return { more: null, text: "ainda não disse o que tem livre: pega uma tarefa de cada vez" };
  const left = Math.max(0, l.max - (m.running ?? 0));
  if (!left) return { more: 0, text: `cheio: ${ruleText(l)}` };
  const unread = (m.unknown ?? []).length > 0;
  const free = unread ? 0 : (m.slots ?? 0);
  const by = {
    memory: `a memória livre, com ${gb(p.reserveGB)} guardados`,
    cpu: p.reserveCores ? `o processador, com ${p.reserveCores} núcleos guardados` : "o processador",
    swap: "a memória, que já está indo para o disco",
    disk: `o disco livre, com ${gb(p.reserveDiskGB)} guardados`,
    max: ruleText(l),
    unknown: "uma medida que não deu para ler",
  }[unread ? "unknown" : left <= free ? "max" : (m.limitedBy ?? "unknown")];
  const more = Math.min(left, free);
  // Only for migrations and with nothing of ours to wait for: the board gives it one whatever it measured.
  if (more < 1 && l.mode === "dedicated" && !m.running) return { more: 1, text: `apertado, mas pega uma tarefa de cada vez: o limite é ${by}` };
  if (more < 1) return { more: 0, text: unread ? `uma tarefa de cada vez: o limite é ${by}` : `sem espaço para mais uma agora: o limite é ${by}` };
  const who = m.commandsOnly ? ", só de rodar código (a conta do hub não pode ser emprestada)" : "";
  const rest = m.limitedUntil ? `; a conta dele chegou ao limite de uso, e volta a pegar agentes em ${new Date(m.limitedUntil).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}` : "";
  return { more, text: `${more === 1 ? "cabe mais 1" : `cabem mais ${more}`} agora${who}: o limite é ${by}${rest}` };
}

/** Which tasks it is not sent, and what it would need to take them; null = it lacks nothing it said. */
export function lacksText(m: Pick<OtherMachine, "lacks">): string | null {
  const l = m.lacks;
  if (!l || !(l.packageManager || l.sandbox)) return null;
  return [
    l.packageManager && `não tem o ${l.packageManager}: não recebe tarefas que instalam, constroem ou conferem o site (instale o ${l.packageManager} nele e conecte de novo)`,
    l.sandbox && "não tem o sandbox do Claude Code: não recebe agentes que rodam com a conta emprestada ou com a dele (no Linux, instale bubblewrap e socat e conecte de novo)",
  ]
    .filter(Boolean)
    .join(" · ");
}

export const tasksText = (m: Partial<Capacity>): string | null =>
  m.limits && !(m as OtherMachine).silent ? `${m.running ?? 0} de ${m.limits.max} ${m.limits.max === 1 ? "tarefa" : "tarefas"}` : null;

/** The migration a second computer joins by default: the one running, which it is there to help; else the first. */
export const joinDefault = (
  local: Array<Pick<MigrationCard, "id" | "run" | "runState">>,
): string | undefined =>
  (
    local.find((m) => m.run === "running") ??
    local.find((m) => m.runState?.status === "running") ??
    local[0]
  )?.id;

const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;
/** The two commands that join a computer, as they are typed there; `tunnel`: what this one runs first when its address opens only here. */
export function joinCommands(o: { origin: string; migration: string; credential: string | null }): { commands: [string, string]; tunnel?: string } {
  const u = new URL(o.origin);
  const loopback = LOOPBACK.test(u.hostname);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return {
    commands: [
      `export PARITY_MACHINE_TOKEN=${o.credential ?? "<a credencial deste computador>"}`,
      `parity worker join --hub ${u.origin} --migration ${o.migration}${u.protocol === "http:" && !loopback ? " --private-http" : ""}`,
    ],
    ...(loopback ? { tunnel: `ssh -N -R ${port}:127.0.0.1:${port} outro-computador` } : {}),
  };
}
