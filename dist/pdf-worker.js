/* Chemy export worker v4 — clip selected questions from the original papers
   as a CONTINUOUS, cross-page stream.

   v3 placed one band per output page (scaling tall bands down to fit) and
   inserted fixed gaps after every band/question, which orphaned paper titles
   and left large blank areas at the foot of each page.  v4 instead:

     * uses ONE uniform scale (fit content width) so spacing matches the source,
     * flows bands back-to-back with NO artificial gaps,
     * splits a band only at a safe cut line (a text-line / figure edge) when it
       runs past the bottom margin — "cut at the line nearest the bottom",
     * lets content cross output-page boundaries naturally.

   Mirror racing is preserved from v3 (a full-body race, not a headers-only
   race, because github.io has fast TTFB). */
importScripts('vendor/pdf-lib.min.js');
const {PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PageSizes, StandardFonts, rgb} = PDFLib;

const MIRROR_BASES = [
  'https://ghfast.top/https://raw.githubusercontent.com/Michael-Leee/OlympiadChem-Drill/main/dist',
  'https://gh-proxy.com/https://raw.githubusercontent.com/Michael-Leee/OlympiadChem-Drill/main/dist'
];
const SAME_ORIGIN_DELAY_MS = 4000;
const HARD_TIMEOUT_MS = 20000;

// When pages from several source PDFs are embedded into one exported file,
// their subsets often share the same PostScript name (e.g. several
// "BCDFEE+SimSun").  Some viewers cache fonts by that name and then drop or
// garble text on later pages.  Give every embedded font object a unique
// subset prefix right after pdf-lib creates its Form XObject.
// Different exports must never reuse the same subset names: a long-lived PDF
// viewer can cache fonts by PostScript name across documents, and a name
// reused for a different glyph subset makes text vanish.  Start at a random
// point in the 26^6 namespace instead of always counting from AAAAAA.
let fontSeq = (Math.floor(Date.now() / 1000) * 7919
  + Math.floor(Math.random() * 100000)) % 308915776;
function subsetTag(n) {
  let s = '';
  for (let i = 0; i < 6; i++) { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26); }
  return s;
}
function makeFontUniquifier(doc) {
  function lookup(o) { return o instanceof PDFRef ? doc.context.lookup(o) : o; }
  function asDict(o) {
    o = lookup(o);
    if (o instanceof PDFDict) return o;
    if (o && o.dict instanceof PDFDict) return o.dict;
    return null;
  }
  return function uniquify(xobjRef) {
    const visited = new Set();
    function renameFont(fd) {
      if (!fd || fd.__fontRenamed) return;
      fd.__fontRenamed = true;
      const bf = fd.get(PDFName.of('BaseFont'));
      const old = bf && bf.decodeText ? bf.decodeText() : 'Font';
      const suffix = old.includes('+') ? old.slice(old.indexOf('+') + 1) : old;
      const newName = subsetTag(fontSeq = (fontSeq + 1) % 308915776) + '+' + suffix;
      fd.set(PDFName.of('BaseFont'), PDFName.of(newName));
      const df = lookup(fd.get(PDFName.of('DescendantFonts')));
      if (df instanceof PDFArray) {
        for (let i = 0; i < df.size(); i++) {
          const d = asDict(df.lookup(i));
          if (!d) continue;
          d.set(PDFName.of('BaseFont'), PDFName.of(newName));
          const desc = asDict(d.get(PDFName.of('FontDescriptor')));
          if (desc) desc.set(PDFName.of('FontName'), PDFName.of(newName));
        }
      }
      const desc = asDict(fd.get(PDFName.of('FontDescriptor')));
      if (desc) desc.set(PDFName.of('FontName'), PDFName.of(newName));
    }
    function walkResources(res) {
      res = asDict(res);
      if (!res || visited.has(res)) return;
      visited.add(res);
      const fonts = asDict(res.get(PDFName.of('Font')));
      if (fonts) {
        for (const [, v] of fonts.entries()) renameFont(asDict(v));
      }
      const xobjs = asDict(res.get(PDFName.of('XObject')));
      if (xobjs) {
        for (const [, v] of xobjs.entries()) {
          const xo = asDict(v);
          if (!xo) continue;
          const r = xo.get(PDFName.of('Resources'));
          if (r) walkResources(r);
        }
      }
    }
    const form = asDict(xobjRef);
    if (form) walkResources(form.get(PDFName.of('Resources')));
  };
}

