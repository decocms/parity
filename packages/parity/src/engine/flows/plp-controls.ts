import type { Page } from "playwright";
import {
  FILTER_NAME_PATTERN,
  FILTER_STEP,
  SORT_CONTROL_PATTERN,
  SORT_OPTION_PATTERN,
  SORT_STEP,
  type SortOption,
  pickSortOption,
} from "../../checks/lib/plp-controls.ts";
import { PRODUCT_PATH } from "../../checks/lib/product-evidence.ts";
import { TOLERANCES } from "../../checks/tolerances.ts";
import type { StepCapture } from "../../types/schema.ts";
import { acceptCookieBanner } from "../cookie-banner.ts";
import { readClick, readElement } from "../probe-read.ts";
import { type FlowContext, selFor, withCap } from "./shared.ts";

/**
 * `open-filters` and `apply-sort`: the two listing controls a shopper uses before anything else,
 * which no flow or check ever exercised. A filter trigger that does nothing and a sort that
 * changes the URL and the label but not the products leave every static check green (the markup is
 * there, the request is 200); only pressing them tells.
 *
 * BUDGETS (the steps are appended after the pagination ones; each has its own hard net so a wedged
 * page cannot eat the flow's deadline):
 *  - restoring the listing before a step: goto + <= 3 s idle + 0.8 s hydration grace;
 *  - open-filters: typically 3 s after the restore, 5 s when the trigger is dead (it is pressed a second time
 *    after a 1.5 s grace); net 20 s;
 *  - apply-sort: <= 6 s of settling (see SETTLE_*); net 25 s.
 * Both run per viewport and per side, on a page this flow already holds.
 *
 * Every in-page read ships as SOURCE TEXT, like probe-read.ts: a serialised TS function can be
 * rewritten with a `__name(...)` shim that does not exist in the page.
 */

const T = TOLERANCES.plpControls;
const FIRST_N = T.firstN.value;
const FILTER_NET_MS = 20_000;
const SORT_NET_MS = 25_000;
// Two reads of the first-N list are the signal. A client-side sort lands in tens of ms, a server
// round trip in a second or two: wait for the list to CHANGE (then 0.5 s for the render to
// settle), and when it has not changed after MIN_WAIT_MS give the network one bounded idle window
// before reading again. Nothing is waited on forever and "nothing happened" is a read, not a timeout.
const SETTLE_MAX_MS = 6_000;
const SETTLE_MIN_WAIT_MS = 1_500;
const SETTLE_IDLE_MS = 1_500;

const SHOWN = "function shown(el){var r=el.getBoundingClientRect();if(!(r.width>0&&r.height>0))return false;if(r.right<=0||r.left>=innerWidth)return false;try{return el.checkVisibility?el.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}):true}catch(e){return true}}";

// Visible facet inputs. Horizontal on-screen test only: a sidebar below the fold is "visible", an
// off-canvas drawer parked at translateX(-100%) is not.
const FACETS = `function facets(){var n=0;var l=document.querySelectorAll("input[type=checkbox],input[type=radio],[role=checkbox],[role=radio]");for(var i=0;i<l.length;i++){var e=l[i];if(e.closest("header,footer,select"))continue;var host=e.tagName==="INPUT"&&!(e.getBoundingClientRect().width>0)?(e.closest("label")||e.parentElement||e):e;if(host&&shown(host))n++}return n}`;

export const FIND_FILTER_SOURCE = `(function(arg){${SHOWN}${FACETS}
  var re=new RegExp(arg.re,"i");
  var old=document.querySelectorAll("[data-parity-plp-trigger]");
  for(var o=0;o<old.length;o++)old[o].removeAttribute("data-parity-plp-trigger");
  function nameOf(el){return (el.getAttribute("aria-label")||el.innerText||el.textContent||el.getAttribute("title")||"").replace(/\\s+/g," ").trim()}
  var pick=null,via=null;
  for(var s=0;s<arg.selectors.length&&!pick;s++){
    var list=[];try{list=[].slice.call(document.querySelectorAll(arg.selectors[s]))}catch(e){}
    for(var i=0;i<list.length;i++){if(shown(list[i])){pick=list[i];via="selector";break}}
  }
  if(!pick){
    var c=document.querySelectorAll("button,a,[role=button],summary,[aria-haspopup],[aria-controls]");
    for(var j=0;j<c.length;j++){
      var el=c[j];
      if(el.closest("footer"))continue;
      var n=nameOf(el);
      if(!n||n.length>40||!re.test(n))continue;
      // A link that leaves the page is a category or a product ("Filtro de agua"), not a trigger.
      if(el.tagName==="A"&&el.getAttribute("href")){
        var h=el.getAttribute("href");
        if(!/^(#|\\?|javascript:)/i.test(h)){try{var u=new URL(h,location.href);if(u.pathname!==location.pathname)continue}catch(e){continue}}
      }
      if(!shown(el))continue;
      pick=el;via="name";break;
    }
  }
  var f=facets();
  if(!pick)return{found:false,facets:f};
  pick.setAttribute("data-parity-plp-trigger","1");
  return{found:true,via:via,label:nameOf(pick).slice(0,60),expanded:pick.getAttribute("aria-expanded"),facets:f};
})`;

