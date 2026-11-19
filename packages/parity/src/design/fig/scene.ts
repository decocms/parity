// The slim scene: every node of a .fig, decoded once, minus fields nothing reads, plus
// instance expansion (overrides + post-layout data by overrideKey). Rendering, inspect
// and the provider's tree queries all read from here; a second decode of the same file
// would double the peak heap (~350 MB for 60k nodes), so there is none.
import { decodeMessage } from "./decode.ts";

export type Raw = Record<string, any>;
export type VNode = Raw & { kids: VNode[] };
export type Scene = {
  byId: Map<string, Raw>;
  children: Map<string, Raw[]>;
  blobs: Uint8Array[];
  /** VARIABLE nodes by library key and by guid. */
  vars: Map<string, Raw>;
};

export const gid = (g: { sessionID: number; localID: number }) => `${g.sessionID}:${g.localID}`;
const pathKey = (p: Raw) => (p?.guids ?? []).map(gid).join("/");
const num = (x: number) => +x.toFixed(3);

// Fields no renderer/inspector reads; dropping them (and rebuilding each node
// as a fresh object) cuts the decoded heap by more than half.
const UNUSED = new Set([
  "parameterConsumptionMap",
  "variableConsumptionMap",
  "editInfo",
  "prototypeInteractions",
  "phase",
  "userFacingVersion",
  "exportSettings",
  "pluginData",
  "pluginRelaunchData",
  "derivedSymbolDataLayoutVersion",
  "vectorData",
  "handoffStatusMap",
  "prototypeStartingPoint",
  "reactions",
]);

const slimText = (d: Raw | undefined) =>
  d && {
    glyphs: d.glyphs?.map((g: Raw) => ({
      commandsBlob: g.commandsBlob,
      position: g.position,
      fontSize: g.fontSize,
      firstCharacter: g.firstCharacter,
      advance: g.advance,
    })),
    decorations: d.decorations,
    baselines: d.baselines,
    fontMetaData: d.fontMetaData,
  };

function slim(n: Raw): Raw {
  const out: Raw = {};
  for (const k in n) if (!UNUSED.has(k)) out[k] = n[k];
  if (out.derivedTextData) out.derivedTextData = slimText(out.derivedTextData);
  if (out.derivedSymbolData) out.derivedSymbolData = out.derivedSymbolData.map(slim);
  if (out.symbolData?.symbolOverrides)
    out.symbolData = {
      ...out.symbolData,
      symbolOverrides: out.symbolData.symbolOverrides.map(slim),
    };
  return out;
}

export function buildScene(canvasFig: Uint8Array): Scene {
  const { message } = decodeMessage(canvasFig);
  const byId = new Map<string, Raw>();
  const children = new Map<string, Raw[]>();
  for (const n of message.nodeChanges ?? []) byId.set(gid(n.guid), slim(n));
  message.nodeChanges = undefined; // let the full decode be collected
  for (const n of byId.values()) {
    if (!n.parentIndex) continue;
    const p = gid(n.parentIndex.guid);
    const list = children.get(p);
    if (list) list.push(n);
    else children.set(p, [n]);
  }
  const pos = (n: Raw) => n.parentIndex.position as string;
  for (const list of children.values())
    list.sort((a, b) => (pos(a) < pos(b) ? -1 : pos(a) > pos(b) ? 1 : 0));
  const vars = new Map<string, Raw>();
  for (const n of byId.values())
    if (n.type === "VARIABLE") {
      vars.set(gid(n.guid), n);
      if (n.key) vars.set(n.key, n);
    }
  return {
    byId,
    children,
    blobs: (message.blobs ?? []).map((b: Raw) => b.bytes),
    vars,
  };
}

/**
 * Paints keep a cached `color` next to `colorVar`; the cache can be stale
 * (e.g. a library variable updated later), Figma shows the variable's value.
 */
