/**
 * textbookPanel.ts —— 教材弹层：目录 / 搜索 / 整页图查看
 *
 * 交互与知识图谱弹层一致：全屏遮罩 + 居中大卡片（#book-panel）。
 * 左栏在「目录」和「搜索结果」之间切换；右栏是整页图 + 翻页 + 缩放。
 *
 * 自动定位的两个入口都汇聚到这里：
 *   - 粘贴题目/关键词 → searchBook 全文检索 → 结果点开跳到该页
 *   - 知识点 → lookup(name) 查 kp-map → 打开对应页（知识点卡 / 场景信息下的 📖 教材按钮）
 */

import {
  BOOK_BASE,
  chapterTextUrl,
  loadChapterText,
  loadKpMap,
  loadManifest,
  pageImageUrl,
  pdfPageOf,
  printedPageOf,
  sectionAt,
  validateManifest,
  type BookManifest,
} from '../textbook/bookStore';
import { buildKpIndex, lookupKp, resolveKpHit, type KpIndex, type TextbookHit } from '../textbook/kpMap';
import { buildIndex, rerankBySection, searchBook, type BookIndex, type SearchHit, type SectionSpan } from '../textbook/search';
import {
  findExcerpts,
  makeExcerpt,
  type BookChatContext,
  type BookExcerpt,
} from '../textbook/retrieve';

export interface TextbookPanelOpts {
  /** 教材资源根路径，默认 /textbook/rjb-a-bx1 */
  base?: string;
  onClose?: () => void;
  /** 点了「问这一页」：带着当前页去问一问（由外部打开聊天面板） */
  onAskPage?: (printedPage: number) => void;
}

export interface TextbookPanelApi {
  open(pdfPage?: number, query?: string): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  /** 打开弹层并直接搜一段文本 */
  search(query: string): void;
  /** 知识点 → 教材定位（索引未就绪时返回 null） */
  lookup(name: string): TextbookHit | null;
  /** 知识点 → 打开对应页；未命中返回 false */
  openPoint(name: string): boolean;
  /** 按书上印的页码打开教材页；页码不存在返回 false */
  openPrinted(printedPage: number): boolean;
  /**
   * 问一问的教材依据：按问题检索 1~2 页；教材开着或刚点「问这一页」时带上当前页。
   * 没有可信依据时返回 null（不硬凑出处）。
   */
  contextFor(query: string, fallbackQuery?: string, hints?: string[]): Promise<BookChatContext | null>;
  isReady(): boolean;
  onReady(cb: () => void): void;
}

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 3.5;
const ZOOM_STEP = 1.2;

