// Icons and logos as SVG, rendered from the .fig — the "Export SVG" a dev would do in Figma.
// An icon inside an instance has no node id of its own, so the expanded tree is walked and
// the VNode itself is rendered.
import { renderExpanded } from "../fig/render-svg.ts";
import { type Scene, type VNode, expand, findNode } from "../fig/scene.ts";

const VECTOR = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE"]);
const BOX = new Set(["FRAME", "INSTANCE", "SYMBOL", "GROUP", "COMPONENT_SET"]);
const MAX_ICON = 128; // CSS px: a bigger vector-only frame is an illustration, not an icon

const hasKind = (n: VNode, pred: (n: VNode) => boolean): boolean =>
  pred(n) || n.kids.some((k) => k.visible !== false && hasKind(k, pred));
const hasImage = (n: VNode) => (n.fillPaints ?? []).some((p: any) => p.type === "IMAGE");

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "icon";

export type Icon = { name: string; svg: string; width: number; height: number };

/**
 * Icons under a node: a vector layer, or a small frame/instance made only of vectors (no
 * text, no photo). Names come from the layer; duplicates get a numeric suffix.
 */
export function collectIcons(scene: Scene, id: string): Icon[] {
  const root = findNode(scene, id);
  if (!root) throw new Error(`node ${id} not found`);
  const icons: Icon[] = [];
  const names = new Map<string, number>();
  const take = (n: VNode) => {
    const base = slug(n.name ?? "icon");
    const c = (names.get(base) ?? 0) + 1;
    names.set(base, c);
    const { svg, width, height } = renderExpanded(scene, n, { imageHref: () => "" });
    icons.push({ name: c > 1 ? `${base}-${c}` : base, svg, width, height });
  };
  const visit = (n: VNode, top: boolean) => {
    if (n.visible === false) return;
    if (!top && VECTOR.has(n.type)) return take(n);
    const small = (n.size?.x ?? 0) <= MAX_ICON && (n.size?.y ?? 0) <= MAX_ICON;
    if (
      !top &&
      BOX.has(n.type) &&
      small &&
      hasKind(n, (k) => VECTOR.has(k.type)) &&
      !hasKind(n, (k) => k.type === "TEXT" || hasImage(k))
    )
      return take(n);
    for (const k of n.kids) visit(k, false);
  };
  visit(expand(scene, root), true);
  return icons;
}
