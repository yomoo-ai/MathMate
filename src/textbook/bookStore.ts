/**
 * bookStore.ts —— 教材资源读取
 *
 * 教材图片与索引是独立静态资源（站点 /textbook/ 目录），不参与 Vite 打包：
 *   /textbook/rjb-a-bx1/manifest.json   册信息 + 章节目录（书页 + PDF 页）
 *   /textbook/rjb-a-bx1/kp-map.json     知识点 → 页码
 *   /textbook/rjb-a-bx1/pages/pNNN.jpg  整页图
 *   /textbook/rjb-a-bx1/text/chN.json   每章 OCR 文字（搜索用）
 *
 * 页码约定：PDF 文件里的页序（1 起）与书上印的页码差一个固定偏移 pageOffset。
 * 导航、图片、OCR 文本一律用 pdfPage；界面显示和 kp-map 用书上印的页码。
 */

export interface BookSection {
  id: string;
  title: string;
  /** 书页脚上的页码 */
  page: number;
  /** PDF 页序（1 起），= page + pageOffset */
  pdfPage: number;
}

export interface BookChapter {
  no: number;
  title: string;
  page: number;
  pdfPage: number;
  sections: BookSection[];
  /** 本章 OCR 覆盖的 PDF 页范围（含两端） */
  textFrom: number;
  textTo: number;
}

export interface BookManifest {
  id: string;
  title: string;
  short: string;
  publisher?: string;
  edition?: string;
  /** PDF 总页数 */
  pages: number;
  /** PDF 页 − 书页 = pageOffset */
  pageOffset: number;
  firstPdfPage: number;
  lastPdfPage: number;
  chapters: BookChapter[];
}

export interface KpMapItem {
  kp: string;
  aliases?: string[];
  section?: string;
  page: number;
}

export interface KpMap {
  book: string;
  items: KpMapItem[];
}

export interface ChapterText {
  chapter: number;
  /** key 是 PDF 页序（字符串），value 是该页 OCR 文字 */
  pages: Record<string, string>;
}

export interface SectionHit {
  chapter: BookChapter;
  section: BookSection;
}

export const BOOK_ID = 'rjb-a-bx1';
export const BOOK_BASE = `/textbook/${BOOK_ID}`;

/** 教材资源目录（由 vite.config.ts 的中间件在开发时映射到 /textbook） */
export function bookBase(id: string = BOOK_ID): string {
  return `/textbook/${id}`;
}

export function pageImageUrl(base: string, pdfPage: number): string {
  return `${base}/pages/p${String(pdfPage).padStart(3, '0')}.jpg`;
}

export function chapterTextUrl(base: string, chapterNo: number): string {
  return `${base}/text/ch${chapterNo}.json`;
}

/** PDF 页 → 书上印的页码（可能 ≤0：封面、目录等前置页） */
export function printedPageOf(manifest: BookManifest, pdfPage: number): number {
  return pdfPage - manifest.pageOffset;
}

/** 书上印的页码 → PDF 页 */
export function pdfPageOf(manifest: BookManifest, printedPage: number): number {
  return printedPage + manifest.pageOffset;
}

/** 当前 PDF 页落在哪一章哪一节（按节起始页判断；找不到返回 null） */
export function sectionAt(manifest: BookManifest, pdfPage: number): SectionHit | null {
  const printed = printedPageOf(manifest, pdfPage);
  if (printed < 1) return null;
  let best: SectionHit | null = null;
  for (const chapter of manifest.chapters) {
    if (printed < chapter.page) continue;
    for (const section of chapter.sections) {
      if (printed >= section.page && (!best || section.page >= best.section.page)) {
        best = { chapter, section };
      }
    }
  }
  return best;
}

export function findSection(manifest: BookManifest, sectionId: string): SectionHit | null {
  for (const chapter of manifest.chapters) {
    for (const section of chapter.sections) {
      if (section.id === sectionId) return { chapter, section };
    }
  }
  return null;
}

/** 简单校验 manifest，损坏时给出可读错误而不是后面满屏 undefined */
export function validateManifest(raw: unknown): { manifest: BookManifest | null; error: string } {
  if (!raw || typeof raw !== 'object') return { manifest: null, error: 'manifest.json 格式不对' };
  const m = raw as Partial<BookManifest>;
  if (typeof m.pages !== 'number' || !(m.pages > 0)) {
    return { manifest: null, error: 'manifest.json 缺少 pages' };
  }
  if (typeof m.pageOffset !== 'number' || !Array.isArray(m.chapters)) {
    return { manifest: null, error: 'manifest.json 缺少 pageOffset / chapters' };
  }
  const chapters: BookChapter[] = [];
  for (const ch of m.chapters) {
    if (!ch || typeof ch.no !== 'number' || !Array.isArray(ch.sections)) {
      return { manifest: null, error: 'manifest.json 章节数据不完整' };
    }
    const sections: BookSection[] = [];
    for (const s of ch.sections) {
      if (!s || typeof s.id !== 'string' || typeof s.page !== 'number') {
        return { manifest: null, error: `manifest.json 第 ${ch.no} 章节数据不完整` };
      }
      sections.push({ ...s, pdfPage: s.page + m.pageOffset });
    }
    chapters.push({
      ...ch,
      pdfPage: ch.page + m.pageOffset,
      sections,
      textFrom: typeof ch.textFrom === 'number' ? ch.textFrom : ch.page + m.pageOffset,
      textTo: typeof ch.textTo === 'number' ? ch.textTo : ch.page + m.pageOffset,
    });
  }
  return {
    manifest: {
      id: String(m.id ?? BOOK_ID),
      title: String(m.title ?? '教材'),
      short: String(m.short ?? m.title ?? '教材'),
      publisher: m.publisher,
      edition: m.edition,
      pages: m.pages,
      pageOffset: m.pageOffset,
      firstPdfPage: typeof m.firstPdfPage === 'number' ? m.firstPdfPage : m.pageOffset + 1,
      lastPdfPage: typeof m.lastPdfPage === 'number' ? m.lastPdfPage : m.pages,
      chapters,
    },
    error: '',
  };
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`教材资源加载失败（${res.status}）：${url}`);
  return (await res.json()) as T;
}

export async function loadManifest(base: string = BOOK_BASE): Promise<BookManifest> {
  const raw = await fetchJson<unknown>(`${base}/manifest.json`);
  const { manifest, error } = validateManifest(raw);
  if (!manifest) throw new Error(error);
  return manifest;
}

export async function loadKpMap(base: string = BOOK_BASE): Promise<KpMap> {
  const raw = await fetchJson<KpMap>(`${base}/kp-map.json`);
  if (!raw || !Array.isArray(raw.items)) throw new Error('kp-map.json 格式不对');
  return raw;
}

export async function loadChapterText(base: string, chapterNo: number): Promise<ChapterText> {
  const raw = await fetchJson<ChapterText>(chapterTextUrl(base, chapterNo));
  const pages: Record<string, string> = {};
  if (raw && typeof raw === 'object' && raw.pages && typeof raw.pages === 'object') {
    for (const [k, v] of Object.entries(raw.pages)) {
      if (typeof v === 'string' && v.trim()) pages[k] = v;
    }
  }
  return { chapter: chapterNo, pages };
}
