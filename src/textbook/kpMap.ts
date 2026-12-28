/**
 * kpMap.ts —— 知识点 → 教材页码
 *
 * 自动定位的第一张网：题目知识点（知识面板产出）与 kp-map.json 做归一化匹配。
 * 归一化复用知识图谱的 kgKey（全角转半角、去空白、去「的地得」、去括号内容），
 * 这样模型写成「勾股定理（毕达哥拉斯定理）」也能对上「勾股定理」。
 */

import { kgKey } from '../llm/kgStore';
import {
  findSection,
  pdfPageOf,
  printedPageOf,
  sectionAt,
  type BookManifest,
  type KpMap,
  type KpMapItem,
} from './bookStore';

export interface TextbookHit {
  /** 书页脚上的页码 */
  page: number;
  /** PDF 页序（查看器用） */
  pdfPage: number;
  sectionId: string;
  sectionTitle: string;
  chapterTitle: string;
}

export interface KpIndex {
  /** 归一化 key → 条目 */
  exact: Map<string, KpMapItem>;
  /** 长 key 优先，做包含匹配用 */
  keys: Array<{ key: string; item: KpMapItem }>;
}

export function buildKpIndex(map: KpMap): KpIndex {
  const exact = new Map<string, KpMapItem>();
  const keys: Array<{ key: string; item: KpMapItem }> = [];
  for (const item of map.items ?? []) {
    if (!item || typeof item.kp !== 'string' || typeof item.page !== 'number') continue;
    const names = [item.kp, ...(item.aliases ?? [])];
    for (const n of names) {
      if (typeof n !== 'string' || !n.trim()) continue;
      const key = kgKey(n);
      if (!key || exact.has(key)) continue;
      exact.set(key, item);
      keys.push({ key, item });
    }
  }
  keys.sort((a, b) => b.key.length - a.key.length);
  return { exact, keys };
}

/** 查一个知识点：先精确（含别名），再做包含匹配（长 key 优先，避免「函数」命中一切） */
export function lookupKp(index: KpIndex, name: string): KpMapItem | null {
  const key = kgKey(name);
  if (!key) return null;
  const hit = index.exact.get(key);
  if (hit) return hit;
  if (key.length < 4) return null;
  for (const { key: k, item } of index.keys) {
    if (k.length < 4) continue;
    if (key.includes(k)) return item;
  }
  return null;
}

/** 把 kp-map 条目解析成可跳转的定位（页码越界或章节对不上返回 null） */
export function resolveKpHit(
  manifest: BookManifest,
  item: KpMapItem,
  sectionId?: string,
): TextbookHit | null {
  const page = item.page;
  const pdfPage = pdfPageOf(manifest, page);
  if (page < 1 || pdfPage > manifest.pages) return null;
  const sid = sectionId ?? item.section;
  let sec = sid ? findSection(manifest, sid) : null;
  if (!sec) sec = sectionAt(manifest, pdfPage);
  if (!sec) return null;
  return {
    page,
    pdfPage,
    sectionId: sec.section.id,
    sectionTitle: sec.section.title,
    chapterTitle: sec.chapter.title,
  };
}

/** 一次查多个知识点，按页码去重，保持顺序 */
export function lookupPoints(
  manifest: BookManifest,
  index: KpIndex,
  names: string[],
): TextbookHit[] {
  const out: TextbookHit[] = [];
  const seen = new Set<number>();
  for (const name of names) {
    const item = lookupKp(index, name);
    if (!item) continue;
    const hit = resolveKpHit(manifest, item);
    if (!hit || seen.has(hit.page)) continue;
    seen.add(hit.page);
    out.push(hit);
  }
  return out;
}

/** 测试用：书页范围（可用于校验映射表没有写到书外） */
export function lastPrintedPage(manifest: BookManifest): number {
  return printedPageOf(manifest, manifest.lastPdfPage);
}