export function mountTextbookPanel(root: HTMLElement, opts: TextbookPanelOpts = {}): TextbookPanelApi {
  const base = opts.base ?? BOOK_BASE;

  const q = <T extends HTMLElement>(sel: string): T => root.querySelector<T>(sel)!;
  const countEl = q<HTMLElement>('#bk-count');
  const searchEl = q<HTMLInputElement>('#bk-search');
  const searchBtn = q<HTMLButtonElement>('#bk-search-btn');
  const tocBtn = q<HTMLButtonElement>('#bk-toc-btn');
  const sideTitleEl = q<HTMLElement>('#bk-side-title');
  const resultsEl = q<HTMLElement>('#bk-results');
  const tocEl = q<HTMLElement>('#bk-toc');
  const stageEl = q<HTMLElement>('#bk-stage');
  const img = q<HTMLImageElement>('#bk-img');
  const stageMsg = q<HTMLElement>('#bk-stage-msg');
  const prevBtn = q<HTMLButtonElement>('#bk-prev');
  const nextBtn = q<HTMLButtonElement>('#bk-next');
  const pageInput = q<HTMLInputElement>('#bk-page-input');
  const totalEl = q<HTMLElement>('#bk-pages-total');
  const zoomVal = q<HTMLElement>('#bk-zoom-val');
  const zoomInBtn = q<HTMLButtonElement>('#bk-zoom-in');
  const zoomOutBtn = q<HTMLButtonElement>('#bk-zoom-out');
  const zoomFitBtn = q<HTMLButtonElement>('#bk-zoom-fit');
  const locEl = q<HTMLElement>('#bk-loc');
  const hintEl = q<HTMLElement>('#bk-hint');
  const askBtn = q<HTMLButtonElement>('#bk-ask-page');

  let manifest: BookManifest | null = null;
  let kpIndex: KpIndex | null = null;
  let loadError = '';
  let ready = false;
  const readyCbs: Array<() => void> = [];
  /** init 完成（无论成功失败）时通知 contextFor 的等待者 */
  const initWaiters: Array<() => void> = [];
  /** 点了「问这一页」后暂存的 PDF 页：面板收起后由下一次提问取走 */
  let chatPinPdf: number | null = null;

  let currentPdf = 0;
  let lastPdf = 7;
  let zoom = 1;
  let searchSeq = 0;
  let hits: SearchHit[] = [];
  let textPages = new Map<number, string>();
  let bookIndex: BookIndex | null = null;
  let loadingText = false;
  let searching = false;
  const loadedChapters = new Set<number>();
  let searchError = '';
  let tocBuilt = false;
  let resultPdf = -1;

  // ---------------- 初始化：先拉目录和映射表（很小），失败也不拦查看器 ----------------
  async function init(): Promise<void> {
    try {
      const raw = await fetchJson(`${base}/manifest.json`);
      const checked = validateManifest(raw);
      if (!checked.manifest) throw new Error(checked.error);
      manifest = checked.manifest;
      buildToc();
      updateCount();
      totalEl.textContent = `共 ${lastPrinted()} 页`;
      if (!root.hidden) showPage(currentPdf || lastPdf);
    } catch (err) {
      loadError = (err as Error).message || '教材资源加载失败';
      showStageError(`${loadError}\n请确认教材资源已放到 /textbook/ 目录。`);
    }
    try {
      const map = await loadKpMap(base);
      kpIndex = buildKpIndex(map);
    } catch {
      // 映射表缺失只影响「自动定位」，查看器照常可用
      kpIndex = null;
    }
    ready = true;
    for (const cb of readyCbs.splice(0)) {
      try {
        cb();
      } catch {
        /* 回调异常不影响面板 */
      }
    }
    for (const resolve of initWaiters.splice(0)) resolve();
  }

  async function fetchJson(url: string): Promise<unknown> {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`教材资源加载失败（${res.status}）`);
    return res.json();
  }

  function lastPrinted(): number {
    return manifest ? printedPageOf(manifest, manifest.lastPdfPage) : 0;
  }

  /** 每节覆盖的 PDF 页范围（按起始页排序，到下一节起始页前一页为止），给节标题加权用 */
  function sectionSpans(): SectionSpan[] {
    if (!manifest) return [];
    const starts = manifest.chapters
      .flatMap((ch) => ch.sections.map((s) => ({ id: s.id, title: s.title, from: s.pdfPage, chapter: ch.no })))
      .sort((a, b) => a.from - b.from);
    return starts.map((s, i) => {
      const next = starts[i + 1];
      let to: number;
      if (next) to = next.from - 1;
      else {
        const ch = manifest!.chapters.find((c) => c.no === s.chapter);
        to = ch ? Math.min(manifest!.pages, ch.textTo) : manifest!.pages;
      }
      return { id: s.id, title: s.title, from: s.from, to: Math.max(s.from, to) };
    });
  }

  function updateCount(): void {
    if (!manifest) return;
    countEl.textContent = `${manifest.short} · 书 p.1–${lastPrinted()}`;
  }

  // ---------------- 目录 ----------------
  function buildToc(): void {
    if (!manifest) return;
    tocBuilt = true;
    tocEl.innerHTML = '';
    for (const chapter of manifest.chapters) {
      const block = document.createElement('div');
      block.className = 'bk-ch';
      const chBtn = document.createElement('button');
      chBtn.type = 'button';
      chBtn.className = 'bk-ch-title';
      chBtn.dataset.pdf = String(chapter.pdfPage);
      chBtn.innerHTML = `<span>${escapeHtml(chapter.title)}</span><i>p.${chapter.page}</i>`;
      block.appendChild(chBtn);
      for (const section of chapter.sections) {
        const secBtn = document.createElement('button');
        secBtn.type = 'button';
        secBtn.className = 'bk-sec';
        secBtn.dataset.pdf = String(section.pdfPage);
        secBtn.dataset.sec = section.id;
        secBtn.innerHTML = `<span class="bk-sec-id">${escapeHtml(section.id)}</span><span class="bk-sec-title">${escapeHtml(
          section.title,
        )}</span><i>p.${section.page}</i>`;
        block.appendChild(secBtn);
      }
      tocEl.appendChild(block);
    }
  }

  function markActive(): void {
    const sec = manifest ? sectionAt(manifest, currentPdf) : null;
    const sid = sec?.section.id ?? '';
    for (const el of Array.from(tocEl.querySelectorAll<HTMLElement>('.bk-sec'))) {
      el.classList.toggle('on', el.dataset.sec === sid);
    }
    for (const el of Array.from(tocEl.querySelectorAll<HTMLElement>('.bk-ch-title'))) {
      el.classList.toggle('on', sec ? Number(el.dataset.pdf) === sec.chapter.pdfPage : false);
    }
  }

  // ---------------- 页面显示 ----------------
  function shownPage(): void {
    if (!manifest) return;
    showStageError('');
    img.hidden = false;
    img.alt = `教材第 ${Math.max(0, printedPageOf(manifest, currentPdf))} 页`;
    img.src = pageImageUrl(base, currentPdf);
    img.onerror = () => {
      img.hidden = true;
      showStageError(`第 ${currentPdf} 页图片加载失败。\n请确认教材图片已放到 ${base}/pages/ 。`);
    };
    img.onload = () => {
      showStageError('');
      img.hidden = false;
      applyZoom();
    };
    stageEl.scrollTop = 0;
    stageEl.scrollLeft = 0;
    applyZoom();
  }

  function showStageError(msg: string): void {
    if (!msg) {
      stageMsg.hidden = true;
      stageMsg.textContent = '';
      return;
    }
    stageMsg.hidden = false;
    stageMsg.textContent = msg;
  }

  function showPage(pdfPage: number, fromSearch = false): void {
    if (!manifest) return;
    const pdf = Math.max(1, Math.min(manifest.pages, Math.round(pdfPage)));
    currentPdf = pdf;
    lastPdf = pdf;
    shownPage();
    const printed = printedPageOf(manifest, pdf);
    pageInput.value = printed >= 1 && printed <= lastPrinted() ? String(printed) : '';
    pageInput.max = String(lastPrinted());
    prevBtn.disabled = pdf <= 1;
    nextBtn.disabled = pdf >= manifest.pages;
    const sec = sectionAt(manifest, pdf);
    locEl.textContent = sec
      ? `${sec.section.id} ${sec.section.title} · 书 p.${printed}`
      : printed >= 1
        ? `书 p.${printed}`
        : `前置页（PDF 第 ${pdf} 页）`;
    askBtn.disabled = printed < 1; // 封面、目录页不参与教材问答
    markActive();
    if (fromSearch) {
      resultPdf = pdf;
      for (const el of Array.from(resultsEl.querySelectorAll<HTMLElement>('.bk-hit'))) {
        el.classList.toggle('on', Number(el.dataset.pdf) === pdf);
      }
    }
  }

  function applyZoom(): void {
    if (!img) return;
    const innerW = Math.max(200, stageEl.clientWidth - 24);
    if (zoom === 1) {
      img.style.width = '100%';
    } else {
      img.style.width = `${Math.round(innerW * zoom)}px`;
    }
    zoomVal.textContent = `${Math.round(zoom * 100)}%`;
    zoomFitBtn.classList.toggle('on', zoom === 1);
    zoomInBtn.disabled = zoom >= ZOOM_MAX - 1e-6;
    zoomOutBtn.disabled = zoom <= ZOOM_MIN + 1e-6;
  }

  function setZoom(next: number): void {
    zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
    // 以视口中心为锚点：缩放后把滚动条挪到中间附近，避免只看到左上角
    const cx = (stageEl.scrollLeft + stageEl.clientWidth / 2) / Math.max(1, stageEl.scrollWidth);
    const cy = (stageEl.scrollTop + stageEl.clientHeight / 2) / Math.max(1, stageEl.scrollHeight);
    applyZoom();
    stageEl.scrollLeft = Math.max(0, cx * stageEl.scrollWidth - stageEl.clientWidth / 2);
    stageEl.scrollTop = Math.max(0, cy * stageEl.scrollHeight - stageEl.clientHeight / 2);
  }

  // ---------------- 搜索 ----------------
  /** 按章懒加载 OCR 文字（每章只拉一次），全部到位后建倒排索引 */
  async function ensureTextIndex(): Promise<void> {
    if (bookIndex || !manifest) return;
    if (loadingText) {
      while (loadingText) await new Promise((r) => setTimeout(r, 60));
      return;
    }
    loadingText = true;
    try {
      const jobs: Array<Promise<void>> = [];
      for (const ch of manifest.chapters) {
        if (loadedChapters.has(ch.no)) continue;
        jobs.push(
          loadChapterText(base, ch.no)
            .then((ct) => {
              loadedChapters.add(ch.no);
              for (const [k, v] of Object.entries(ct.pages)) textPages.set(Number(k), v);
            })
            .catch(() => {
              /* 某章文字缺失不拦搜索 */
            }),
        );
      }
      await Promise.all(jobs);
      const docs = Array.from(textPages.entries())
        .map(([pdfPage, text]) => ({ pdfPage, text }))
        .sort((a, b) => a.pdfPage - b.pdfPage);
      if (docs.length > 0) bookIndex = buildIndex(docs);
    } finally {
      loadingText = false;
    }
  }

  async function runSearch(): Promise<void> {
    const query = searchEl.value.trim();
    if (!manifest) {
      if (loadError) showStageError(loadError);
      return;
    }
    if (!query) {
      showToc();
      return;
    }
    const my = ++searchSeq;
    searching = true;
    searchError = '';
    hits = [];
    resultsEl.hidden = false;
    tocEl.hidden = true;
    sideTitleEl.textContent = '检索中…';
    resultsEl.innerHTML = '<p class="bk-empty">正在检索教材文字…</p>';
    await ensureTextIndex();
    if (my !== searchSeq) return;
    searching = false;
    if (!bookIndex) {
      searchError = '教材文字索引未能加载（text/ch*.json 缺失？）';
      sideTitleEl.textContent = '搜索';
      resultsEl.innerHTML = `<p class="bk-empty">${escapeHtml(searchError)}</p>`;
      return;
    }
    // 多取一些候选（整本才 259 页，打分很便宜），节名加权把该节起始页提到前面后再截 8 条：
    // 「诱导公式」的定义页词频低调，不在原始前 8 里，只取 8 条就永远轮不到它
    hits = searchBook(bookIndex, query, 60);
    hits = rerankBySection(hits, query, sectionSpans()).slice(0, 8);
    renderResults();
    // 搜完直接翻到最相关的那一页：学生贴一道题进来，期望的是"直接看到对应教材页"，
    // 而不是在左栏结果里自己猜哪条最像（想比较别的页，点左栏其它结果即可）
    if (hits.length > 0) showPage(hits[0].pdfPage, true);
  }

  function showToc(): void {
    searchSeq++;
    searching = false;
    hits = [];
    resultPdf = -1;
    resultsEl.hidden = true;
    resultsEl.innerHTML = '';
    tocEl.hidden = false;
    sideTitleEl.textContent = '目录';
  }

  function renderResults(): void {
    sideTitleEl.textContent = `搜索结果 · ${hits.length} 页`;
    resultsEl.innerHTML = '';
    if (hits.length === 0) {
      const p = document.createElement('p');
      p.className = 'bk-empty';
      p.textContent = '没有找到相关页面。试试把题面缩短成关键词（如「基本不等式」「诱导公式」），或者直接翻目录。';
      resultsEl.appendChild(p);
      return;
    }
    for (const h of hits) {
      const sec = manifest ? sectionAt(manifest, h.pdfPage) : null;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bk-hit';
      btn.dataset.pdf = String(h.pdfPage);
      btn.classList.toggle('on', h.pdfPage === resultPdf);
      const printed = manifest ? printedPageOf(manifest, h.pdfPage) : 0;
      btn.innerHTML =
        `<div class="bk-hit-head"><span class="bk-hit-sec">${escapeHtml(
          sec ? `${sec.section.id} ${sec.section.title}` : '',
        )}</span><i>p.${printed}</i></div>` +
        `<div class="bk-hit-snip">${escapeHtml(h.snippet)}</div>`;
      resultsEl.appendChild(btn);
    }
  }

  // ---------------- 问一问的教材依据 ----------------
  function whenReady(): Promise<void> {
    if (ready) return Promise.resolve();
    return new Promise((resolve) => initWaiters.push(resolve));
  }

  /** 某页的教材片段（正文页才行；前置页/无文字返回 null） */
  function excerptAt(pdfPage: number): BookExcerpt | null {
    if (!manifest) return null;
    return makeExcerpt(manifest, pdfPage, textPages.get(pdfPage) ?? '');
  }

  /**
   * 教材依据（问一问每次提问现取）：
   *   1. 学生正在看的页：面板开着取当前页；刚点过「问这一页」取接力页（用一次）；
   *   2. 问题里点了知识点名（「基本不等式为什么…」）→ kp-map 定义页；
   *   3. 否则用当前题目的知识点（hints）兜一个定义页；
   *   4. 再用全文检索补到最多 2 页（已在上下文里的页排除）。
   * 已有知识点/当前页时，检索只用问题本身（不拿题面兜底），泛问题就不会塞无关页。
   */
  async function contextFor(query: string, fallbackQuery = '', hints: string[] = []): Promise<BookChatContext | null> {
    await whenReady();
    if (!manifest) return null;
    // 闭包里 TS 不再保留 manifest 的非空收窄，先存一份
    const mf = manifest;
    await ensureTextIndex();

    const focusPdf = !root.hidden && currentPdf > 0 ? currentPdf : chatPinPdf;
    chatPinPdf = null;
    const current = focusPdf ? excerptAt(focusPdf) : null;
    const pages: BookExcerpt[] = [];
    const exclude: number[] = current ? [current.pdfPage] : [];

    // 「这页讲了什么」这类问题：只带当前页，不拿"这页/内容/什么"去全书乱搜
    const aboutThisPage = /这(?:一)?页|本页|当前页/.test(query);
    const addKp = (name: string): boolean => {
      if (!kpIndex || pages.length >= 2) return false;
      const item = lookupKp(kpIndex, name);
      const hit = item ? resolveKpHit(mf, item) : null;
      const ex = hit ? excerptAt(hit.pdfPage) : null;
      if (!ex || exclude.includes(ex.pdfPage)) return false;
      pages.push(ex);
      exclude.push(ex.pdfPage);
      return true;
    };

    if (query.trim()) addKp(query);
    if (pages.length === 0) {
      for (const name of hints) {
        if (addKp(name)) break;
      }
    }
    if (bookIndex && pages.length < 2 && !(aboutThisPage && current)) {
      pages.push(
        ...findExcerpts({
          index: bookIndex,
          manifest: mf,
          sections: sectionSpans(),
          textOf: (pdf) => textPages.get(pdf) ?? '',
          query,
          // 已经有知识点/当前页垫底时不再用题面兜底：泛问题搜索本就不可信，别塞无关页
          fallbackQuery: pages.length === 0 ? fallbackQuery : '',
          exclude,
          limit: 2 - pages.length,
        }),
      );
    }
    if (!current && pages.length === 0) return null;
    return current ? { pages, current } : { pages };
  }

  // ---------------- 打开 / 关闭 ----------------
  function open(pdfPage?: number, query?: string): void {
    chatPinPdf = null;
    const wasHidden = root.hidden;
    root.hidden = false;
    document.body.classList.add('book-open');
    if (query !== undefined && query !== null) {
      searchEl.value = query;
      if (query.trim() && manifest) void runSearch();
    }
    if (!manifest) {
      // 还在加载目录：init 完成后会自动 showPage
      if (loadError) showStageError(loadError);
      return;
    }
    if (pdfPage && Number.isFinite(pdfPage)) {
      showPage(pdfPage);
    } else if (wasHidden || !currentPdf) {
      showPage(lastPdf);
    }
    if (!tocBuilt) buildToc();
  }

  function close(): void {
    if (root.hidden) return;
    root.hidden = true;
    document.body.classList.remove('book-open');
    searchSeq++;
    opts.onClose?.();
  }

  // ---------------- 事件 ----------------
  q<HTMLButtonElement>('#bk-close').addEventListener('click', close);
  askBtn.addEventListener('click', () => {
    if (!manifest || !currentPdf) return;
    const printed = printedPageOf(manifest, currentPdf);
    if (printed < 1) return;
    chatPinPdf = currentPdf;
    opts.onAskPage?.(printed);
  });
  root.addEventListener('mousedown', (ev) => {
    if (ev.target === root) close();
  });
  searchBtn.addEventListener('click', () => void runSearch());
  searchEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void runSearch();
    }
  });
  searchEl.addEventListener('input', () => {
    if (!searchEl.value.trim()) showToc();
  });
  tocBtn.addEventListener('click', () => {
    searchEl.value = '';
    showToc();
  });
  prevBtn.addEventListener('click', () => showPage(currentPdf - 1, !resultsEl.hidden));
  nextBtn.addEventListener('click', () => showPage(currentPdf + 1, !resultsEl.hidden));
  pageInput.addEventListener('change', () => {
    const v = Number(pageInput.value);
    if (!manifest || !Number.isFinite(v)) return;
    const printed = Math.max(1, Math.min(lastPrinted(), Math.round(v)));
    showPage(pdfPageOf(manifest, printed), !resultsEl.hidden);
  });
  zoomInBtn.addEventListener('click', () => setZoom(zoom * ZOOM_STEP));
  zoomOutBtn.addEventListener('click', () => setZoom(zoom / ZOOM_STEP));
  zoomFitBtn.addEventListener('click', () => {
    zoom = 1;
    applyZoom();
  });
  stageEl.addEventListener(
    'wheel',
    (ev) => {
      if (!ev.ctrlKey) return;
      ev.preventDefault();
      setZoom(zoom * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    },
    { passive: false },
  );
  // 目录与搜索结果共用一个委托
  root.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-pdf]');
    if (!t) return;
    if (t.classList.contains('bk-sec') || t.classList.contains('bk-ch-title') || t.classList.contains('bk-hit')) {
      showPage(Number(t.dataset.pdf), t.classList.contains('bk-hit'));
    }
  });

  window.addEventListener('keydown', (ev) => {
    if (root.hidden) return;
    const t = ev.target as HTMLElement | null;
    const tag = t?.tagName ?? '';
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!t?.isContentEditable;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
      return;
    }
    if (typing) return;
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      if (currentPdf > 1) showPage(currentPdf - 1, !resultsEl.hidden);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      if (manifest && currentPdf < manifest.pages) showPage(currentPdf + 1, !resultsEl.hidden);
    } else if (ev.key === '+' || ev.key === '=') {
      setZoom(zoom * ZOOM_STEP);
    } else if (ev.key === '-') {
      setZoom(zoom / ZOOM_STEP);
    }
  });

  // 面板尺寸变化：缩放后的图片宽度要跟着重算
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (!root.hidden && zoom > 1) applyZoom();
    });
    ro.observe(stageEl);
  }

  hintEl.textContent = '整页查看 · ← → 翻页 · Ctrl+滚轮缩放 · Esc 关闭';

  void init();

  // ---------------- 对外接口 ----------------
  function lookup(name: string): TextbookHit | null {
    if (!manifest || !kpIndex) return null;
    const item = lookupKp(kpIndex, name);
    if (!item) return null;
    return resolveKpHit(manifest, item);
  }

  return {
    open,
    close,
    toggle: () => (root.hidden ? open() : close()),
    isOpen: () => !root.hidden,
    search(query: string) {
      searchEl.value = query;
      open(undefined, query);
    },
    lookup,
    openPoint(name: string): boolean {
      const hit = lookup(name);
      if (!hit) return false;
      open(hit.pdfPage);
      return true;
    },
    openPrinted(printedPage: number): boolean {
      if (!manifest) return false;
      const p = Math.round(printedPage);
      if (!Number.isFinite(p) || p < 1 || p > lastPrinted()) return false;
      open(pdfPageOf(manifest, p));
      return true;
    },
    contextFor,
    isReady: () => ready,
    onReady(cb: () => void) {
      if (ready) queueMicrotask(cb);
      else readyCbs.push(cb);
    },
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