// ponytail: first mode only — add per-frame variableModeBySetMap when a file uses modes
export function resolveColor(scene: Scene, color: Raw, colorVar: Raw | undefined, depth = 0): Raw {
  const alias = colorVar?.value?.alias;
  if (!alias || depth > 8) return color;
  const v = scene.vars.get(alias.assetRef?.key ?? (alias.guid && gid(alias.guid)));
  const value = v?.variableDataValues?.entries?.[0]?.variableData?.value;
  if (value?.colorValue) return value.colorValue;
  if (value?.alias) return resolveColor(scene, color, { value }, depth + 1);
  return color;
}

// ---------------------------------------------------------------- instances

const strip = ({ guidPath: _, ...rest }: Raw) => rest;
const mergeInto = (m: Map<string, Raw>, k: string, v: Raw) => m.set(k, { ...m.get(k), ...v });
const under = (m: Map<string, Raw>, key: string) =>
  new Map(
    [...m].filter(([k]) => k.startsWith(`${key}/`)).map(([k, v]) => [k.slice(key.length + 1), v]),
  );

/** Component property values (bool / text / instance swap) by def id. */
function propValues(scene: Scene, sym: Raw, assignments: Raw[]) {
  const vals = new Map<string, Raw>();
  for (const a of assignments) vals.set(gid(a.defID), a.value);
  // Variants carry defs that point at the component set's defs; accept both ids.
  for (const d of sym.componentPropDefs ?? []) {
    if (!d.parentPropDefId) continue;
    const [id, parent] = [gid(d.id), gid(d.parentPropDefId)];
    if (vals.has(parent) && !vals.has(id)) vals.set(id, vals.get(parent) as Raw);
    if (vals.has(id) && !vals.has(parent)) vals.set(parent, vals.get(id) as Raw);
  }
  void scene;
  return vals;
}

function applyPropRefs(node: Raw, vals: Map<string, Raw>) {
  for (const ref of node.componentPropRefs ?? []) {
    const v = vals.get(gid(ref.defID));
    if (!v || ref.isDeleted) continue;
    if (ref.componentPropNodeField === "VISIBLE" && "boolValue" in v) node.visible = v.boolValue;
    else if (ref.componentPropNodeField === "TEXT_DATA" && v.textValue) node.textData = v.textValue;
    else if (ref.componentPropNodeField === "OVERRIDDEN_SYMBOL_ID" && v.guidValue)
      node.overriddenSymbolID = v.guidValue;
  }
}

function expandInstance(
  scene: Scene,
  inst: Raw,
  assignments: Raw[],
  outerOv: Map<string, Raw>,
  outerDv: Map<string, Raw>,
  depth: number,
): VNode {
  const symId = inst.overriddenSymbolID ?? inst.symbolData?.symbolID;
  const sym = symId && scene.byId.get(gid(symId));
  if (!sym || depth > 32) return { ...inst, kids: [] };
  // Outer overrides / outer derived layout win over the nested instance's own.
  const ov = new Map<string, Raw>();
  for (const o of inst.symbolData?.symbolOverrides ?? [])
    mergeInto(ov, pathKey(o.guidPath), strip(o));
  for (const [k, v] of outerOv) mergeInto(ov, k, v);
  const dv = new Map<string, Raw>();
  for (const o of inst.derivedSymbolData ?? []) mergeInto(dv, pathKey(o.guidPath), strip(o));
  for (const [k, v] of outerDv) mergeInto(dv, k, v);
  const vals = propValues(scene, sym, assignments);

  // Paths only gain a segment at instance boundaries.
  const child = (c: Raw, prefix: string): VNode => {
    const key = prefix + gid(c.overrideKey ?? c.guid);
    const node: Raw = { ...c, ...ov.get(key), ...dv.get(key) };
    applyPropRefs(node, vals);
    if (node.type === "INSTANCE")
      return expandInstance(
        scene,
        node,
        [...(c.componentPropAssignments ?? []), ...(ov.get(key)?.componentPropAssignments ?? [])],
        under(ov, key),
        under(dv, key),
        depth + 1,
      );
    return {
      ...node,
      kids: (scene.children.get(gid(c.guid)) ?? []).map((k) => child(k, prefix)),
    };
  };

  const rootKey = gid(sym.overrideKey ?? sym.guid);
  return {
    ...sym,
    ...inst,
    ...ov.get(rootKey),
    ...dv.get(rootKey),
    type: "INSTANCE",
    kids: (scene.children.get(gid(sym.guid)) ?? []).map((c) => child(c, "")),
  };
}