// A fixed box (or an absolute one that holds facet inputs) that covers a meaningful share of the
// viewport and has content. Absolute boxes without facets are NOT panels: a product card's image
// wrapper is `absolute inset-0`, covers a third of a phone screen and mounts late, which read as
// "the drawer opened" on a candidate whose trigger did nothing. Tagging the
// ones present BEFORE the click is what makes "newly" mean newly: a full-height app wrapper is
// there on both reads and never counts.
const PANELS = `function panels(minShare){var out=[];var all=document.body.querySelectorAll("*");if(all.length>30000)return out;var vw=innerWidth,vh=innerHeight;for(var i=0;i<all.length;i++){var e=all[i];var cs=getComputedStyle(e);if(cs.position!=="fixed"&&cs.position!=="absolute")continue;var r=e.getBoundingClientRect();var w=Math.min(r.right,vw)-Math.max(r.left,0);var h=Math.min(r.bottom,vh)-Math.max(r.top,0);if(w<=0||h<=0)continue;var share=(w*h)/(vw*vh);if(share<minShare)continue;if(!shown(e))continue;if(!((e.innerText||"").trim().length>0||e.querySelector("input,button,a")))continue;if(cs.position==="absolute"&&!e.querySelector("input[type=checkbox],input[type=radio],[role=checkbox],[role=radio]"))continue;out.push({el:e,share:share})}return out}`;

const PRE_SOURCE = `(function(minShare){${SHOWN}${PANELS}
  var old=document.querySelectorAll("[data-parity-pre]");for(var o=0;o<old.length;o++)old[o].removeAttribute("data-parity-pre");
  var p=panels(minShare);for(var i=0;i<p.length;i++)p[i].el.setAttribute("data-parity-pre","1");
  return p.length;
})`;

const POST_SOURCE = `(function(minShare){${SHOWN}${PANELS}${FACETS}
  var p=panels(minShare).filter(function(x){return !x.el.hasAttribute("data-parity-pre")});
  var t=document.querySelector("[data-parity-plp-trigger]");
  var best=p.sort(function(a,b){return b.share-a.share})[0];
  function d(e){var s=e.tagName.toLowerCase();if(e.id)s+="#"+e.id;var c=typeof e.className==="string"?e.className.split(/\\s+/).filter(Boolean).slice(0,2):[];return c.length?s+"."+c.join("."):s}
  return{newPanels:p.length,share:best?Math.round(best.share*100)/100:0,panel:best?d(best.el):null,expanded:t?t.getAttribute("aria-expanded"):null,facets:facets(),
    dialogs:[].slice.call(document.querySelectorAll("[role=dialog],[aria-modal=true],dialog[open]")).filter(shown).length};
})`;

// Closes a drawer that Escape did not: the close button of the newly opened panel. Cleanup after
// the measurement, so a plain `.click()` is enough (it is not the signal).
const CLOSE_SOURCE = `(function(minShare){${SHOWN}${PANELS}
  var p=panels(minShare).filter(function(x){return !x.el.hasAttribute("data-parity-pre")});
  for(var i=0;i<p.length;i++){
    var b=p[i].el.querySelectorAll("button,[role=button],a");
    for(var j=0;j<b.length;j++){
      var t=((b[j].getAttribute("aria-label")||"")+" "+(b[j].innerText||"")).replace(/\\s+/g," ").trim();
      if(/^(x|×|✕|✖)$/i.test(t)||/fechar|close|voltar|back|cancelar/i.test(t)){b[j].click();return true}
    }
  }
  // No close button: the scrim behind a drawer is the usual way out (a box with nothing to press in it).
  var scrim=p.filter(function(x){return !x.el.querySelector("button,a,input")}).sort(function(a,b){return b.share-a.share})[0];
  if(scrim){scrim.el.click();return true}
  return false;
})`;

