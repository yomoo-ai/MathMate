/**
 * search.ts —— 教材文字检索（纯前端、无依赖）
 *
 * 中文不分词，用「二元字切分」建倒排：把连续汉字切成两两相邻的字对
 * （"充分条件" → 充分 / 分条 / 条件），数字和字母按词保留。
 * 对 OCR 文字里的错字、缺标点容忍度较好，也不用引第三方全文检索库。
 *
 * 打分：命中词的 idf × 词频（次线性），再乘一个覆盖率系数——
 * 粘贴一整道题时，能覆盖更多题面字对的页排在前面。
 */

export interface SearchDoc {
  /** PDF 页序 */
  pdfPage: number;
  text: string;
}

export interface SearchHit {
  pdfPage: number;
  score: number;
  /** 命中的检索词（去重后最多 8 个，按权重排序） */
  matched: string[];
  /** 命中最多的一行原文，界面直接展示 */
  snippet: string;
}

export interface BookIndex {
  docs: number;
  /** 词 → 该词在每个页出现的次数 */
  postings: Map<string, Array<{ pdfPage: number; tf: number }>>;
  /** 页 → 归一化后的全文（做片段用原文） */
  pages: Map<number, { raw: string; norm: string }>;
}

const CJK = /[\u3400-\u9fff]/;

/** 全角转半角 + 小写，只留汉字、字母、数字 */
export function normalizeForIndex(text: string): string {
  let s = text.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  s = s.toLowerCase();
  let out = '';
  for (const ch of s) {
    if (CJK.test(ch) || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) out += ch;
  }
  return out;
}

/** 从归一化文本里取词：汉字二元组（单字成词时保留单字）+ 字母数字词（长度 ≥2 或纯数字） */
export function termsOf(norm: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (CJK.test(ch)) {
      let j = i;
      while (j < norm.length && CJK.test(norm[j])) j++;
      const run = norm.slice(i, j);
      if (run.length === 1) out.push(run);
      else for (let k = 0; k + 1 < run.length; k++) out.push(run.slice(k, k + 2));
      i = j;
    } else {
      let j = i;
      while (j < norm.length && !CJK.test(norm[j])) j++;
      const tok = norm.slice(i, j);
      if (tok.length >= 2 || /^\d+$/.test(tok)) out.push(tok);
      i = j;
    }
  }
  return out;
}

/** 查询串 → 去重后的检索词 */
export function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of termsOf(normalizeForIndex(query))) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function buildIndex(docs: SearchDoc[]): BookIndex {
  const postings = new Map<string, Array<{ pdfPage: number; tf: number }>>();
  const pages = new Map<number, { raw: string; norm: string }>();
  for (const d of docs) {
    const raw = typeof d.text === 'string' ? d.text : '';
    const norm = normalizeForIndex(raw);
    pages.set(d.pdfPage, { raw, norm });
    if (!norm) continue;
    const counts = new Map<string, number>();
    for (const t of termsOf(norm)) counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const [t, tf] of counts) {
      let arr = postings.get(t);
      if (!arr) {
        arr = [];
        postings.set(t, arr);
      }
      arr.push({ pdfPage: d.pdfPage, tf });
    }
  }
  return { docs: pages.size, postings, pages };
}

/** 从原文里挑出命中最多的一行做片段 */
export function makeSnippet(raw: string, terms: string[], maxLen = 50): string {
  const lines = raw
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 2);
  let best = '';
  let bestHit = 0;
  for (const line of lines) {
    const norm = normalizeForIndex(line);
    if (!norm) continue;
    let hit = 0;
    for (const t of terms) {
      if (t.length <= 2 ? norm.includes(t) : norm.includes(t)) hit += 1;
    }
    if (hit > bestHit) {
      bestHit = hit;
      best = line;
    }
  }
  if (!best) best = lines[0] ?? '';
  if (best.length <= maxLen) return best;
  // 尽量从中间截，保留信息量大的部分
  return `${best.slice(0, maxLen - 1)}…`;
}

