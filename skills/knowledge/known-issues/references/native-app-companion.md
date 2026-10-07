# Native app (companion) — only relevant if the store has a React Native app


No row in this category can have a fix in the framework — the native app lives in a separate
private repo (`deco-sites/storefront-app-poc`), not in `decocms/blocks`.

| Symptom | Root cause | Fix in the framework | How to validate |
|---|---|---|---|
| Metro breaks with `"failed to deserialize; expected an object-like struct named Specifier, found ()"` | `nativewind@5.0.0-preview.4`/`react-native-css@3.0.7` only bundle with `lightningcss@1.30.1`; 1.31+/1.33 changed the napi ABI | ➖ Wrong repo — version pinning in `deco-sites/storefront-app-poc` (memory `nativewind-lightningcss-pin`), not code in this repo (`decocms/blocks`) | Pin `"overrides": { "lightningcss": "1.30.1" }`; the error points at the wrong `.css` — it is not a CSS bug |
| `bg-primary` compiles but does not paint anything in the app | DaisyUI v5 emits theme variables with a `:has()` selector, which NativeWind silently discards | ➖ Wrong repo — NativeWind/DaisyUI behaviour in the companion app (memory `nativewind-daisyui-theme-vars`) | Check the `"vr":` table in Metro's dev bundle — the values show up lowercase, a case-sensitive grep gives a false negative |
| Product image weighs MBs in the app (measured: 1.3-1.6MB per photo) | `?width=` on the `decoims.com` domain does nothing — it needs the `?fit=&width=&height=&src=` syntax | ➖ Wrong repo — `decoims.com` CDN + URL-building code in the companion app (memory `imagem-cms-crua-no-app`) | Use `DecoImage`/`getOptimizedMediaUrl`; measure real bytes with `curl -o /dev/null -w '%{size_download}'`, do not trust the URL "looking" right |