const CLEANUP_SOURCE = `(function(){["data-parity-pre","data-parity-plp-trigger","data-parity-probe"].forEach(function(a){var l=document.querySelectorAll("["+a+"]");for(var i=0;i<l.length;i++)l[i].removeAttribute(a)})})()`;

interface PostRead {
  newPanels: number;
  share: number;
  panel: string | null;
  expanded: string | null;
  facets: number;
  dialogs: number;
}

async function readPost(page: Page): Promise<PostRead | null> {
  return (await page
    .evaluate(`${POST_SOURCE}(${T.panelMinShare.value})`)
    .catch(() => null)) as PostRead | null;
}

/** Back on the listing, hydrated, consent out of the way. False when it could not be reached. */
async function restoreListing(page: Page, url: string): Promise<boolean> {
  const ok = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  if (!ok) return false;
  // A control pressed before hydration looks dead on any client-rendered site; idle + a short
  // grace is what keeps "not hydrated yet" from being filed as "does nothing".
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
  await page.waitForTimeout(800).catch(() => undefined);
  await acceptCookieBanner(page).catch(() => false);
  return true;
}

function skippedStep(
  ctx: FlowContext,
  step: number,
  name: string,
  t0: number,
  note: string,
  detail: Record<string, unknown>,
): StepCapture {
  return {
    step,
    name,
    side: ctx.side,
    viewport: ctx.viewport,
    status: "skipped",
    durationMs: Date.now() - t0,
    screenshotPath: "",
    note,
    detail,
    actionDescription: note,
  };
}

// ---- open-filters --------------------------------------------------------------------------

export interface FiltersOutcome {
  step: StepCapture;
  /** The page must be re-loaded before another step (the panel stayed open, or the URL moved). */
  dirty: boolean;
}

export async function openFiltersStep(
  page: Page,
  ctx: FlowContext,
  stepNum: number,
  listingUrl: string,
): Promise<FiltersOutcome> {
  const t0 = Date.now();
  const net = {
    // t0 shifted so the fallback reports the budget it burned, not the instant it was built.
    step: skippedStep(
      ctx,
      stepNum,
      FILTER_STEP,
      t0 - FILTER_NET_MS,
      `no result inside the ${FILTER_NET_MS} ms budget`,
      {
        reason: "budget",
        budgetMs: FILTER_NET_MS,
      },
    ),
    dirty: true,
  };
  return withCap(openFilters(page, ctx, stepNum, listingUrl, t0), FILTER_NET_MS, net);
}

