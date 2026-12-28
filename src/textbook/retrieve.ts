/**
 * retrieve.ts —— 问一问的「教材依据」检索（纯函数，便于回归）
 *
 * 和教材面板的搜索共用同一套倒排索引与节名加权，只是出口不同：
 *   面板搜索 → 给用户翻页；
 *   这里检索 → 给模型 1~2 页 OCR 原文，用来带出处地回答。
 *
 * 只取正文页（书 p.1 起）：封面、目录等前置页没有节归属，不能拿来当"教材出处"。
 */

import { printedPageOf, sectionAt, type BookManifest } from './bookStore';
import {
  queryTerms,
  rerankBySection,
  searchBook,
  type BookIndex,
  type SearchHit,
  type SectionSpan,
} from './search';

export interface BookExcerpt {
  /** 书上印的页码（界面、提示词、联动指令都用它） */
  page: number;
  /** PDF 页序（打开查看器用） */
  pdfPage: number;
  sectionId: string;
  sectionTitle: string;
  chapterTitle: string;
  /** 命中片段（可选，检索命中时带来） */
  snippet: string;
  /** 该页 OCR 全文 */
  text: string;
}

/** 问一问的教材上下文：检索到的相关页 + 学生正在看 / 刚点「问这一页」的那一页 */
export interface BookChatContext {
  pages: BookExcerpt[];
  current?: BookExcerpt;
}

export function makeExcerpt(
  manifest: BookManifest,
  pdfPage: number,
  text: string,
  snippet = '',
): BookExcerpt | null {
  const body = (text ?? '').trim();
  if (!body) return null;
  const page = printedPageOf(manifest, pdfPage);
  if (page < 1) return null; // 封面、目录等前置页不进教材依据
  const sec = sectionAt(manifest, pdfPage);
  return {
    page,
    pdfPage,
    sectionId: sec?.section.id ?? '',
    sectionTitle: sec?.section.title ?? '',
    chapterTitle: sec?.chapter.title ?? '',
    snippet,
    text: body,
  };
}

export interface FindExcerptsOpts {
  index: BookIndex;
  manifest: BookManifest;
  sections: SectionSpan[];
  textOf: (pdfPage: number) => string;
  /** 学生的问题（首选检索词） */
  query: string;
  /** 问题太泛（「这一步为什么」）时的兜底检索词，一般传题面 */
  fallbackQuery?: string;
  /** 已经在上下文里的 PDF 页（当前页 / 知识点命中页），不要重复 */
  exclude?: number[];
  limit?: number;
}

/**
 * 检索结果是否足够可信。
 * 实测：真相关问题覆盖率 ≥0.5 或高分（>10）；「为什么折后依然垂直」（必修一没有立体几何）
 * 这类覆盖不到的，最高分只有 6 分左右。分数不够时宁可不出教材依据，也别塞无关页当出处。
 */
export function isConfidentHit(top: SearchHit | undefined, query: string): boolean {
  if (!top) return false;
  const terms = Math.max(1, queryTerms(query).length);
  const cov = top.matched.length / terms;
  return (cov >= 0.6 && top.score >= 5) || (cov >= 0.5 && top.score >= 7) || (cov >= 0.35 && top.score >= 10);
}

/**
 * 问题检索 vs 题面兜底：
 * 问题像「这一步为什么要这么做」时，词太少、命中的是"这一""一步"这类泛词，可信度不够；
 * 这时退回按题面检索。两边都不可信就返回空——不要硬凑。
 */
function pickHits(opts: FindExcerptsOpts): SearchHit[] {
  const run = (q: string): SearchHit[] => {
    const raw = searchBook(opts.index, q, 60);
    return rerankBySection(raw, q, opts.sections);
  };
  const q = opts.query.trim();
  const fb = (opts.fallbackQuery ?? '').trim();
  const qh = q ? run(q) : [];
  if (isConfidentHit(qh[0], q)) return qh;
  if (!fb || fb === q) return [];
  const fh = run(fb);
  return isConfidentHit(fh[0], fb) ? fh : [];
}

export function findExcerpts(opts: FindExcerptsOpts): BookExcerpt[] {
  const limit = Math.max(1, opts.limit ?? 2);
  const hits = pickHits(opts);
  const seen = new Set<number>(opts.exclude ?? []);
  const out: BookExcerpt[] = [];
  for (const h of hits) {
    if (seen.has(h.pdfPage)) continue;
    const ex = makeExcerpt(opts.manifest, h.pdfPage, opts.textOf(h.pdfPage), h.snippet);
    if (!ex) continue;
    seen.add(h.pdfPage);
    out.push(ex);
    if (out.length >= limit) break;
  }
  return out;
}

/** 提示词里每页最多放多少字：一页 OCR 有两三千字，截断后只留最前面的一段 */
export function clipExcerpt(text: string, max = 1200): string {
  const s = (text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}
