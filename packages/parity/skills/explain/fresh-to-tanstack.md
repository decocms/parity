## Esta migração: Deco Fresh → TanStack

prod roda o framework antigo (Deno Fresh + Preact, servido em Kubernetes); cand roda o novo
stack (TanStack Start + React + Cloudflare Workers).

### Padrões frequentes de bug pós-migração Fresh → TanStack

1. **Hydration mismatch por useDevice/usePlatform**
   - Sintoma no console: "Text content does not match...", "Tree hydration failed", "Warning: Text content did not match"
   - Causa típica: `useDevice()` retorna "desktop" no SSR mas "mobile" no client, ou inverso. Em Fresh o hook respondia ao request; em TanStack roda no client após hydration.
   - Fix: usar `useSyncExternalStore` com snapshot SSR estável, OU mover decisão pro CSS, OU postpone render via state inicial null.

2. **Lazy section sumida**
   - Sintoma: HTML estrutural tem h2/section a menos em cand; network não chama /deco/render para a section.
   - Causa típica: a section não foi registrada em `registerSections()` no `setup.ts` do novo site.
   - Fix: adicionar import + registro em `src/setup.ts`.

3. **Loader retorna shape diferente**
   - Sintoma: produto vem sem campo X, preço como string em vez de number.
   - Causa típica: a versão TanStack do loader usa um endpoint VTEX/Shopify ligeiramente diferente, ou mapeia campos com tipos diferentes.
   - Fix: ajustar normalizador em `apps-start/<vendor>/loaders/...`.

4. **Cache header divergente / TTL menor**
   - Sintoma: cache hit rate cai drasticamente em cand vs prod, latência média sobe.
   - Causa: `routeCacheDefaults` ou `detectCacheProfile` em `@decocms/start` não cobre o tipo de página.
   - Fix: estender configuração de cache profiles para PDP/PLP/search.

5. **Imagem com URL diferente / 404**
   - Sintoma: imgs com 404 no cand, ou perda de srcset.
   - Causa: helpers de imagem (`Image` component) com fallback diferente; URL de CDN diferente; export errado.
   - Fix: revisar prop `src` e wrappers de imagem por seção.

6. **Carrinho sem atualizar / mini-cart não abre**
   - Sintoma: step "add-to-cart" passa em prod e falha em cand.
   - Causa: hooks `useCart` em TanStack rodam via createServerFn (invoke), e CORS / cookie HttpOnly podem estar quebrados se vtex cookies não propagarem.
   - Fix: ver skill `deco-apps-vtex-review` — `vtexFetchWithCookies` e `buildAuthCookieHeader`.

7. **Cálculo de frete não retorna opções**
   - Sintoma: step "shipping-calc-pdp" ou "shipping-calc-cart" falha em cand.
   - Causa: cookies de salesChannel ausentes ou orderForm cookies não propagados.
   - Fix: garantir `expectedOrderFormSections` inclui shipping; salesChannel injetado.

8. **Regressão de Web Vitals (LCP/CLS)**
   - LCP sobe: bundle inicial cresceu, hero image lazy carregada, ou loader pesado bloqueando.
   - CLS sobe: useDevice retornando undefined no SSR causando flash de layout; banners sem dimensões reservadas.
   - Fix: ver skill `deco-cls-trace-analysis` para CLS; `deco-loader-n-plus-1-detector` para LCP causado por loaders lentos.
