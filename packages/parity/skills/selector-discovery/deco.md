## Plataforma detectada: deco

- Se tem `data-deco`, `data-section`, `data-product-card` → Deco storefront classic (Fresh/Preact).
- Se tem `data-product-list`, `<a aria-label="view product">`, e Tailwind utility classes
  (`card w-full card-compact ...`) → **Deco TanStack** (React port). Patterns conhecidos:
    * product card: `[data-product-list] a[aria-label='view product']` ou `a[href$='/p']`
    * minicart trigger: `[aria-label='Sacola']` (note: nome em português)
    * post-add-to-cart drawer/toast: `[aria-label='Fechar carrinho']` ou `[aria-label='Fechar notificação']`
    * CTAs ficam lowercase no markup (`comprar`, não `Comprar`) com text-transform via CSS
    * variante na PDP (`variant_row`/`size_swatch`/`color_swatch`): em Deco TanStack costumam ser `[aria-label*='Tamanho '][aria-label*='Disponível']`
