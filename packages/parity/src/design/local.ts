// DesignProvider over a .fig on disk. The file is decoded once into the slim scene; the
// zip's images/ stay on disk and are read per sha1 when a render needs them.
import type {
  DesignHit,
  DesignNode,
  DesignPage,
  DesignProvider,
  DesignRender,
  DesignStyle,
  DesignText,
  DesignTokens,
  DesignVariable,
} from "./provider.ts";
import { rasterize } from "./fig/raster.ts";
import {
  type Raw,
  type Scene,
  buildScene,
  documentOf,
  findNode,
  framesOf,
  gid,
  pagesOf,
  summary,
  view,
  walk,
} from "./fig/scene.ts";
import { extractCanvas, openFigBlob, readZipEntry } from "./fig/zip.ts";
import { pngSize } from "./png.ts";
import { formatInspect, hex, inspectNode, paints } from "./inspect.ts";

const LIMIT = 200;
const r = (x: number) => Math.round(x * 100) / 100;

export class LocalDesign implements DesignProvider {
  readonly kind = "local" as const;
  constructor(
    readonly file: string,
    readonly scene: Scene,
    readonly blob: Blob,
  ) {}

  /** Original image fill bytes (images/<sha1> in the .fig zip). */
  image = (sha1: string) => readZipEntry(this.blob, `images/${sha1}`);

  private node_(id: string): Raw {
    const n = findNode(this.scene, id);
    if (!n) throw new Error(`node ${id} not found`);
    return n;
  }

  async pages(): Promise<DesignPage[]> {
    return pagesOf(this.scene).map((p) => ({
      ...summary(p),
      frames: framesOf(this.scene, p).map((f) => ({
        ...summary(f),
        width: r(f.size?.x ?? 0),
        height: r(f.size?.y ?? 0),
      })),
    }));
  }

  async node(id: string, depth = 1): Promise<DesignNode | null> {
    const n = findNode(this.scene, id);
    return n ? view(this.scene, n, depth) : null;
  }

  async search(q: { query?: string; type?: string; under?: string }): Promise<DesignHit[]> {
    const needle = (q.query ?? "").toLowerCase();
    const start = q.under ? this.node_(q.under) : documentOf(this.scene);
    const hits: DesignHit[] = [];
    for (const n of walk(this.scene, start)) {
      if (q.type && n.type !== q.type) continue;
      const text = n.textData?.characters as string | undefined;
      if (needle && !`${n.name ?? ""}\n${text ?? ""}`.toLowerCase().includes(needle)) continue;
      hits.push({ ...summary(n), text: text?.slice(0, 200) });
      if (hits.length >= LIMIT) break;
    }
    return hits;
  }

  async texts(id: string): Promise<DesignText[]> {
    return [...walk(this.scene, this.node_(id))]
      .filter((n) => n.textData?.characters)
      .map((n) => ({ id: gid(n.guid), name: n.name, text: n.textData.characters }));
  }

  async tokens(): Promise<DesignTokens> {
    const styles: DesignStyle[] = [];
    const variables: DesignVariable[] = [];
    for (const n of this.scene.byId.values()) {
      if (n.styleType && n.styleType !== "NONE")
        styles.push({
          id: gid(n.guid),
          name: n.name,
          styleType: n.styleType,
          value: this.styleValue(n),
        });
      else if (n.type === "VARIABLE") variables.push(this.variable(n));
    }
    return { styles, variables };
  }

  private styleValue(n: Raw): unknown {
    switch (n.styleType) {
      case "FILL":
        return paints(this.scene, n.fillPaints);
      case "TEXT":
        return {
          font: `${n.fontName?.family} ${n.fontName?.style}`,
          size: n.fontSize,
          lineHeight: n.lineHeight,
          letterSpacing: n.letterSpacing,
        };
      case "EFFECT":
        return (n.effects ?? []).map((e: Raw) => ({
          type: e.type,
          x: e.offset?.x ?? 0,
          y: e.offset?.y ?? 0,
          blur: e.radius ?? 0,
          spread: e.spread ?? 0,
          color: e.color && hex(e.color),
        }));
      default:
        return n.layoutGrids;
    }
  }

  private setsByKey?: Map<string, Raw>;
  private sets() {
    if (!this.setsByKey) {
      this.setsByKey = new Map();
      for (const n of this.scene.byId.values())
        if (n.type === "VARIABLE_SET") {
          this.setsByKey.set(gid(n.guid), n);
          if (n.key) this.setsByKey.set(n.key, n);
        }
    }
    return this.setsByKey;
  }

  /** One entry per mode, aliases followed to their final value. */
  private variable(n: Raw): DesignVariable {
    const ref = n.variableSetID;
    const set = this.sets().get(ref?.assetRef?.key ?? (ref?.guid && gid(ref.guid)));
    const modeNames = new Map<string, string>(
      (set?.variableSetModes ?? []).map((m: Raw) => [gid(m.id), m.name]),
    );
    const resolve = (value: Raw, depth = 0): unknown => {
      if (value?.alias && depth < 8) {
        const target = this.scene.vars.get(value.alias.assetRef?.key ?? gid(value.alias.guid));
        const v = target?.variableDataValues?.entries?.[0]?.variableData?.value;
        return v ? resolve(v, depth + 1) : undefined;
      }
      if (value?.colorValue) return hex(value.colorValue);
      for (const k of ["floatValue", "boolValue", "textValue", "stringValue"])
        if (value && k in value) return value[k];
      return undefined;
    };
    return {
      id: gid(n.guid),
      name: n.name,
      type: n.variableResolvedType,
      set: set?.name,
      value: (n.variableDataValues?.entries ?? []).map((e: Raw) => ({
        mode: modeNames.get(gid(e.modeID)) ?? gid(e.modeID),
        value: resolve(e.variableData?.value),
      })),
    };
  }

  async render(id: string, opts: { scale?: number; layer?: string; area?: "box" | "drawn" } = {}): Promise<DesignRender> {
    const scale = opts.scale ?? 2;
    const { png, missing } = await rasterize(this.scene, id, scale, this.image, opts.layer, opts.area);
    return { png, ...pngSize(png), scale, ...(missing.length ? { missing } : {}) };
  }

  async inspect(id: string): Promise<string> {
    return formatInspect(inspectNode(this.scene, id));
  }
}

export async function openLocal(path: string): Promise<LocalDesign> {
  const blob = await openFigBlob(path);
  const { canvas } = await extractCanvas(blob);
  return new LocalDesign(path, buildScene(canvas), blob);
}