async function openFilters(
  page: Page,
  ctx: FlowContext,
  stepNum: number,
  listingUrl: string,
  t0: number,
): Promise<FiltersOutcome> {
  const skip = (note: string, detail: Record<string, unknown>, dirty = false): FiltersOutcome => ({
    step: skippedStep(ctx, stepNum, FILTER_STEP, t0, note, detail),
    dirty,
  });
  try {
    if (!(await restoreListing(page, listingUrl)))
      return skip("could not reach the listing page again", { reason: "listing-not-reached" });
    const selectors = selFor(ctx, "plpFilterTrigger");
    const found = (await page
      .evaluate(`${FIND_FILTER_SOURCE}(${JSON.stringify({ re: FILTER_NAME_PATTERN, selectors })})`)
      .catch(() => null)) as null | {
      found: boolean;
      via?: string;
      label?: string;
      expanded?: string | null;
      facets: number;
    };
    if (!found) return skip("the page could not be read", { reason: "page-error" });
    const facetsBefore = found.facets;
    const alreadyVisible = facetsBefore >= T.facetsVisibleMin.value;
    if (alreadyVisible) {
      // A sidebar: nothing to open, and pressing a "collapse" toggle would only destroy the state.
      await page.evaluate(CLEANUP_SOURCE).catch(() => undefined);
      return {
        step: {
          step: stepNum,
          name: FILTER_STEP,
          side: ctx.side,
          viewport: ctx.viewport,
          status: "ok",
          durationMs: Date.now() - t0,
          screenshotPath: "",
          detail: {
            triggerFound: found.found,
            alreadyVisible: true,
            facetsBefore,
            budgetMs: FILTER_NET_MS,
          },
          actionDescription: `Filtros já visíveis na página (${facetsBefore} controles de faceta) — nada a abrir`,
        },
        dirty: false,
      };
    }
    if (!found.found) {
      return skip("no filter trigger found and no facets visible", {
        reason: "no-trigger",
        triggerFound: false,
        alreadyVisible: false,
        facetsBefore,
      });
    }

    await page.evaluate(`${PRE_SOURCE}(${T.panelMinShare.value})`).catch(() => undefined);
    const tagged = await readElement(page, { sel: "[data-parity-plp-trigger]" }, 0);
    let click = tagged?.first ? await readClick(page) : undefined;
    if (!click)
      return skip(
        "the trigger could not be aimed at",
        { reason: "page-error", triggerFound: true },
        true,
      );
    let post = await readPost(page);
    const isOpen = (p: PostRead | null, dialogsBefore: number) =>
      !!p && (p.dialogs > dialogsBefore || p.newPanels > 0 || p.facets - facetsBefore >= 2);
    let opened = isOpen(post, click.dialogsBefore);
    let retried = false;
    if (!opened && !click.obscured && !click.navigated) {
      // Slow hydration or a slow drawer: look again after a grace, and only then press once more.
      // A second press on a toggle that opened late would close it, hence the look first.
      retried = true;
      await page.waitForTimeout(1_500).catch(() => undefined);
      post = await readPost(page);
      opened = isOpen(post, click.dialogsBefore);
      if (!opened) {
        const again = await readClick(page);
        if (again) {
          click = {
            ...click,
            newErrors: [...click.newErrors, ...again.newErrors].slice(0, 5),
            navigated: click.navigated || again.navigated,
            urlAfter: again.urlAfter,
          };
          post = await readPost(page);
          opened = isOpen(post, click.dialogsBefore);
        }
      }
    }
    const openedKind = !opened
      ? null
      : post && post.dialogs > click.dialogsBefore
        ? "dialog"
        : post && post.newPanels > 0
          ? "panel"
          : post?.expanded === "true"
            ? "expanded"
            : "facets";

    // Close it again so the next step starts from the listing, not from a drawer. Escape, then the panel's own close button or its scrim; a panel that stays open marks the page dirty and the next step reloads the listing instead of pressing the trigger again (a second press on a covered trigger only burns the budget).
    let closed: boolean | null = null;
    if (opened && !click.navigated) {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(350).catch(() => undefined);
      let now = await readPost(page);
      let still = isOpen(now, click.dialogsBefore);
      if (still) {
        await page.evaluate(`${CLOSE_SOURCE}(${T.panelMinShare.value})`).catch(() => false);
        await page.waitForTimeout(400).catch(() => undefined);
        now = await readPost(page);
        still = isOpen(now, click.dialogsBefore);
      }
      closed = !still;
    }
    const url = page.url();
    await page.evaluate(CLEANUP_SOURCE).catch(() => undefined);
    const detail = {
      triggerFound: true,
      triggerLabel: found.label,
      via: found.via,
      alreadyVisible: false,
      facetsBefore,
      facetsAfter: post?.facets ?? null,
      obscured: click.obscured,
      hit: click.hit,
      overlayShare: click.overlayShare,
      opened,
      openedKind,
      panel: post?.panel ?? null,
      panelShare: post?.share ?? 0,
      urlBefore: click.urlBefore,
      urlAfter: url,
      navigated: click.navigated,
      newErrors: click.newErrors,
      retried,
      closed,
      budgetMs: FILTER_NET_MS,
    };
    return {
      step: {
        step: stepNum,
        name: FILTER_STEP,
        side: ctx.side,
        viewport: ctx.viewport,
        status: "ok",
        durationMs: Date.now() - t0,
        screenshotPath: "",
        url,
        beforeUrl: click.urlBefore,
        detail,
        actionDescription: opened
          ? `Gatilho de filtros "${found.label}" abriu ${openedKind}`
          : click.obscured
            ? `Clique em "${found.label}" interceptado por ${click.hit}`
            : `Gatilho de filtros "${found.label}" não abriu nada`,
      },
      dirty: click.navigated || closed === false,
    };
  } catch (err) {
    return skip(
      `unexpected error: ${(err as Error).message.slice(0, 120)}`,
      { reason: "page-error" },
      true,
    );
  }
}

// ---- apply-sort ----------------------------------------------------------------------------

