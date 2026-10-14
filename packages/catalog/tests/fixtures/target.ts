/** In-memory target: records every call, keeps just enough state for plan/load/rollback. */

import type {
  Target,
  TargetCategory,
  TargetImage,
  TargetProduct,
  TargetVariant,
} from "../../src/types.ts";

type Hooks = Partial<Record<keyof Target, (...args: never[]) => unknown>>;

export function fakeTarget(
  seed: {
    categories?: TargetCategory[];
    products?: (TargetProduct & { variants?: TargetVariant[]; images?: TargetImage[] })[];
  } = {},
  hooks: Hooks = {},
) {
  const calls: string[] = [];
  const categories = [...(seed.categories ?? [])];
  const products = new Map(
    (seed.products ?? []).map((p) => [
      p.id,
      { ...p, variants: [...(p.variants ?? [])], images: [...(p.images ?? [])] },
    ]),
  );
  let nextId = 1000;
  const hit = async <T>(
    name: keyof Target,
    label: string,
    args: unknown[],
    fn: () => T,
  ): Promise<T> => {
    calls.push(label);
    const h = hooks[name] as ((...a: unknown[]) => unknown) | undefined;
    if (h) {
      const r = await h(...args);
      if (r !== undefined) return r as T;
    }
    return fn();
  };
  const prod = (id: number) => {
    const p = products.get(id);
    if (!p) throw new Error(`HTTP 404 product ${id}`);
    return p;
  };
  const target: Target = {
    storeId: "S1",
    listCategories: () => hit("listCategories", "GET categories", [], () => categories),
    createCategory: (b) =>
      hit(
        "createCategory",
        `POST category ${JSON.stringify((b as { handle: unknown }).handle)}`,
        [b],
        () => {
          const c = { id: nextId++, ...(b as object) } as TargetCategory;
          categories.push(c);
          return c;
        },
      ),
    updateCategory: (id, b) =>
      hit("updateCategory", `PUT category ${id}`, [id, b], () => undefined),
    deleteCategory: (id) => hit("deleteCategory", `DELETE category ${id}`, [id], () => undefined),
    findProductByHandle: (h) =>
      hit("findProductByHandle", `GET handle ${h}`, [h], () =>
        [...products.values()].find((p) => p.handle?.pt === h),
      ),
    listProducts: () => hit("listProducts", "GET products", [], () => [...products.values()]),
    getProduct: (id) => hit("getProduct", `GET product ${id}`, [id], () => prod(id)),
    createProduct: (b) =>
      hit(
        "createProduct",
        `POST product ${(b as { handle: { pt: string } }).handle.pt}`,
        [b],
        () => {
          const body = b as unknown as TargetProduct & {
            images: { src: string; position: number }[];
            variants: TargetVariant[];
          };
          const id = nextId++;
          const p = {
            ...body,
            id,
            images: body.images.map((im, i) => ({
              id: id * 100 + i,
              src: im.src,
              position: im.position,
            })),
            variants: body.variants.map((v, i) => ({ ...v, id: id * 100 + 50 + i })),
          };
          products.set(id, p);
          return p;
        },
      ),
    updateProduct: (id, b) => hit("updateProduct", `PUT product ${id}`, [id, b], () => undefined),
    deleteProduct: (id) =>
      hit("deleteProduct", `DELETE product ${id}`, [id], () => {
        products.delete(id);
      }),
    listVariants: (id) =>
      hit("listVariants", `GET variants ${id}`, [id], () => [...prod(id).variants]),
    createVariant: (id, b) =>
      hit("createVariant", `POST variant ${id}`, [id, b], () => {
        const v = { ...(b as object), id: nextId++ } as TargetVariant;
        prod(id).variants.push(v);
        return v;
      }),
    updateVariant: (pid, id, b) =>
      hit("updateVariant", `PUT variant ${pid}/${id}`, [pid, id, b], () => undefined),
    patchVariants: (id, rows) =>
      hit(
        "patchVariants",
        `PATCH variants ${id} ${JSON.stringify(rows)}`,
        [id, rows],
        () => undefined,
      ),
    listImages: (id) => hit("listImages", `GET images ${id}`, [id], () => [...prod(id).images]),
    createImage: (id, b) =>
      hit("createImage", `POST image ${id} ${b.src.split("/").pop()}`, [id, b], () => {
        const im = { id: nextId++, ...b };
        prod(id).images.push(im);
        return im;
      }),
    updateImage: (pid, id, b) =>
      hit("updateImage", `PUT image ${pid}/${id} ${b.position}`, [pid, id, b], () => undefined),
    deleteImage: (pid, id) =>
      hit("deleteImage", `DELETE image ${pid}/${id}`, [pid, id], () => undefined),
    countProducts: (id) => hit("countProducts", `COUNT ${id}`, [id], () => 0),
  };
  return { target, calls, products, categories };
}
