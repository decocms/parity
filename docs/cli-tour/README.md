# parity CLI Tour

Apresentação navegável dos 27 comandos do CLI, das 14 fases da migração e dos
gaps encontrados ao rodar o conjunto inteiro contra um site real.

Par usado: **`www.farmrio.com.br`** (Fresh, produção) × **`farmrio-tanstack.deco.site`**
(TanStack, ainda não no ar). parity v0.33.0, 16/09/2026.

## O que está versionado

| arquivo | o que é |
|---|---|
| `index.html` | O tour. Escrito à mão, PT/EN, 7 seções. É a fonte. |
| `build-single.py` | Empacota o tour + todos os reports num HTML único auto-contido. |

## O que **não** está versionado

`runs/`, `logs/` e `parity-cli-tour.html` são saída gerada — 1,7 GB, com três
arquivos acima do limite de 100 MB por arquivo do GitHub. Estão no `.gitignore`.

Consequência prática: **abrir o `index.html` recém-clonado mostra o documento com
os 25 botões inertes.** O texto, as tabelas e os achados estão todos lá; o que
falta são os reports que eles abrem.

## Ver a versão completa

O HTML único (116 MB, tudo embutido, abre offline com duplo clique) está em:

> **TODO: link da plataforma** — substituir quando publicado.

## Regenerar do zero

```bash
cd packages/parity && bun install && bun run build

PROD=https://www.farmrio.com.br
CAND=https://farmrio-tanstack.deco.site
P="node $PWD/dist/cli.js"
TOUR=../../docs/cli-tour

# Um comando de browser por vez: e2e/run em paralelo estouram a memória (exit 137).
$P run       --prod $PROD --cand $CAND --preset full --visual-pages 5 --output $TOUR/runs/run
$P run       --prod $PROD --cand $CAND --preset full --profile commerce --output $TOUR/runs/run-commerce
$P benchmark --prod $PROD --cand $CAND --output $TOUR/runs/benchmark --lang pt
$P benchmark --prod $PROD --cand $CAND --journey commerce --output $TOUR/runs/benchmark-commerce --lang pt
$P vitals    --prod $PROD --cand $CAND --limit 6 --output $TOUR/runs/vitals
$P cache     --prod $PROD --cand $CAND --pages 15 --output $TOUR/runs/cache
$P cache-gap --url $CAND --pages 20 --output $TOUR/runs/cache-gap
$P journey   --prod $PROD --cand $CAND --viewports mobile --output $TOUR/runs/journey
$P audit     --url $CAND --pages "/,/farm,/farm-etc" --output $TOUR/runs/audit
$P migrate   --url $PROD --out $TOUR/runs/migrate --viewports mobile,desktop
$P section   --prod $PROD --cand $CAND --selector header --output-html --screenshot \
             --computed-styles --heatmap --prompt --out-dir $TOUR/runs/section
```

Depois, para o arquivo único:

```bash
cd docs/cli-tour && python3 build-single.py     # ~3 min, usa `sips` (macOS)
```

O script recomprime cada imagem (JPEG, 720px) e deduplica os blobs — sem isso o
arquivo passa de 1 GB e o browser não abre.

## Nota sobre os reports embutidos

No HTML único, texto, estrutura e números dos reports são exatamente o que o CLI
escreveu. Só as imagens foram recomprimidas para caber num arquivo só; os PNGs
originais ficam em `runs/`.
