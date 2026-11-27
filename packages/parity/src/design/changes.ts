// What changed between two versions of the same .fig. A designer hands over a new file and the
// migration has to know WHICH nodes moved, not re-read 7000px of frame hoping to spot it. Node
// ids survive a save, so the two scenes are joined by id and compared on the values Figma draws
// (`describe`, the same line `inspect` prints) plus the image fill's content hash, which the
// printed line does not carry: a photo swapped for another of the same name and size is the most
// common update there is, and it changes nothing else.
import { describe } from "./inspect.ts";
import type { LocalDesign } from "./local.ts";
import { type Scene, type VNode, expand, framesOf, gid, pagesOf } from "./fig/scene.ts";

type ChangeField = "name" | "position" | "size" | "text" | "image" | "style";

type NodeChange = {
  id: string;
  name: string;
  type: string;
  change: "added" | "removed" | "changed";
  /** Which of the drawn values differ (only on `changed`). */
  fields?: ChangeField[];
  before?: string;
  after?: string;
  /** The frame's direct child this node sits under (itself, for a direct child). */
  top: { id: string; name: string };
  /** Frame-relative box, CSS px, of the newer version (the older one for `removed`). */
  box: [x: number, y: number, w: number, h: number];
};

type FrameChanges = {
  id: string;
  name: string;
  status: "added" | "removed" | "changed" | "unchanged";
  /** Nodes compared in this frame (the newer version). */
  nodes: number;
  changes: NodeChange[];
};

export type DesignChanges = {
  /** Frames present in both versions and actually compared. Zero is "nothing compared", not "no changes". */
  compared: number;
  changed: number;
  frames: FrameChanges[];
};

type Entry = {
  id: string;
  name: string;
  type: string;
  line: string;
  text?: string;
  images: string;
  x: number;
  y: number;
  w: number;
  h: number;
  top: { id: string; name: string };
};

// A tenth of a px: a re-save can move a float in its last digits, and that is not a change.
const q = (v: number | undefined) => Math.round((v ?? 0) * 10) / 10;

const imageHashes = (n: VNode) =>
  ((n.fillPaints ?? []) as any[])
    .filter((p) => p.visible !== false && p.type === "IMAGE" && p.image?.hash)
    .map((p) => Buffer.from(p.image.hash).toString("hex"))
    .join(",");

/** Every visible node of a frame (instances expanded), keyed by id + occurrence. */
function index(scene: Scene, frame: any): Map<string, Entry> {
  const out = new Map<string, Entry>();
  const seen = new Map<string, number>();
  const visit = (n: VNode, ox: number, oy: number, top: Entry["top"] | null) => {
    if (n.visible === false) return;
    const id = n.guid ? gid(n.guid) : `?${n.name}`;
    const x = ox + (n.transform?.m02 ?? 0);
    const y = oy + (n.transform?.m12 ?? 0);
    const t = top ?? { id, name: String(n.name ?? "") };
    // An instance's internals repeat the symbol's ids once per instance: the occurrence keeps
    // two buttons from colliding without tying the key to a parent that may be regrouped.
    const k = seen.get(id) ?? 0;
    seen.set(id, k + 1);
    out.set(`${id}#${k}`, {
      id,
      name: String(n.name ?? ""),
      type: String(n.type ?? ""),
      line: describe(scene, n),
      text: n.textData?.characters,
      images: imageHashes(n),
      x: q(x),
      y: q(y),
      w: q(n.size?.x),
      h: q(n.size?.y),
      top: t,
    });
    if (n.type === "VECTOR" || n.type === "BOOLEAN_OPERATION") return;
    for (const c of n.kids) visit(c, x, y, t);
  };
  // The frame itself is the origin; its own position on the canvas is not a change of the page.
  for (const c of expand(scene, frame).kids) visit(c, 0, 0, null);
  return out;
}

// `describe` opens with `TYPE "name" WxH @x,y`; what follows the first ` | ` is paint, border,
// type… Position and size are compared from the numbers, so the head is dropped here.
const tail = (line: string) => line.slice(line.indexOf(" | ") + 1 || line.length);