export function expand(scene: Scene, n: Raw): VNode {
  if (n.type === "INSTANCE")
    return expandInstance(scene, n, n.componentPropAssignments ?? [], new Map(), new Map(), 0);
  return {
    ...n,
    kids: (scene.children.get(gid(n.guid)) ?? []).map((c) => expand(scene, c)),
  };
}

// ---------------------------------------------------------------- tree queries

// Render caches (glyph outlines, baked instance trees, geometry blob refs): useless to an
// agent and the bulk of the decoded data.
const DROP = new Set([
  "guid",
  "parentIndex",
  "derivedTextData",
  "derivedSymbolData",
  "vectorData",
  "fillGeometry",
  "strokeGeometry",
]);

// JSON-safe: bigint → string, 20-byte image hashes → hex, other bytes elided.
const replacer = (_: string, v: unknown) =>
  typeof v === "bigint"
    ? v.toString()
    : v instanceof Uint8Array
      ? v.length === 20
        ? Buffer.from(v).toString("hex")
        : `[${v.length} bytes]`
      : v;

export const kidsOf = (scene: Scene, n: Raw): Raw[] => scene.children.get(gid(n.guid)) ?? [];
export const summary = (n: Raw) => ({
  id: gid(n.guid),
  type: n.type as string,
  name: n.name as string | undefined,
});

export function documentOf(scene: Scene): Raw {
  for (const n of scene.byId.values()) if (n.type === "DOCUMENT") return n;
  throw new Error("no DOCUMENT node");
}

/** Pages a user sees (internal-only canvases hold library plumbing). */
export const pagesOf = (scene: Scene): Raw[] =>
  kidsOf(scene, documentOf(scene)).filter((c) => c.type === "CANVAS" && !c.internalOnly);

export function* walk(scene: Scene, n: Raw): Generator<Raw> {
  yield n;
  for (const c of kidsOf(scene, n)) yield* walk(scene, c);
}

export const findNode = (scene: Scene, id: string): Raw | undefined =>
  scene.byId.get(id.replace("-", ":"));

/** Properties of a node (render caches dropped), children expanded to `depth`. */
export function view(scene: Scene, n: Raw, depth = 1): any {
  const props: Raw = {};
  for (const k in n) if (!DROP.has(k)) props[k] = n[k];
  return {
    id: gid(n.guid),
    ...JSON.parse(JSON.stringify(props, replacer)),
    children: kidsOf(scene, n).map((c) => (depth > 0 ? view(scene, c, depth - 1) : summary(c))),
  };
}

/**
 * The top-level frame a node sits in: the screen it is drawn on. A Section is a container like the
 * page, not a screen, so a frame inside one is still top-level. An instance-internal id
 * (`I<instance>;<inner>…`) is not in `byId`: it is drawn wherever its instance is. The node itself
 * when it is top-level; undefined when the id is unknown.
 */
export function topFrameOf(scene: Scene, id: string): Raw | undefined {
  const instance = /^I(\d+[:-]\d+)(?:;|$)/.exec(id)?.[1];
  let n = findNode(scene, instance ?? id);
  for (let i = 0; n && i < 1000; i++) {
    const p = n.parentIndex && scene.byId.get(gid(n.parentIndex.guid));
    if (!p || p.type === "CANVAS" || p.type === "DOCUMENT" || p.type === "SECTION") return n;
    n = p;
  }
  return undefined;
}

/**
 * The frames on a page as a person sees them: a Section is a container on the canvas, not a screen,
 * so its children (nested Sections too) are listed in its place.
 */
export function framesOf(scene: Scene, page: Raw): Raw[] {
  return kidsOf(scene, page).flatMap((n) => (n.type === "SECTION" ? framesOf(scene, n) : [n]));
}
