#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Empacota o tour inteiro num unico HTML auto-contido.

Cada report vira um <script type="text/plain"> e e injetado no iframe via srcdoc.
Toda imagem e recomprimida (JPEG w<=720 q60) e embutida como data URI — sem isso
o arquivo passaria de 1 GB e o browser nao abre.
"""
import base64, html, os, re, subprocess, sys, tempfile

TOUR = os.path.dirname(os.path.abspath(__file__))
OUT  = os.environ.get("TOUR_OUT") or os.path.join(TOUR, "parity-cli-tour.html")
# Dois perfis: o commitado no repo precisa caber no git (~48 MB); o local pode
# ser mais nitido. TOUR_MAXW=720 TOUR_QUALITY=60 reproduz a versao de alta.
MAXW       = int(os.environ.get("TOUR_MAXW", 480))
QUALITY    = int(os.environ.get("TOUR_QUALITY", 40))
KEEP_UNDER = 80_000

_cache: dict[str, str] = {}

def _sniff(raw: bytes) -> str:
    """Tipo real pelos magic bytes. Chutar jpeg quebra SVG (que e texto)."""
    if raw[:4] == b"\x89PNG":
        return "image/png"
    if raw[:2] == b"\xff\xd8":
        return "image/jpeg"
    if raw[:3] == b"GIF":
        return "image/gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    head = raw[:512].lstrip()[:5].lower()
    if head.startswith(b"<svg") or head.startswith(b"<?xml"):
        return "image/svg+xml"
    return "application/octet-stream"

def _encode(raw: bytes, key: str) -> str:
    if key in _cache:
        return _cache[key]
    mime = _sniff(raw)
    # SVG e vetor: sips nao le, e recomprimir seria perda pura.
    if mime in ("image/svg+xml", "application/octet-stream") or len(raw) < KEEP_UNDER:
        if mime == "application/octet-stream":
            mime = "image/png"
        uri = f"data:{mime};base64," + base64.b64encode(raw).decode()
    else:
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "i.png"); dst = os.path.join(td, "o.jpg")
            open(src, "wb").write(raw)
            r = subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions",
                                str(QUALITY), "--resampleWidth", str(MAXW), src,
                                "--out", dst], capture_output=True)
            if r.returncode == 0 and os.path.exists(dst):
                raw = open(dst, "rb").read()
            uri = "data:image/jpeg;base64," + base64.b64encode(raw).decode()
    _cache[key] = uri
    return uri

def inline_images(doc: str, base: str) -> str:
    """Cada imagem entra UMA vez num registry; as tags hidratam a partir dele.

    Embutir o data URI direto no src duplica o blob toda vez que a mesma
    screenshot aparece em mais de uma aba do report (438 ocorrencias para 118
    imagens reais = 189 MB de duplicata).
    """
    reg: dict[str, str] = {}      # data-uri -> id
    order: list[str] = []

    def ref(uri: str) -> str:
        i = reg.get(uri)
        if i is None:
            i = f"i{len(order)}"
            reg[uri] = i
            order.append(uri)
        return f'data-img="{i}"'

    def ext(m):
        p = m.group(1)
        if p.startswith(("data:", "http", "#")):
            return m.group(0)
        f = os.path.normpath(os.path.join(base, p))
        if not os.path.exists(f):
            return m.group(0)
        return ref(_encode(open(f, "rb").read(), f))
    doc = re.sub(r'src="([^"]+)"', ext, doc)

    def dat(m):
        try:
            raw = base64.b64decode(m.group(2))
        except Exception:
            return m.group(0)
        return ref(_encode(raw, m.group(2)[:64] + str(len(m.group(2)))))
    doc = re.sub(r'src="data:(image/[a-z+]+);base64,([^"]+)"', dat, doc)

    if not order:
        return doc
    payload = "{" + ",".join(f'"{reg[u]}":"{u}"' for u in order) + "}"
    hydrate = ("<script>(function(){var M=" + payload +
               ";var n=document.querySelectorAll('[data-img]');"
               "for(var i=0;i<n.length;i++){var u=M[n[i].getAttribute('data-img')];if(u)n[i].src=u;}})();</script>")
    return doc.replace("</body>", hydrate + "</body>", 1) if "</body>" in doc else doc + hydrate

def script_block(key: str, doc: str) -> str:
    safe = doc.replace("</script", "<\\/script")
    return f'<script type="text/plain" id="doc-{key}">{safe}</script>\n'

def page(title: str, body: str) -> str:
    return (f'<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>{html.escape(title)}</title>'
            '<style>body{margin:0;background:#fdfdfc;color:#282524;'
            'font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;padding:22px 26px}'
            'pre{white-space:pre-wrap;word-break:break-word;margin:0}'
            'h1{font:600 14px/1.4 -apple-system,system-ui,sans-serif;margin:0 0 14px;color:#07401a}'
            'img{max-width:100%;border:1px solid rgba(40,37,36,.12);border-radius:8px;margin:6px 0 18px;display:block}'
            'h2{font:600 12px/1.4 -apple-system,system-ui,sans-serif;margin:18px 0 4px;color:#78726e}'
            f'</style></head><body><h1>{html.escape(title)}</h1>{body}</body></html>')

def main() -> int:
    idx = open(os.path.join(TOUR, "index.html"), encoding="utf-8").read()
    # o rodape do folder diz "sem edicao"; aqui as imagens SAO recomprimidas
    idx = idx.replace('Todo report ligado a partir desta página é o arquivo que o CLI escreveu, sem edição.', 'Todo report ligado a partir desta página é o que o CLI escreveu — texto, estrutura e números intactos. Só as imagens foram recomprimidas (JPEG, 720px de largura) para caber num arquivo único; os PNGs originais estão em <code>docs/cli-tour/runs/</code>.')
    idx = idx.replace('Every report linked from this page is the file the CLI wrote, unedited.', 'Every report linked from this page is what the CLI wrote — text, structure and numbers intact. Only the images were recompressed (JPEG, 720px wide) to fit in a single file; the original PNGs live in <code>docs/cli-tour/runs/</code>.')
    blocks, n = [], 0

    # 1. reports
    reports = sorted(set(re.findall(r'data-report="([^"]+)"', idx)))
    for i, rel in enumerate(reports):
        f = os.path.join(TOUR, rel)
        doc = inline_images(open(f, encoding="utf-8", errors="replace").read(), os.path.dirname(f))
        key = f"r{i}"
        blocks.append(script_block(key, doc))
        idx = idx.replace(f'data-report="{rel}"', f'data-doc="{key}"')
        n += 1
        print(f"  report {rel.split('/')[1]:20} -> {len(doc)/1048576:6.1f} MB", flush=True)

    # 2. logs
    for j, rel in enumerate(sorted(set(re.findall(r'href="(logs/[^"]+)"', idx)))):
        txt = open(os.path.join(TOUR, rel), encoding="utf-8", errors="replace").read()
        key = f"l{j}"
        blocks.append(script_block(key, page(rel, f"<pre>{html.escape(txt)}</pre>")))
        idx = re.sub(r'<a class="btn btn-ghost" href="' + re.escape(rel) + r'" target="_blank">(.*?)</a>',
                     lambda m: f'<button class="btn btn-ghost" data-doc="{key}" data-title="{rel}">{m.group(1)}</button>',
                     idx, flags=re.S)
        n += 1

    # 3. galerias section/ e fix/
    for k, rel in enumerate(["runs/section/", "runs/fix/"]):
        d = os.path.join(TOUR, rel)
        # imagens primeiro: sao o que interessa. O bundle.json cru e o ultimo.
        rank = {".png": 0, ".md": 1, ".json": 2}
        files = sorted(os.listdir(d), key=lambda f: (rank.get(os.path.splitext(f)[1], 3), f))
        body = ""
        for fn in files:
            p = os.path.join(d, fn)
            if fn.endswith(".png"):
                body += f"<h2>{html.escape(fn)}</h2><img src='{_encode(open(p,'rb').read(), p)}'>"
            elif fn.endswith((".md", ".json")):
                t = open(p, encoding="utf-8", errors="replace").read()
                cap = 200000 if fn.endswith(".md") else 4000
                more = "" if len(t) <= cap else f"\n\n… (+{len(t)-cap} caracteres — arquivo completo em runs/)"
                body += f"<h2>{html.escape(fn)}</h2><pre>{html.escape(t[:cap])}{html.escape(more)}</pre>"
        key = f"g{k}"
        blocks.append(script_block(key, page(rel, body)))
        idx = re.sub(r'<a class="btn btn-ghost" href="' + re.escape(rel) + r'" target="_blank">(.*?)</a>',
                     lambda m: f'<button class="btn btn-ghost" data-doc="{key}" data-title="{rel}">{m.group(1)}</button>',
                     idx, flags=re.S)
        n += 1
        print(f"  galeria {rel}", flush=True)

    # 4. JS: srcdoc em vez de src
    idx = idx.replace("var src=b.getAttribute('data-report'), title=b.getAttribute('data-title');",
                      "var key=b.getAttribute('data-doc'), title=b.getAttribute('data-title');")
    idx = idx.replace("var b=ev.target.closest('[data-report]'); if(!b) return;",
                      "var b=ev.target.closest('[data-doc]'); if(!b) return;")
    idx = idx.replace("open(src,title);", "open(key,title);")
    idx = idx.replace("""  function open(src,title){
    fr.src=src; ti.textContent=title; nw.href=src;
    ov.classList.add('on'); document.body.style.overflow='hidden';
  }""",
"""  function open(key,title){
    var el=document.getElementById('doc-'+key);
    if(!el){ return; }
    var doc=el.textContent.split('<\\\\/script').join('</script');
    fr.srcdoc=doc; ti.textContent=title;
    nw.onclick=function(e){ e.preventDefault();
      var w=window.open('','_blank'); w.document.open(); w.document.write(doc); w.document.close(); };
    ov.classList.add('on'); document.body.style.overflow='hidden';
  }""")
    idx = idx.replace("ov.classList.remove('on'); fr.src='about:blank';",
                      "ov.classList.remove('on'); fr.removeAttribute('srcdoc');")
    idx = idx.replace("var b=document.querySelector('[data-title=\"parity '+want+'\"]');\n    if(b) open(b.getAttribute('data-report'), b.getAttribute('data-title'));",
                      "var b=document.querySelector('[data-title=\"parity '+want+'\"]');\n    if(b) open(b.getAttribute('data-doc'), b.getAttribute('data-title'));")
    idx = idx.replace('<a class="backbtn" id="ovnew" href="#" target="_blank">',
                      '<a class="backbtn" id="ovnew" href="#">')

    out = idx.replace("</body>", "".join(blocks) + "</body>")
    open(OUT, "w", encoding="utf-8").write(out)
    print(f"\n{n} documentos embutidos · {os.path.getsize(OUT)/1048576:.0f} MB -> {OUT}")
    return 0

sys.exit(main())
