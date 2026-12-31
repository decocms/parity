import type { LoginAdapter } from "./index.ts";

/**
 * VTEX's login, as the platform serves it: the IO login app (`vtex.login`, `vtex.my-authentication`,
 * `vtex.react-vtexid`) or the vtexid UI, on the store's host through a proxy route or on VTEX's own.
 */
export const vtexLogin: LoginAdapter = {
  platform: "vtex",
  host: /vtexid|myvtex|vtexcommercestable|vtex\.com/i,
  // NOT bare `__RUNTIME__`: deco storefronts define it too (found on a TanStack candidate).
  runtimeGlobal: "__RENDER_8_RUNTIME__",
  // NOT the bundle names: a storefront page that merely loads the login app's assets would read as
  // platform-served.
  runtimeHtml: /vtex\.render-runtime|\/_v\/segment|vtex-io/i,
  frame: /vtexid|\/login|authentication/i,
  frameHtml: /<iframe[^>]+(vtexid|authentication)/i,
  asset: /vtex\.(my-authentication|react-vtexid|login)@/i,
  servedBy: (headers) =>
    Object.keys(headers).some((h) => h.startsWith("x-vtex")) ||
    /vtex/i.test(`${headers["powered-by"] ?? ""} ${headers["x-powered-by"] ?? ""}`),
};
