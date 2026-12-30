/** One small store in two shapes: what production serves, and an honest port of it. */
export const PROD = "https://www.acme.example.com";

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const LEGAL =
  "<h2>Terms</h2><p>All rights reserved. <strong>Prices</strong> may change.</p><ul><li>One order per person.</li><li>Delivery in 5 days.</li></ul>";

/** 48 tags with a class, so there is enough markup to recognize a paste. */
const shelf = range(12)
  .map(
    (i) =>
      `<li class="card c${i}"><img class="pic p${i}" src="${PROD}/img/${i}.png"><h3 class="name n${i}">Linen shirt ${i}</h3><span class="price v${i}">$ ${i}9.90</span></li>`,
  )
  .join("");

export const pageHtml = (body: string) =>
  `<!doctype html><html><head><title>Acme</title><link rel="canonical" href="${PROD}/"></head><body>${body}</body></html>`;

export const PROD_BODY = `<header class="top"><a class="logo" href="/">Acme</a></header><ul class="grid">${shelf}</ul><footer class="legal">${LEGAL}</footer>`;
export const PROD_HTML = pageHtml(`${PROD_BODY}<script>window.__FRSH_STATE={}</script>`);

/**
 * What an honest port commits: components that spell the source's class names, plus the product
 * text, the image URLs on production's own host and the legal copy as an HTML string.
 */
export const HONEST_SOURCE = `
export const SITE = "${PROD}";
export const products = ${JSON.stringify(range(12).map((i) => ({ name: `Linen shirt ${i}`, image: `${PROD}/img/${i}.png` })))};
export const legal = ${JSON.stringify(LEGAL)};
export const Card = ({ p, i }) => (
  <li className={"card c" + i}>
    <img className={"pic p" + i} src={p.image} />
    <h3 className={"name n" + i}>{p.name}</h3>
  </li>
);
export const Page = () => (
  <><header className="top"><a className="logo" href="/">Acme</a></header>
  <footer className="legal" dangerouslySetInnerHTML={{ __html: legal }} /></>
);`;
