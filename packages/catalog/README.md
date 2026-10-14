# @decocms/catalog

Import a product catalog from one commerce platform into another. VTEX → Nuvemshop is the one
pair implemented. Standalone bin `catalog`; also mounted in parity as `parity catalog`.

```
catalog extract   --run <id> --scope <category path | all | collections>
catalog transform --run <id>
```

Every phase reads the previous phase's files under `.parity/catalog/<run>/` and writes its own, so
each step can be inspected (and re-run) on its own.

| Phase | Reads | Writes |
| --- | --- | --- |
| `extract` | source API (public VTEX search, no auth) | `source/categories.json`, `source/products.jsonl` |
| `transform` | `source/` | `model/categories.json`, `model/products.jsonl`, `model/divergences.jsonl`, `model/per-category.json` |

## Extract

- `--scope <path>`: one category chain by URL path (`men/tees`), first `--limit` products.
- `--scope all`: stratified sample — up to `--per-category` products per leaf category (available
  first), round-robin across leaves up to `--max-products`.
- `--scope collections`: every collection linked from `source.collections.discoveryPath` (plus
  `extraPaths`) becomes a root category with up to `--per-collection` products, available first.

Every picked model is completed with all its colour products (`alternateIds_RefId:<style>*`),
sold-out colours included. All searches page past VTEX's 50-per-call limit. Responses are cached
in `.parity/catalog/cache/vtex/` for `source.cacheTtlHours`; `--refresh` ignores the cache.

## Transform rules

- **Grouping.** VTEX models each colour as its own product. Products sharing
  `source.groupSpec` (else the first `source.styleRefLength` chars of `productReference`) become
  one target product — only when brand, name and root categories also agree (`group-split`
  otherwise). The handle drops the colour suffix (`source.colourSuffix`); a taken handle falls back
  to the colour product's own, then `-2`, `-3`… (`handle-collision`).
- **Main sibling** = the first available one; its description and SEO win.
- **Categories by majority**: a category held by every sibling or by more than half is kept; the
  rest are dropped and logged as `category-partial`.
- **Variants** = `source.variantAttributes` (default colour from `DESC_COR_ORIGINAL` then `COR`,
  size from `Tamanho`; missing → `copy.singleValue`), deduped by their values.
- **Price**: `Price < ListPrice` → `price = ListPrice`, `promotional_price = Price`. A 0/0 SKU
  (common for sold-out SKUs) borrows a priced sibling SKU's price (`price-from-sibling`).
- **Stock**: available → unlimited (`stock: null`); otherwise `0`. Published only if a variant is
  available.
- **SKU** = `referenceId[0].Value`, else `itemId`.
- **Images** deduped by file name, capped at `--max-images` (the target downloads each one
  synchronously on create).
- **Description**: specs listed in `source.specsField` as headings, the product code, then the
  source description — unless it only repeats the name or is a short ALL-CAPS internal label.
  HTML is sanitised (script/style/iframe, `on*` handlers, `javascript:` URLs).
- **Hash**: sha1 of the payload without the run tag, so an identical re-run is a no-op.

## `catalog.config.json`

Optional; every key has a default except `source.host`. Unknown keys are rejected.

```json
{
  "source": {
    "host": "https://www.example.com",
    "treeDepth": 4,
    "salesChannel": "1",
    "cacheTtlHours": 24,
    "groupSpec": "Grupo de Produtos Similares",
    "styleRefLength": 7,
    "specsField": "Especificações_",
    "variantAttributes": [
      { "name": "Cor", "fields": ["DESC_COR_ORIGINAL", "COR"] },
      { "name": "Tamanho", "fields": ["Tamanho"] }
    ],
    "colourSuffix": "-\\d{3}$",
    "internalLabelMaxLength": 90,
    "collections": {
      "discoveryPath": "/",
      "linkPattern": "\"/(colecao-[a-z0-9-]+)",
      "extraPaths": [],
      "sort": "OrderByTopSaleDESC"
    }
  },
  "target": {
    "locale": "pt",
    "tagPrefix": "import:vtex:"
  },
  "copy": { "singleValue": "Única", "productCode": "Código de Produto", "description": "Descrição" }
}
```