function raceOne(url, delay, timeoutMs) {
  const controller = new AbortController();
  let timer = null, delayTimer = null, cancelled = false;
  const promise = new Promise((resolve, reject) => {
    const go = () => {
      if (cancelled) return;
      timer = setTimeout(() => controller.abort(), timeoutMs || HARD_TIMEOUT_MS);
      fetch(url, {signal: controller.signal})
        .then(async response => {
          if (!response.ok) { clearTimeout(timer); reject(new Error('HTTP ' + response.status)); return; }
          const body = await response.arrayBuffer();
          clearTimeout(timer);
          resolve(body);
        })
        .catch(err => { clearTimeout(timer); reject(err); });
    };
    if (delay) delayTimer = setTimeout(go, delay); else go();
  });
  return {promise, abort: () => {
    cancelled = true; clearTimeout(delayTimer); clearTimeout(timer); controller.abort();
  }};
}

async function fetchFast(rel) {
  const clean = String(rel).replace(/^\/+/, '');
  const sameOrigin = new URL(clean, self.location.href).href;
  const entries = MIRROR_BASES.map(b => raceOne(b + '/' + encodeURI(clean), 0));
  entries.push(raceOne(sameOrigin, SAME_ORIGIN_DELAY_MS));
  try {
    const winner = await Promise.any(entries.map(e => e.promise));
    entries.forEach(e => e.abort());
    return winner;
  } catch (_err) {
    entries.forEach(e => e.abort());
    const r = await fetch(sameOrigin);
    if (!r.ok) throw new Error('资源无法读取，请检查网络后重试。');
    return await r.arrayBuffer();
  }
}

let cutsData = null;
async function getCuts(version) {
  if (!cutsData) {
    // The crop index must match the page's data snapshot.  Reading it from a
    // third-party mirror can race a stale deploy and make new questions look
    // like they have no coordinates, so this small file is always same-origin.
    const res = await fetch('source-cuts.json?v=' + encodeURIComponent(version), {cache: 'no-store'});
    if (!res.ok) throw new Error('裁切索引读取失败，请刷新页面后重试。');
    const buf = await res.arrayBuffer();
    cutsData = JSON.parse(new TextDecoder().decode(buf));
  }
  if (cutsData.version !== version) throw new Error('题库正在更新，请刷新页面后重试。');
  return cutsData;
}

const sourceCache = new Map();
const SOURCE_VERSION = 'source-export-v5';
const RAW_BASE = 'https://raw.githubusercontent.com/Michael-Leee/OlympiadChem-Drill/main/dist';
async function getSource(name) {
  if (sourceCache.has(name)) return sourceCache.get(name);
  self.postMessage({status: '正在读取原卷，首次下载可能需要稍候…'});
  // The PDFs live under dist/downloads/sources in the repository, but the
  // Pages workflow strips dist/downloads from the published site (to keep the
  // Pages artifact small).  Read the de-watermarked copies straight from the
  // repository raw URL, with same-origin (local preview / self-host) and
  // mirrors as racing fallbacks.  The query string busts old watermark caches.
  const clean = 'downloads/sources/' + encodeURIComponent(name);
  const q = '?v=' + SOURCE_VERSION;
  const sameUrl = new URL(clean, self.location.href).href + q;
  const rawUrl = RAW_BASE + '/' + clean + q;
  const isPages = /\.github\.io$/i.test(self.location.hostname);
  const entries = [];
  if (!isPages) entries.push(raceOne(sameUrl, 0, 120000));
  entries.push(raceOne(rawUrl, 0, 120000));
  for (const base of MIRROR_BASES) entries.push(raceOne(base + '/' + clean + q, 1500, 120000));
  let buf;
  try {
    buf = await Promise.any(entries.map(e => e.promise));
    entries.forEach(e => e.abort());
  } catch (_err) {
    entries.forEach(e => e.abort());
    const r = await fetch(rawUrl, {cache: 'no-store'});
    if (!r.ok) throw new Error('原卷读取失败，请检查网络后重试。');
    buf = await r.arrayBuffer();
  }
  const doc = await PDFDocument.load(buf, {ignoreEncryption: true});
  sourceCache.set(name, doc);
  return doc;
}