// Option lists of a custom sort control. A listbox that only exists as styled buttons has no
// "ordenar" word anywhere (the trigger is labelled with the CURRENT value), so it is found by
// vocabulary: the largest list (nearest ul/ol/listbox/menu, else the parent) holding at least two
// labels that read like sort options. Header, footer and nav are skipped (a "Lancamentos" menu
// link is a category, not a sort option) and so are links that leave the page.
const GROUPS = `function groups(optRe,exclude){
  var c=document.querySelectorAll("[role=option],[role=menuitem],[role=menuitemradio],[role=radio],li,button,a,label");
  var boxes=[],lists=[];
  for(var i=0;i<c.length;i++){
    var el=c[i];
    if(exclude&&(el===exclude||exclude.contains(el)))continue;
    if(el.closest("header,footer,nav"))continue;
    var t=(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim();
    if(!t||t.length>40||!optRe.test(t)||!shown(el))continue;
    if(el.tagName==="A"){var h=el.getAttribute("href")||"";if(h&&!/^(#|\\?|javascript:)/i.test(h))continue;if(el.querySelector("img"))continue}
    var box=el.closest("ul,ol,[role=listbox],[role=menu],[role=radiogroup]")||el.parentElement;
    var k=boxes.indexOf(box);
    if(k<0){boxes.push(box);lists.push([]);k=boxes.length-1}
    if(!lists[k].some(function(x){return x.t===t}))lists[k].push({el:el,t:t});
  }
  var best=null;
  for(var j=0;j<lists.length;j++){if(lists[j].length>=2&&(!best||lists[j].length>best.items.length))best={box:boxes[j],items:lists[j]}}
  return best;
}`;

export const FIND_SORT_SOURCE = `(function(arg){${SHOWN}${GROUPS}
  var optRe=new RegExp(arg.optRe,"i"),ctlRe=new RegExp(arg.ctlRe,"i");
  var old=document.querySelectorAll("[data-parity-plp-sort]");
  for(var o=0;o<old.length;o++)old[o].removeAttribute("data-parity-plp-sort");
  function nameOf(el){return (el.getAttribute("aria-label")||el.innerText||el.textContent||el.getAttribute("title")||"").replace(/\\s+/g," ").trim()}
  var sels=document.querySelectorAll("select");
  for(var i=0;i<sels.length;i++){
    var s=sels[i];
    if(!shown(s)&&!(s.parentElement&&shown(s.parentElement)))continue;
    var opts=[].slice.call(s.options).map(function(op){return{label:(op.textContent||"").replace(/\\s+/g," ").trim(),value:op.value,selected:op.selected,disabled:op.disabled}});
    var hits=opts.filter(function(x){return optRe.test(x.label)}).length;
    var named=ctlRe.test((s.getAttribute("aria-label")||"")+" "+(s.name||"")+" "+(s.id||""));
    if(opts.length<2||(hits<2&&!(named&&hits>=1)))continue;
    s.setAttribute("data-parity-plp-sort","1");
    var cur=opts.filter(function(x){return x.selected})[0];
    return{found:true,kind:"select",value:cur?cur.label:"",options:opts.filter(function(x){return !x.disabled})};
  }
  var c=document.querySelectorAll("button,[role=button],[role=combobox],[aria-haspopup],summary,div[tabindex]");
  for(var j=0;j<c.length;j++){
    var el=c[j];
    if(el.closest("footer"))continue;
    var n=nameOf(el);
    if(!n||n.length>60||!ctlRe.test(n)||!shown(el))continue;
    el.setAttribute("data-parity-plp-sort","1");
    return{found:true,kind:"custom",value:n,options:[]};
  }
  var g=groups(optRe,null);
  if(g){
    var labels=g.items.map(function(x){return x.t.toLowerCase()});
    for(var m=0;m<c.length;m++){
      var b=c[m];
      if(g.box.contains(b)||b.closest("header,footer,nav"))continue;
      var bt=nameOf(b);
      if(bt&&labels.indexOf(bt.toLowerCase())>=0&&shown(b)){b.setAttribute("data-parity-plp-sort","1");return{found:true,kind:"custom",value:bt,options:[]}}
    }
  }
  return{found:false};
})`;