function fieldsOf(a: Entry, b: Entry): ChangeField[] {
  const f: ChangeField[] = [];
  if (a.name !== b.name) f.push("name");
  if (a.x !== b.x || a.y !== b.y) f.push("position");
  if (a.w !== b.w || a.h !== b.h) f.push("size");
  if ((a.text ?? "") !== (b.text ?? "")) f.push("text");
  if (a.images !== b.images) f.push("image");
  // A text node's line carries its characters and an image node's its name: only what the
  // fields above did not already explain counts as a style change.
  const strip = (e: Entry) => tail(e.line).replace(JSON.stringify(e.text ?? "").replace(/\u2028/g, "⏎(shift+enter)"), "").replace(/IMG\([^)]*\)/g, "IMG");
  if (strip(a) !== strip(b)) f.push("style");
  return f;
}

const frames = (d: LocalDesign) =>
  new Map(pagesOf(d.scene).flatMap((p) => framesOf(d.scene, p)).map((f) => [gid(f.guid), f] as const));

/** `only`: frame ids or names in scope (the intake's `source.design.frames`); absent = every frame. */
export function designChanges(prev: LocalDesign, next: LocalDesign, only?: ReadonlySet<string>): DesignChanges {
  const [A, B] = [frames(prev), frames(next)];
  const inScope = (id: string, f: any) => !only || only.has(id) || only.has(String(f.name ?? ""));
  const result: FrameChanges[] = [];
  let compared = 0;
  for (const [id, fb] of B) {
    if (!inScope(id, fb)) continue;
    const fa = A.get(id);
    const name = String(fb.name ?? "");
    if (!fa) {
      result.push({ id, name, status: "added", nodes: index(next.scene, fb).size, changes: [] });
      continue;
    }
    compared++;
    const [ia, ib] = [index(prev.scene, fa), index(next.scene, fb)];
    const changes: NodeChange[] = [];
    const row = (e: Entry) => ({ id: e.id, name: e.name, type: e.type, top: e.top, box: [e.x, e.y, e.w, e.h] as NodeChange["box"] });
    for (const [k, b] of ib) {
      const a = ia.get(k);
      if (!a) changes.push({ ...row(b), change: "added", after: b.line });
      else {
        const fields = fieldsOf(a, b);
        if (fields.length) changes.push({ ...row(b), change: "changed", fields, before: a.line, after: b.line });
      }
    }
    for (const [k, a] of ia) if (!ib.has(k)) changes.push({ ...row(a), change: "removed", before: a.line });
    // Top to bottom: the order a person reads the page in.
    changes.sort((x, y) => x.box[1] - y.box[1] || x.box[0] - y.box[0]);
    result.push({ id, name, status: changes.length ? "changed" : "unchanged", nodes: ib.size, changes });
  }
  for (const [id, fa] of A)
    if (!B.has(id) && inScope(id, fa))
      result.push({ id, name: String(fa.name ?? ""), status: "removed", nodes: 0, changes: [] });
  return { compared, changed: result.filter((f) => f.status !== "unchanged").length, frames: result };
}

/** A few lines a person or an agent can act on; the JSON carries every node. */
export function formatChanges(c: DesignChanges, limit = 60): string {
  const lines: string[] = [];
  for (const f of c.frames) {
    if (f.status === "unchanged") {
      lines.push(`${f.id}  ${f.name}  unchanged (${f.nodes} nodes compared)`);
      continue;
    }
    if (f.status !== "changed") {
      lines.push(`${f.id}  ${f.name}  frame ${f.status}`);
      continue;
    }
    const n = (k: NodeChange["change"]) => f.changes.filter((x) => x.change === k).length;
    lines.push(`${f.id}  ${f.name}  ${n("changed")} changed, ${n("added")} added, ${n("removed")} removed (of ${f.nodes} nodes)`);
    for (const x of f.changes.slice(0, limit))
      lines.push(
        `  ${x.change === "changed" ? `changed ${x.fields?.join("+")}` : x.change}  ${x.id}  ${x.type} "${x.name.slice(0, 60)}"  y=${Math.round(x.box[1])}${x.top.id !== x.id ? `  in "${x.top.name.slice(0, 40)}"` : ""}`,
      );
    if (f.changes.length > limit) lines.push(`  … ${f.changes.length - limit} more (use --json)`);
  }
  return lines.join("\n");
}
