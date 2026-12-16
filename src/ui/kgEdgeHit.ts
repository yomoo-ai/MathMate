/**
 * kgEdgeHit.ts —— 知识图谱边的命中测试（纯函数，方便回归直接测）
 *
 * 画布上边是线段，点击命中的判定是「点到线段的距离 ≤ 阈值」。
 * 两条边重叠/交叉时不能随便挑一条：先取最近，距离差不多时取共现次数更高的
 * （更强的那条关联更可能是用户想看的）。
 */

export interface HitSegment<T> {
  edge: T;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 点到线段的距离（屏幕像素） */
export function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  // 投影参数夹到 [0,1]，落在端点外就取端点距离
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * 在一组边里挑出被点中的那条。
 * @param threshold 命中的最大距离（像素）
 */
export function pickEdgeHit<T extends { count: number }>(
  segs: Array<HitSegment<T>>,
  px: number,
  py: number,
  threshold: number,
): T | null {
  let best: T | null = null;
  let bestD = threshold;
  for (const s of segs) {
    if (s.x1 === s.x2 && s.y1 === s.y2) continue;
    const d = distToSegment(px, py, s.x1, s.y1, s.x2, s.y2);
    if (d > threshold) continue;
    if (best === null || d < bestD - 0.5) {
      best = s.edge;
      bestD = d;
    } else if (Math.abs(d - bestD) <= 0.5 && s.edge.count > best.count) {
      // 距离几乎一样（重叠/交叉）：取共现次数更高的
      best = s.edge;
      bestD = Math.min(bestD, d);
    }
  }
  return best;
}