// Options a custom control shows once open, tagged so the chosen one can be clicked.
export const CUSTOM_OPTIONS_SOURCE = `(function(arg){${SHOWN}${GROUPS}
  var optRe=new RegExp(arg.optRe,"i");
  var old=document.querySelectorAll("[data-parity-plp-opt]");
  for(var o=0;o<old.length;o++)old[o].removeAttribute("data-parity-plp-opt");
  var g=groups(optRe,document.querySelector("[data-parity-plp-sort]"));
  if(!g)return[];
  return g.items.map(function(x,k){
    x.el.setAttribute("data-parity-plp-opt",String(k));
    var el=x.el;
    return{label:x.t,value:el.getAttribute("data-value")||el.getAttribute("value")||undefined,selected:el.getAttribute("aria-selected")==="true"||el.getAttribute("aria-checked")==="true"||(el.querySelector&&!!el.querySelector("input:checked"))};
  });
})`;

// First N products in DOM order, via the same `productCard` selector list the other plp steps use
// (anchors). The price is the first figure that is not struck through and not an instalment, found
// by climbing from the anchor (a card's image link can sit 8 levels under the box that holds the price) until the text holds one or the box starts to hold another product.
export const READ_PRODUCTS_SOURCE = `(function(arg){${SHOWN}
  var anchors=[];
  for(var s=0;s<arg.selectors.length&&!anchors.length;s++){
    var l=[];try{l=[].slice.call(document.querySelectorAll(arg.selectors[s]))}catch(e){}
    anchors=l.filter(function(a){return a.getAttribute&&a.getAttribute("href")&&shown(a)});
  }
  if(!anchors.length){
    // No configured selector matches this markup: any link whose path is a product page by the
    // shared URL rule, outside header, footer and nav.
    anchors=[].slice.call(document.querySelectorAll("a[href]")).filter(function(a){
      if(a.closest("header,footer,nav"))return false;
      var path;try{path=new URL(a.getAttribute("href"),location.href).pathname}catch(e){return false}
      return ${PRODUCT_PATH}.test(path)&&shown(a);
    });
  }
  var aset=new Set(anchors);
  var ids=[],names=[],prices=[],seen={};
  var PRICE=/(?:R\\$|US\\$|\\$|€|£)\\s*([0-9][0-9.,]*)/g;
  function parse(t){var m=t.replace(/[^0-9.,]/g,"");var li=Math.max(m.lastIndexOf(","),m.lastIndexOf("."));if(li<0)return parseFloat(m);var dec=m.length-li-1;if(dec===1||dec===2){return parseFloat(m.slice(0,li).replace(/[.,]/g,"")+"."+m.slice(li+1))}return parseFloat(m.replace(/[.,]/g,""))}
  function priceIn(root){
    var w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);var n;
    while((n=w.nextNode())){
      var tx=n.nodeValue||"";PRICE.lastIndex=0;var m;
      while((m=PRICE.exec(tx))){
        var before=tx.slice(Math.max(0,m.index-12),m.index);
        if(/[0-9]\\s*x\\s*(de\\s*)?$/i.test(before))continue;
        var p=n.parentElement,struck=false;
        for(var d=0;p&&p!==root.parentElement&&d<5;d++,p=p.parentElement){
          if(/^(S|DEL|STRIKE)$/.test(p.tagName)||/line-through/.test(getComputedStyle(p).textDecorationLine||"")){struck=true;break}
        }
        if(struck)continue;
        var v=parse(m[1]);if(isFinite(v))return v;
      }
    }
    return null;
  }
  function pathOf(a){try{return new URL(a.getAttribute("href"),location.href).pathname}catch(e){return null}}
  for(var i=0;i<anchors.length&&ids.length<arg.limit;i++){
    var a=anchors[i],id=pathOf(a);
    if(!id||seen[id])continue;seen[id]=1;
    var box=a,price=null;
    for(var up=0;up<10&&box;up++){
      price=priceIn(box);if(price!==null)break;
      var par=box.parentElement;if(!par)break;
      var others=[].slice.call(par.querySelectorAll("a[href]")).filter(function(x){return aset.has(x)&&pathOf(x)!==id}).length;
      if(others>0)break;box=par;
    }
    ids.push(id);names.push((a.getAttribute("aria-label")||a.innerText||"").replace(/\\s+/g," ").trim().slice(0,60));prices.push(price);
  }
  return{ids:ids,names:names,prices:prices,origin:performance.timeOrigin};
})`;

interface ProductsRead {
  ids: string[];
  names: string[];
  prices: Array<number | null>;
  origin: number;
}

