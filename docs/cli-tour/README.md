# parity CLI Tour

Apresentação navegável dos 27 comandos do CLI, das 14 fases da migração e dos
gaps encontrados ao rodar o conjunto inteiro contra um site real.

Par usado: **`www.farmrio.com.br`** (Fresh, produção) × **`farmrio-tanstack.deco.site`**
(TanStack, ainda não no ar). parity v0.33.0, 16/09/2026.

> **Fotografia de 16/09/2026, não a referência do CLI.** O que este tour
> encontrou virou as issues **#408–#417**, todas fechadas — os bugs da seção
> Gaps não existem mais, e os renomes que a seção Nomes propõe já aconteceram
> (#415). Para o estado atual do CLI: `packages/parity/docs/cli.md`.

## O que está versionado

| arquivo | o que é |
|---|---|
| `index.html` | O documento. PT/EN, 7 seções, escrito à mão. Sozinho os 25 botões ficam inertes — eles abrem os reports, que moram em `runs/`. |
| `build-single.py` | Empacota `index.html` + todos os artefatos num HTML único auto-contido. |

## O que **não** está versionado, e por quê

`runs/` e `logs/` são os artefatos brutos das execuções: **1,7 GB**, com dois
traces do Playwright acima do limite de 100 MB por arquivo do GitHub.

O HTML único que o `build-single.py` gera tem **~48 MB**. Ele chegou a ser
versionado e foi removido: é um arquivo binário grande que ficaria **permanente
no histórico de todo clone** de um repositório pequeno — caro demais para um
documento datado. Gere sob demanda e hospede fora do git.

## Gerar o HTML único

Precisa do `runs/` em disco (veja "Regenerar do zero" abaixo).

```bash
cd docs/cli-tour
python3 build-single.py                              # ~48 MB, imagens a 480px
TOUR_MAXW=720 TOUR_QUALITY=60 \
TOUR_OUT=/tmp/tour-hq.html python3 build-single.py   # ~116 MB, mais nítido
```

## Por que o empacotador recomprime

Ele reduz cada screenshot e **deduplica os blobs** — a mesma imagem aparece em
várias abas do mesmo report: 438 ocorrências para 118 imagens reais. Sem as duas
coisas o arquivo passa de 1 GB e o browser não abre.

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
