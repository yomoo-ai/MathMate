/**
 * kgLayout.ts —— 知识点图谱的纯规则（不碰 DOM，方便回归测试）
 *
 * 图谱降噪后的三条规则都在这里：
 *   1. 节点按章节分团：每个章节一个团，团摆在大椭圆上，团内节点围成小圈；
 *   2. 全景只画「共现 ≥ 阈值题」的强边（默认 2），其余弱边悬停/聚焦时才出现；
 *   3. 点一个节点 → 收拢成星图：只留它和共现最强的若干邻居。
 */

export interface Pt {
  x: number;
  y: number;
}

/**
 * 章节团中心：按传入顺序把章节摆在一个椭圆上。
 * 1 个团放正中，2 个团左右排开，3 个及以上绕圈。
 * 尺寸按 936×520 左右画布调过：团中心最多到 x≈±300、y≈±118，
 * 加上团内小圈和文字也不会出画布。
 */
export function clusterCenters(chapters: string[]): Record<string, Pt> {
  const out: Record<string, Pt> = {};
  const n = chapters.length;
  if (n === 0) return out;
  if (n === 1) {
    out[chapters[0]] = { x: 0, y: 0 };
    return out;
  }
  if (n === 2) {
    out[chapters[0]] = { x: -185, y: 0 };
    out[chapters[1]] = { x: 185, y: 0 };
    return out;
  }
  const rx = 240 + Math.min(60, Math.max(0, n - 4) * 15);
  const ry = 100 + Math.min(18, Math.max(0, n - 4) * 4);
  chapters.forEach((c, i) => {
    const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
    out[c] = { x: Math.cos(a) * rx, y: Math.sin(a) * ry };
  });
  return out;
}

/**
 * 团内第 i 个点（共 n 个）相对团中心的偏移：围成一个压扁的小圈。
 * 纯确定性；n=1 时就在团中心。
 */
export function clusterSlot(i: number, n: number): Pt {
  if (n <= 1) return { x: 0, y: 0 };
  // 半径随人数长大：7 个点时圈周长约 550，相邻点间距 ~78，名字放得下不互压
  const rx = 48 + n * 5.6;
  const ry = rx * 0.58;
  const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
  return { x: Math.cos(a) * rx, y: Math.sin(a) * ry };
}

/** 全景默认显示哪些边：共现题数 ≥ 阈值的强边（阈值 ≤1 等于全部） */
export function strongEdges<T extends { count: number }>(edges: T[], th: number): T[] {
  return th <= 1 ? edges.slice() : edges.filter((e) => e.count >= th);
}

export interface StarLeaf {
  other: string;
  count: number;
}

/**
 * 聚焦星图的邻居：所有与中心节点共现过的知识点，按共现次数从高到低，最多 max 个。
 * 次数相同按 key 排，保证结果稳定（重绘不换位置）。
 */
export function starNeighbors<T extends { a: string; b: string; count: number }>(
  edges: T[],
  center: string,
  max = 9,
): StarLeaf[] {
  return edges
    .filter((e) => e.a === center || e.b === center)
    .map((e) => ({ other: e.a === center ? e.b : e.a, count: e.count }))
    .sort((x, y) => y.count - x.count || (x.other < y.other ? -1 : x.other > y.other ? 1 : 0))
    .slice(0, max);
}
