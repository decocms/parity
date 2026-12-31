## Plataforma detectada: deco

Padrões do markup da loja deco (Deco TanStack), por step:

- **'shipping-calc-cart' / 'shipping-calc-pdp' — Pattern Deco TanStack**: `<input id="postalCodeInput" name="postalCode" inputMode="numeric" maxLength="8" pattern="\\d{8}">`. Selectors válidos: `input[name='postalCode']`, `#postalCodeInput`, `input[inputMode='numeric'][maxLength='8']`.
- **'enter-pdp' / 'navigate-plp' — Pattern Deco TanStack**: `<div data-product-list><div class="card"><a aria-label="view product" href="<product-name>/p">...</a></div></div>`.
  Selectors válidos: `[data-product-list] a[aria-label='view product']`, `a[aria-label='view product']`, `[data-product-list] a[href$='/p']`.
- **'select-variant' — Pattern Deco TanStack**: `<button aria-label="Tamanho P - Disponível">` ou `<button aria-label="Tamanho M - Disponível">`. Sufixo " - Disponível" = em estoque; "Esgotado" / sem sufixo = indisponível.
  Selectors válidos: `[aria-label*='Tamanho '][aria-label*='Disponível']`, `button[aria-label*='Tamanho ']:not([disabled])`. Para cor: `[aria-label*='Cor '][aria-label*='Disponível']`.
- **'add-to-cart' / 'comprar' — Pattern Deco TanStack**: o markup é `<button type="button">comprar</button>` em lowercase (CSS faz uppercase via `text-transform`). Use `button:has-text('comprar')` ou `button[type='button']:has-text('comprar')`.
- data-attribute: `[data-product-list]`. ARIA: `[aria-label='Sacola']` (Deco TanStack minicart).
