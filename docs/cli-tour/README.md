# parity CLI Tour

Apresentação navegável dos 27 comandos do CLI, das 14 fases da migração e dos
gaps encontrados ao rodar o conjunto inteiro contra um site real.

Par usado: **`www.farmrio.com.br`** (Fresh, produção) × **`farmrio-tanstack.deco.site`**
(TanStack, ainda não no ar). parity v0.33.0, 16/09/2026.

## Comece por aqui

```bash
open docs/cli-tour/parity-cli-tour.html
```

**Um arquivo, ~48 MB, sem dependência nenhuma.** Abre offline com duplo clique e
já traz tudo embutido: o tour, os 11 reports que o CLI gerou, as 12 saídas de
terminal e as 2 galerias de `section`/`fix`. 25 documentos, 584 imagens.

## O que está versionado

| arquivo | o que é |
|---|---|
| `parity-cli-tour.html` | O entregável. Auto-contido, é o que você abre. |
| `index.html` | A fonte do tour (PT/EN, 7 seções). Sozinho tem os botões inertes — precisa do `runs/`. |
| `build-single.py` | Empacota `index.html` + os artefatos no HTML único. |

## O que **não** está versionado

`runs/` e `logs/` são os artefatos brutos das execuções — 1,7 GB, com dois
traces do Playwright acima do limite de 100 MB por arquivo do GitHub. Ficam no
`.gitignore`; o que importa deles já está dentro do HTML único.

## Dois perfis de imagem

O `build-single.py` recomprime cada screenshot e deduplica os blobs (a mesma
imagem aparece em várias abas do report: 438 ocorrências para 118 imagens reais).
Sem isso o arquivo passa de 1 GB e o browser não abre.

```bash
python3 build-single.py                              # ~48 MB, o que vai no repo
TOUR_MAXW=720 TOUR_QUALITY=60 \
TOUR_OUT=/tmp/tour-hq.html python3 build-single.py   # ~116 MB, mais nítido
```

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
