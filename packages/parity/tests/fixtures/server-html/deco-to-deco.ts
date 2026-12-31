/**
 * A deco page on two of deco's stacks (one Fresh-like, one TanStack-like): the same sections under the same manifest
 * keys, another framework's attributes and classes, and one shelf the candidate renders later. The check's result on
 * it is pinned in `deco-to-deco.expected.json`, written by the code before the cross-stack comparison existed: a deco
 * to deco page must come out byte for byte as it did.
 */
const CARDS = Array.from(
  { length: 5 },
  (_, i) =>
    `<li class="card"><a href="/p/bag-${"vwxyz"[i]}"><img src="/img/bag-${"vwxyz"[i]}.jpg" alt="Bag model ${"vwxyz"[i]}"></a><span>R$ 8${i},00</span></li>`,
).join("");
const section = (key: string, inner: string, extra = "") =>
  `<section data-manifest-key="site/sections/${key}.tsx"${extra}>${inner}</section>`;
const HEADER = section(
  "Header",
  `<header class="top"><a href="/">Acme</a><nav><a href="/bags">Bags</a><a href="/shoes">Shoes and boots</a></nav></header>`,
);
const SHELF = section("Shelf", `<h2>New arrivals</h2><ul class="grid">${CARDS}</ul>`);
const NEWS = section(
  "Newsletter",
  `<form class="news"><label>Your email address</label><input name="email" type="email"><button>Subscribe</button></form>`,
);
const FOOTER = section(
  "Footer",
  `<footer><a href="/help">Help center</a><a href="/about">About us</a></footer>`,
);
const page = (body: string) =>
  `<!doctype html><html><head><title>Acme</title></head><body>${body}</body></html>`;

export const DECO_PROD = {
  serverHtml: page(`<div data-frsh-island="1">${HEADER}</div>${SHELF}${NEWS}${FOOTER}`),
  html: page(`<div data-frsh-island="1">${HEADER}</div>${SHELF}${NEWS}${FOOTER}`),
};
export const DECO_CAND = {
  serverHtml: page(
    `<div id="root" data-tsr="1">${HEADER.replace('class="top"', 'class="top sticky"')}${section("Shelf", '<div class="skeleton"></div>')}${NEWS}${FOOTER}</div>`,
  ),
  html: page(
    `<div id="root" data-tsr="1">${HEADER.replace('class="top"', 'class="top sticky"')}${SHELF}${NEWS}${FOOTER}</div>`,
  ),
};