self.onmessage = async ({data}) => {
  try {
    const kind = data.kind === 'answers' ? 'answers' : 'questions';
    const key = kind === 'answers' ? 'a' : 'q';
    if (!Array.isArray(data.items) || !data.items.length) throw new Error('请先选择题目。');
    const cuts = await getCuts(data.version);
    const out = await PDFDocument.create();
    out.setTitle(data.title); out.setAuthor('Chemy 化学奥林匹克团队');
    out.setCreator('Chemy 专题题库 · 原卷直裁'); out.setLanguage('zh-CN');
    const [W, H] = PageSizes.A4;
    const margin = 48, bottomMargin = 55;
    const font = await out.embedFont(StandardFonts.TimesRoman);
    const copiedCache = new Map();
    const uniquifyFonts = makeFontUniquifier(out);
    let page = null, cursor = 0, pageCount = 0;
    const placements = [];

    function newPage() {
      page = out.addPage([W, H]); cursor = H - margin; pageCount++;
      page.drawText(String(pageCount), {x: W - 68, y: 30, size: 9, font,
        color: rgb(.3, .3, .3)});
    }
    async function copiedPage(name, pageIdx) {
      const ck = name + ':' + pageIdx;
      if (!copiedCache.has(ck)) {
        const src = await getSource(name);
        if (pageIdx < 0 || pageIdx >= src.getPageCount()) {
          throw new Error('原卷页码越界，请刷新后重试。');
        }
        const [pg] = await out.copyPages(src, [pageIdx]);
        copiedCache.set(ck, pg);
      }
      return copiedCache.get(ck);
    }

    // Draw one horizontal slice [top, bottom] (source coords measured from the
    // TOP of the page) of a source page at the current output cursor.
    async function drawSlice(src, top, bottom, scale) {
      const sh = src.getHeight(), sw = src.getWidth();
      const clipTop = Math.min(sh, sh - top);
      const clipBottom = Math.max(0, sh - bottom);
      const nh = clipTop - clipBottom;
      if (nh < 2) return 0;
      const embedded = await out.embedPage(src, {
        left: 0, right: sw, top: clipTop, bottom: clipBottom});
      const origEmbed = embedded.embedder.embedIntoContext.bind(embedded.embedder);
      embedded.embedder.embedIntoContext = async (ctx, ref) => {
        const r = await origEmbed(ctx, ref);
        uniquifyFonts(r);
        return r;
      };
      const dh = nh * scale, dw = sw * scale;
      page.drawPage(embedded, {x: (W - dw) / 2, y: cursor - dh,
        xScale: scale, yScale: scale});
      placements.push({sourceTop: top, sourceBottom: bottom, scale, page: pageCount,
        top: H - cursor, height: dh});
      cursor -= dh;
      return dh;
    }

    // Flow a source band [top, bottom] onto the output, splitting at safe cut
    // lines so each page fills down to the bottom margin.
    async function flowBand(book, pageIdx, top, bottom) {
      const src = await copiedPage(book, pageIdx);
      const scale = Math.min(1, (W - 2 * margin) / src.getWidth());
      const lines = (cutsData.cutlines && cutsData.cutlines[book] &&
                     cutsData.cutlines[book][String(pageIdx)]) || [];
      let cur = top;
      while (bottom - cur > 1) {
        const fitSrc = (cursor - bottomMargin) / scale;
        if (bottom - cur <= fitSrc + 0.5) {
          await drawSlice(src, cur, bottom, scale);
          break;
        }
        // Largest safe cut line that still fits above the bottom margin.
        let split = null;
        for (const y of lines) {
          if (y <= cur + 0.5) continue;
          if (y >= bottom - 0.5) break;
          if (y - cur > fitSrc + 0.5) break;
          split = y;
        }
        if (split == null) {
          // Nothing is split on a fresh page yet the band is taller than a
          // full page (no cut line at all): take one page worth of content so
          // the loop always makes progress instead of spinning forever.
          if (cursor >= H - margin - 0.5) {
            await drawSlice(src, cur, cur + fitSrc, scale);
            cur += fitSrc;
            continue;
          }
          newPage();
          continue;
        }
        await drawSlice(src, cur, split, scale);
        cur = split;
      }
    }

    newPage();
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i];
      const rec = cuts.cuts[item.id];
      const bands = rec && rec[key];
      if (!bands || !bands.length) {
        throw new Error('这道题的原卷裁切坐标缺失，请刷新后重试：' + item.id);
      }
      const m = /^chemy(\d+)-/.exec(item.id);
      const book = m && cuts.books[m[1]] && cuts.books[m[1]][key];
      if (!book) throw new Error('这道题的原卷未登记：' + item.id);
      for (const b of bands) {
        await flowBand(book, b.page, b.top, b.bottom);
      }
      self.postMessage({status: `正在排版第 ${i + 1} / ${data.items.length} 道题…`});
    }
    const bytes = await out.save();
    self.postMessage({bytes: bytes.buffer, placements}, [bytes.buffer]);
  } catch (error) {
    self.postMessage({error: error instanceof TypeError
      ? '下载中断，请检查网络后重试。' : (error.message || 'PDF 生成失败，请重试。')});
  }
};