async function readProducts(page: Page, ctx: FlowContext): Promise<ProductsRead | null> {
  return (await withCap(
    page
      .evaluate(
        `${READ_PRODUCTS_SOURCE}(${JSON.stringify({ selectors: selFor(ctx, "productCard"), limit: FIRST_N })})`,
      )
      .catch(() => null),
    4_000,
    null,
  )) as ProductsRead | null;
}

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

interface SortFound {
  found: boolean;
  kind?: "select" | "custom";
  value?: string;
  options?: Array<SortOption & { disabled?: boolean }>;
}

async function findSort(page: Page): Promise<SortFound | null> {
  return (await page
    .evaluate(
      `${FIND_SORT_SOURCE}(${JSON.stringify({ optRe: SORT_OPTION_PATTERN, ctlRe: SORT_CONTROL_PATTERN })})`,
    )
    .catch(() => null)) as SortFound | null;
}

export async function applySortStep(
  page: Page,
  ctx: FlowContext,
  stepNum: number,
  listingUrl: string,
  reload: boolean,
): Promise<StepCapture> {
  const t0 = Date.now();
  return withCap(
    applySort(page, ctx, stepNum, listingUrl, reload, t0),
    SORT_NET_MS,
    skippedStep(
      ctx,
      stepNum,
      SORT_STEP,
      t0 - SORT_NET_MS,
      `no result inside the ${SORT_NET_MS} ms budget`,
      {
        reason: "budget",
        budgetMs: SORT_NET_MS,
      },
    ),
  );
}