export function searchBook(index: BookIndex, query: string, limit = 8): SearchHit[] {
  const terms = queryTerms(query);
  if (terms.length === 0 || index.docs === 0) return [];

  const raw = new Map<number, number>();
  const matchedCount = new Map<number, number>();
  const matchedTerms = new Map<number, string[]>();

  for (const t of terms) {
    const arr = index.postings.get(t);
    if (!arr || arr.length === 0) continue;
    const idf = Math.log(1 + index.docs / (1 + arr.length));
    for (const { pdfPage, tf } of arr) {
      raw.set(pdfPage, (raw.get(pdfPage) ?? 0) + idf * (1 + 0.25 * Math.min(tf, 4)));
      matchedCount.set(pdfPage, (matchedCount.get(pdfPage) ?? 0) + 1);
      let m = matchedTerms.get(pdfPage);
      if (!m) {
        m = [];
        matchedTerms.set(pdfPage, m);
      }
      m.push(t);
    }
  }

  const minMatched = terms.length >= 4 ? 2 : 1;
  const hits: SearchHit[] = [];
  for (const [pdfPage, base] of raw) {
    const mc = matchedCount.get(pdfPage) ?? 0;
    if (mc < minMatched) continue;
    const coverage = mc / terms.length;
    const score = base * (0.35 + 0.65 * coverage);
    const page = index.pages.get(pdfPage);
    const mt = matchedTerms.get(pdfPage) ?? [];
    hits.push({
      pdfPage,
      score,
      matched: mt.slice(0, 8),
      snippet: makeSnippet(page?.raw ?? '', mt),
    });
  }
  hits.sort((a, b) => b.score - a.score || a.pdfPage - b.pdfPage);
  return hits.slice(0, limit);
}

/** 目录里的一节，from/to 是它覆盖的 PDF 页（含两端） */
export interface SectionSpan {
  id: string;
  title: string;
  from: number;
  to: number;
}

/**
 * 节标题加权：题面或关键词里直接点了某节的名字（如「诱导公式」「基本不等式」）时，
 * 把这一节里的命中页排到最前面。
 *
 * 为什么光靠词频不行：「诱导公式」在 5.7 的应用题里被反复引用，词频高过 5.3 的定义页；
 * 但学生问的是这个概念在哪——定义它的那一节才是答案。
 * 只用节标题做信号（不引模型、不加权权重），没有命中节标题时原样返回。
 */
export function rerankBySection(hits: SearchHit[], query: string, sections: SectionSpan[]): SearchHit[] {
  const q = normalizeForIndex(query);
  if (!q || q.length < 3 || hits.length <= 1) return hits;
  let best: SectionSpan | null = null;
  let bestLen = 0;
  for (const s of sections) {
    const t = normalizeForIndex(s.title);
    if (t.length < 3) continue;
    if (!q.includes(t) && !t.includes(q)) continue;
    if (t.length > bestLen) {
      best = s;
      bestLen = t.length;
    }
  }
  if (!best) return hits;
  const inside: SearchHit[] = [];
  const outside: SearchHit[] = [];
  for (const h of hits) {
    if (h.pdfPage >= best.from && h.pdfPage <= best.to) inside.push(h);
    else outside.push(h);
  }
  // 这一节里根本没有检索命中（比如只沾了节名的字）：不要凭空塞进来，保持原排序
  if (inside.length === 0) return hits;

  // 查询词就是节名（「诱导公式」= 5.3 诱导公式）：节里公式最密的例题页词频可能更高，
  // 但学生要的是概念的出处 —— 把节起始页提到最前
  let ordered = inside;
  if (normalizeForIndex(best.title) === q) {
    const startIdx = inside.findIndex((h) => h.pdfPage === best!.from);
    if (startIdx > 0) {
      ordered = [inside[startIdx], ...inside.slice(0, startIdx), ...inside.slice(startIdx + 1)];
    }
  }
  return [...ordered, ...outside];
}
