import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A small store page with every shape of opening the recorder must handle, and the ones it must
 * refuse. `variant` builds a candidate from the same page: a drawer that never opens, or one with
 * the same box and other links.
 */
export interface StoreVariant {
  /** The hamburger does nothing. */
  menuNeverOpens?: boolean;
  /** The drawer's first-level links (same count, same box). */
  menuLinks?: Array<[string, string]>;
  /** The drawer's second level. */
  subLinks?: Array<[string, string]>;
  /** The mega menu also opens from the keyboard (`:focus-within`). */
  megaKeyboard?: boolean;
}

const DEFAULT_MENU: Array<[string, string]> = [
  ["/roupas", "Roupas"],
  ["/calcados", "Calçados"],
  ["/acessorios", "Acessórios"],
];
const DEFAULT_SUB: Array<[string, string]> = [
  ["/roupas/camisetas", "Camisetas"],
  ["/roupas/calcas", "Calças"],
];

export function storePage(v: StoreVariant = {}): string {
  const menu = (v.menuLinks ?? DEFAULT_MENU)
    .map(([h, t]) => `<li><a href="${h}">${t}</a></li>`)
    .join("");
  const sub = (v.subLinks ?? DEFAULT_SUB)
    .map(([h, t]) => `<li><a href="${h}">${t}</a></li>`)
    .join("");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<style>
  body { margin: 0; font-family: sans-serif; min-height: 1600px; }
  header { display: flex; gap: 12px; padding: 12px; background: #eee; }
  .mega { position: relative; list-style: none; display: flex; gap: 16px; margin: 0; padding: 0; }
  .mega .panel { display: none; position: absolute; top: 24px; left: 0; width: 600px; height: 200px; background: #fff; border: 1px solid #ccc; }
  .mega li:hover > .panel { display: block; }
  ${v.megaKeyboard ? ".mega li:focus-within > .panel { display: block; }" : ""}
  #drawer { position: fixed; top: 0; left: 0; bottom: 0; width: 300px; background: #fff; transform: translateX(-100%); transition: transform .15s; z-index: 10; }
  #drawer.open { transform: none; }
  #drawer .sub { display: none; }
  #drawer .sub.open { display: block; }
  #overlay { position: fixed; inset: 0; background: rgba(0,0,0,.4); opacity: 0; pointer-events: none; z-index: 9; }
  #overlay.open { opacity: 1; pointer-events: auto; }
  #minicart { position: fixed; top: 0; right: 0; bottom: 0; width: 320px; background: #fafafa; display: none; z-index: 10; }
  #minicart.open { display: block; }
</style></head><body>
<header>
  <button id="hamburger" aria-label="Abrir menu" aria-expanded="false">☰</button>
  <ul class="mega"><li><a href="/novidades">Novidades</a><div class="panel"><a href="/novidades/a">Linha A</a><a href="/novidades/b">Linha B</a><a href="/novidades/c">Linha C</a></div></li></ul>
  <a href="/ofertas">Ofertas</a>
  <button id="cart" aria-label="Sacola">🛍</button>
  <button id="promo" class="menu-promo">Menu promo</button>
  <form action="/busca"><input name="q"><button>Buscar</button></form>
  <a href="/login">Entrar</a>
</header>
<main><h1>Acme</h1><button class="buy">Adicionar ao carrinho</button></main>
<div id="overlay"></div>
<div id="drawer" role="dialog" aria-hidden="true"></div>
<div id="minicart" role="dialog"><p>Sua sacola está vazia</p><a href="/ofertas">Ver ofertas</a><button id="close-cart">Fechar</button></div>
<script>
  const drawer = document.getElementById("drawer");
  const overlay = document.getElementById("overlay");
  function closeAll() {
    drawer.classList.remove("open"); overlay.classList.remove("open"); drawer.innerHTML = "";
    document.getElementById("minicart").classList.remove("open");
  }
  ${
    v.menuNeverOpens
      ? ""
      : `document.getElementById("hamburger").addEventListener("click", () => {
    // Rendered on open, as a portal: at load the drawer is an empty shell off-screen.
    drawer.innerHTML = '<nav><ul>${menu}<li><button class="sub-toggle" aria-expanded="false">Mais categorias</button><ul class="sub">${sub}</ul></li></ul></nav>';
    drawer.querySelector(".sub-toggle").addEventListener("click", (e) => {
      drawer.querySelector(".sub").classList.add("open"); e.currentTarget.setAttribute("aria-expanded", "true");
    });
    drawer.classList.add("open"); overlay.classList.add("open");
  });`
  }
  document.getElementById("cart").addEventListener("click", () => document.getElementById("minicart").classList.add("open"));
  document.getElementById("close-cart").addEventListener("click", closeAll);
  document.getElementById("promo").addEventListener("click", () => { location.href = "/promo"; });
  overlay.addEventListener("click", closeAll);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAll(); });
</script></body></html>`;
}

/** Serves `storePage(variant)` on every path; returns the origin and a close. */
export async function serveStore(
  variant: StoreVariant = {},
): Promise<{ origin: string; close: () => Promise<void> }> {
  const html = storePage(variant);
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