async function applySort(
  page: Page,
  ctx: FlowContext,
  stepNum: number,
  listingUrl: string,
  reload: boolean,
  t0: number,
): Promise<StepCapture> {
  const skip = (note: string, detail: Record<string, unknown>) =>
    skippedStep(ctx, stepNum, SORT_STEP, t0, note, detail);
  try {
    if (reload && !(await restoreListing(page, listingUrl)))
      return skip("could not reach the listing page again", { reason: "listing-not-reached" });
    const sort = await findSort(page);
    if (!sort) return skip("the page could not be read", { reason: "page-error" });
    if (!sort.found)
      return skip("no sort control found", { reason: "no-control", controlFound: false });
    const before = await readProducts(page, ctx);
    if (!before || before.ids.length < 2)
      return skip(`fewer than 2 products to sort (${before?.ids.length ?? 0})`, {
        reason: "too-few-products",
        controlFound: true,
        before: before?.ids ?? [],
      });
    const urlBefore = page.url();
    const valueBefore = sort.value ?? "";
    let options = sort.options ?? [];
    let obscured = false;
    let hit: string | null = null;
    let newErrors: string[] = [];
    const errors: string[] = [];
    const onErr = (e: Error) => errors.push(`[pageerror] ${e.message.slice(0, 200)}`);
    page.on("pageerror", onErr);

    let chosen: { label: string; direction: "asc" | "desc" | null; isPrice: boolean } | null = null;
    try {
      if (sort.kind === "custom") {
        const tagged = await readElement(page, { sel: "[data-parity-plp-sort]" }, 0);
        const click = tagged?.first ? await readClick(page) : undefined;
        if (!click)
          return skip("the sort control could not be aimed at", {
            reason: "page-error",
            controlFound: true,
          });
        obscured = click.obscured;
        hit = click.hit;
        newErrors = click.newErrors;
        options = (
          ((await page
            .evaluate(`${CUSTOM_OPTIONS_SOURCE}(${JSON.stringify({ optRe: SORT_OPTION_PATTERN })})`)
            .catch(() => [])) ?? []) as SortOption[]
        ).map((o) => ({
          ...o,
          // The trigger shows the current value, so the option with the same label is the current one.
          selected: o.selected || o.label.toLowerCase() === valueBefore.toLowerCase(),
        }));
        const pick = pickSortOption(options);
        if (!pick) {
          await page.keyboard.press("Escape").catch(() => undefined);
          return obscured
            ? {
                ...skip("the click on the sort control was intercepted", {
                  reason: "obscured",
                  controlFound: true,
                  obscured,
                  hit,
                }),
                status: "ok" as const,
                detail: {
                  controlFound: true,
                  obscured,
                  hit,
                  applied: false,
                  before: before.ids,
                  after: before.ids,
                  budgetMs: SORT_NET_MS,
                },
              }
            : skip("the sort control shows no alternative option", {
                reason: "no-alternative",
                controlFound: true,
                optionsSeen: options.map((o) => o.label),
              });
        }
        chosen = {
          label: options[pick.index]!.label,
          direction: pick.direction,
          isPrice: pick.isPrice,
        };
        await page
          .locator(`[data-parity-plp-opt="${pick.index}"]`)
          .first()
          .click({ timeout: 2_000 })
          .catch(() => undefined);
      } else {
        const pick = pickSortOption(options);
        if (!pick)
          return skip("the sort control has no other option", {
            reason: "no-alternative",
            controlFound: true,
            optionsSeen: options.map((o) => o.label),
          });
        chosen = {
          label: options[pick.index]!.label,
          direction: pick.direction,
          isPrice: pick.isPrice,
        };
        // `options` here excludes disabled entries, so address the option by value, not by index.
        const opt = options[pick.index]!;
        await page
          .locator("[data-parity-plp-sort]")
          .first()
          .selectOption(
            opt.value !== undefined && opt.value !== ""
              ? { value: opt.value }
              : { label: opt.label },
            { timeout: 2_500 },
          );
      }

      // Settle: until the first-N list changes, else one bounded idle window, then a stable re-read.
      const settleStart = Date.now();
      let settledBy: "list-changed" | "idle" | "timeout" = "timeout";
      let after: ProductsRead | null = null;
      while (Date.now() - settleStart < SETTLE_MAX_MS) {
        await page.waitForTimeout(250).catch(() => undefined);
        const now = await readProducts(page, ctx);
        if (now && now.ids.length > 0 && !sameIds(now.ids, before.ids)) {
          await page.waitForTimeout(500).catch(() => undefined);
          settledBy = "list-changed";
          break;
        }
        if (Date.now() - settleStart >= SETTLE_MIN_WAIT_MS) {
          await page
            .waitForLoadState("networkidle", { timeout: SETTLE_IDLE_MS })
            .catch(() => undefined);
          settledBy = "idle";
          break;
        }
      }
      after = await readProducts(page, ctx);
      for (let i = 0; i < 2 && after; i++) {
        await page.waitForTimeout(300).catch(() => undefined);
        const again = await readProducts(page, ctx);
        if (!again || sameIds(again.ids, after.ids)) break;
        after = again;
      }
      const settleMs = Date.now() - settleStart;
      const urlAfter = page.url();
      const found2 = await findSort(page);
      const valueAfter = found2?.found ? (found2.value ?? "") : "";
      await page.evaluate(CLEANUP_SOURCE).catch(() => undefined);
      if (!after || after.ids.length === 0)
        return skip("the listing had no readable products after the sort", {
          reason: "list-empty-after",
          controlFound: true,
        });
      return {
        step: stepNum,
        name: SORT_STEP,
        side: ctx.side,
        viewport: ctx.viewport,
        status: "ok",
        durationMs: Date.now() - t0,
        screenshotPath: "",
        url: urlAfter,
        beforeUrl: urlBefore,
        detail: {
          controlFound: true,
          kind: sort.kind,
          optionsSeen: options.map((o) => o.label).slice(0, 12),
          chosen: chosen.label,
          direction: chosen.direction,
          isPrice: chosen.isPrice,
          before: before.ids,
          after: after.ids,
          namesBefore: before.names,
          namesAfter: after.names,
          pricesBefore: before.prices,
          pricesAfter: after.prices,
          urlBefore,
          urlAfter,
          urlChanged: urlBefore !== urlAfter,
          valueBefore,
          valueAfter,
          labelChanged: valueAfter !== "" && valueAfter !== valueBefore,
          // timeOrigin moves on a document load: told apart from a client-side sort that only
          // rewrites the URL, so a "full navigation" on one side is not read as a difference.
          fullNavigation: after.origin !== before.origin,
          obscured,
          hit,
          applied: true,
          settledBy,
          settleMs,
          newErrors: [...newErrors, ...errors].slice(0, 5),
          budgetMs: SORT_NET_MS,
        },
        actionDescription: `Ordenação "${chosen.label}" aplicada — primeiros ${before.ids.length} produtos: ${sameIds(before.ids, after.ids) ? "mesma ordem" : "ordem mudou"}`,
      };
    } finally {
      page.off("pageerror", onErr);
    }
  } catch (err) {
    return skip(`unexpected error: ${(err as Error).message.slice(0, 120)}`, {
      reason: "page-error",
    });
  }
}
