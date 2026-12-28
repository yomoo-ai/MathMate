/**
 * knowledgeGraph.ts —— 知识点图谱（视图层）
 *
 * 数据在 llm/kgStore.ts，这里只负责「怎么把它画出来、怎么点」。
 *
 * 为什么自己写力导向，不引 d3：整个项目没有任何运行时依赖，
 * 为了一个图引 30KB 起步的 d3 不划算。这里需要的物理只有三条——
 * 节点互斥、有边相连的互相吸引、全体轻微向中心聚拢——一百行代码够了。
 *
 * 布局上三个刻意的取舍：
 *   1. **节点位置记在模块级缓存里**：关掉面板再打开，图不会跳成另一个样子。
 *      重新布局会让人怀疑"是不是数据变了"。
 *   2. **只给重要的节点画文字**（出现 ≥2 题或缩放足够大）。几百个节点全画
 *      标签就是一团糊，反而看不清关系。
 *   3. **点击节点出详情，而不是 hover 出 tooltip**。触屏设备没有 hover，
 *      而且详情里要放"相关题目"这种可点的东西。
 */

import {
  loadKg,
  recordKnowledge,
  removeKgNode,
  clearKg,
  kgStats,
  problemKey,
  getEdge,
  setEdgeNote,
  type KgData,
  type KgEdge,
} from '../llm/kgStore';
import { requestEdgeRelation } from '../llm/kgRelation';
import { pickEdgeHit, type HitSegment } from './kgEdgeHit';
import { clusterCenters, clusterSlot, starNeighbors, strongEdges } from './kgLayout';
import { CHAPTERS } from '../llm/chapters';
import { requestKnowledge } from '../llm/knowledge';
import { buildFactSheet } from '../llm/factSheet';
import { hasLlmKey } from '../llm/stub';
import { parseScene } from '../protocol/parser';
import { parseScene3D } from '../protocol/parser3d';
import { defaultsOf } from '../protocol/params';
import type { Scene } from '../protocol/scene';
import type { Scene3D } from '../protocol/scene3d';
import { loadEntries } from './notebook';
import { renderMathText, escapeHtml } from './mathText';

// ---------------------------------------------------------------
// 配色：按章节分色，未分类走灰
// ---------------------------------------------------------------
const CHAPTER_COLORS = [
  '#4f6ef7', // 蓝
  '#e8833a', // 橙
  '#2fa36b', // 绿
  '#b45bd4', // 紫
  '#d94b4b', // 红
  '#2f9fb5', // 青
  '#8a7bd8', // 靛
];
const NO_CHAPTER_COLOR = '#98a2b3';

function colorOf(chapter: string): string {
  const i = CHAPTERS.indexOf(chapter as (typeof CHAPTERS)[number]);
  return i >= 0 ? CHAPTER_COLORS[i % CHAPTER_COLORS.length] : NO_CHAPTER_COLOR;
}

// ---------------------------------------------------------------
// 布局：按章节分团 + 位置缓存
// ---------------------------------------------------------------
interface SimNode {
  key: string;
  name: string;
  count: number;
  chapter: string;
  x: number;
  y: number;
  r: number;
}

interface SimEdge {
  a: number;
  b: number;
  count: number;
}

/** 位置缓存：跨开关面板保留布局；拖拽过的位置也记在这里（只活在本页内存里） */
const posCache = new Map<string, { x: number; y: number }>();
/** 上次全量分团时的章节集合签名：章节变了（新出现一门章节）才重新分团 */
let layoutSig = '';

function nodeRadius(count: number): number {
  return 4 + Math.min(11, Math.log2(count + 1) * 3.2);
}

function buildSim(data: KgData): { nodes: SimNode[]; edges: SimEdge[] } {
  const idx = new Map<string, number>();
  const nodes: SimNode[] = data.nodes.map((n, i) => {
    idx.set(n.key, i);
    const cached = posCache.get(n.key);
    return {
      key: n.key,
      name: n.name,
      count: n.count,
      chapter: n.chapter,
      x: cached?.x ?? 0,
      y: cached?.y ?? 0,
      r: nodeRadius(n.count),
    };
  });
  const edges: SimEdge[] = [];
  for (const e of data.edges) {
    const a = idx.get(e.a);
    const b = idx.get(e.b);
    if (a === undefined || b === undefined || a === b) continue;
    edges.push({ a, b, count: e.count });
  }
  return { nodes, edges };
}

// ---------------------------------------------------------------
// 控制器
// ---------------------------------------------------------------

export interface KnowledgeGraphController {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  /** 有新知识点写入后调用（重读数据并重绘） */
  refresh(): void;
  /** 记录一条知识点（外部调用入口，统一在这里做，避免多处直接写存储） */
  record(args: {
    prompt: string;
    title: string;
    chapter?: string;
    entryId?: string;
    points: Array<{ name: string; formula?: string; use?: string; pitfall?: string }>;
  }): void;
  moveTo(host: HTMLElement): void;
  moveBack(): void;
}

export function mountKnowledgeGraph(
  root: HTMLElement,
  handlers: {
    /** 点相关题目：按题本 id 打开 */
    onOpenProblem(entryId: string): void;
  },
): KnowledgeGraphController {
  const canvas = root.querySelector<HTMLCanvasElement>('#kg-canvas')!;
  const ctx = canvas.getContext('2d')!;
  const detailEl = root.querySelector<HTMLElement>('#kg-detail')!;
  const countEl = root.querySelector<HTMLElement>('#kg-count')!;
  const searchEl = root.querySelector<HTMLInputElement>('#kg-search')!;
  const scanEl = root.querySelector<HTMLElement>('#kg-scan')!;
  const scanText = root.querySelector<HTMLElement>('#kg-scan-text')!;
  const scanBar = root.querySelector<HTMLElement>('#kg-scan-bar') as HTMLElement;
  const legendEl = root.querySelector<HTMLElement>('#kg-legend')!;
  const thEl = root.querySelector<HTMLElement>('#kg-th')!;
  const modeEl = root.querySelector<HTMLElement>('#kg-mode')!;
  const modeTextEl = root.querySelector<HTMLElement>('#kg-mode-text')!;
  const home = root.parentElement;

  let data: KgData = loadKg();
  let nodes: SimNode[] = [];
  let edges: SimEdge[] = [];
  let selected: string | null = null;
  /** 选中的边（两端节点 key）——与 selected 节点互斥 */
  let selectedEdge: { a: string; b: string } | null = null;
  /** 边说明的异步状态 */
  let noteLoading = false;
  let noteError = '';
  /** 异步竞态令牌：快速切边/点空白后，旧请求的结果作废 */
  let noteToken = 0;
  /** 鼠标悬停的边（仅用于光标反馈） */
  let hoverEdge: SimEdge | null = null;
  /** 鼠标悬停的节点：悬停时亮出它的名字和全部关联边（弱节点靠这个看名字） */
  let hoverNode: SimNode | null = null;
  /** 按下鼠标时命中的候选边/节点：抬起时没拖动才算点击 */
  let pendingEdge: SimEdge | null = null;
  let clickNode: SimNode | null = null;
  let keyword = '';
  /** 全景显示的边阈值：共现 ≥ edgeTh 题（默认 2，弱边只在悬停/聚焦时出现） */
  let edgeTh = 2;
  /** 星图聚焦中心（非空 = 正在看它的邻居；null = 全景） */
  let focusKey: string | null = null;
  /** 星图进出/切换动画：from 记下起始坐标，逐帧插值到目标位置 */
  let anim: { t0: number; dur: number; from: Map<string, { x: number; y: number }> } | null = null;
  let scale = 1;
  let ox = 0;
  let oy = 0;
  let raf = 0;
  let running = false;
  /** 需要重绘（悬停、拖动、缩放等状态变化时置 true） */
  let dirty = true;
  /** 拖动状态 */
  let dragNode: SimNode | null = null;
  let dragCanvas: { x: number; y: number; ox: number; oy: number } | null = null;
  let moved = false;
  /** 用户平移/缩放过视图：之后打开面板不再自动居中，尊重他调好的视角 */
  let userMoved = false;
  /** 扫描补齐的中断标记 */
  let scanning = false;
  let scanStop = false;

  /** 星图半径：按 940×~450 的画布定，detail 展开后也不至于出画 */
  const STAR_RX = 236;
  const STAR_RY = 118;
  const STAR_MAX = 9;

  function resize(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 480;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /**
   * 把世界原点放到画布中心，并按当前模式的内容范围自动定缩放：
   * 全景铺满「章节团」的外接框，星图铺满星图半径；详情展开使画布变矮时也跟着缩，不会截掉内容。
   * 用户手动缩放/平移过（userMoved）就不再自动干预。
   */
  function centerView(): void {
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 480;
    let ex = 0;
    let ey = 0;
    if (focusKey) {
      ex = STAR_RX + 66;
      ey = STAR_RY + 40;
    } else {
      for (const n of nodes) {
        const p = posCache.get(n.key);
        if (p) {
          ex = Math.max(ex, Math.abs(p.x));
          ey = Math.max(ey, Math.abs(p.y));
        }
      }
      ex += 58; // 名字/标签的余量
      ey += 34;
    }
    const fit = Math.min((w / 2 - 10) / Math.max(1, ex), (h / 2 - 4) / Math.max(1, ey));
    scale = Math.max(0.55, Math.min(1.1, fit));
    ox = w / 2;
    oy = h / 2;
  }

  /** 这条 sim 边是不是当前选中的那条（按两端 key 比较，顺序无关） */
  function sameEdge(e: SimEdge, sel: { a: string; b: string } | null): boolean {
    if (!sel) return false;
    const ka = nodes[e.a]?.key;
    const kb = nodes[e.b]?.key;
    if (!ka || !kb) return false;
    return (ka === sel.a && kb === sel.b) || (ka === sel.b && kb === sel.a);
  }

  /** 当前聚焦点的邻居（按共现次数从高到低围成一圈，坐标是相对画布中心的星图坐标） */
  function focusLeaves(): Array<{ node: SimNode; count: number; x: number; y: number }> {
    if (!focusKey) return [];
    const keyed = edges.map((e) => ({ a: nodes[e.a]?.key ?? '', b: nodes[e.b]?.key ?? '', count: e.count }));
    const list = starNeighbors(keyed, focusKey, STAR_MAX);
    const n = list.length;
    const out: Array<{ node: SimNode; count: number; x: number; y: number }> = [];
    for (let k = 0; k < n; k++) {
      const it = list[k];
      const node = nodes.find((x) => x.key === it.other);
      if (!node) continue;
      const ang = -Math.PI / 2 + (k / Math.max(1, n)) * Math.PI * 2;
      out.push({ node, count: it.count, x: Math.cos(ang) * STAR_RX, y: Math.sin(ang) * STAR_RY });
    }
    return out;
  }

  /** 聚焦点一共有多少个邻居（星图最多只画 STAR_MAX 个） */
  function focusDegree(): number {
    if (!focusKey) return 0;
    let d = 0;
    for (const e of edges) {
      if (nodes[e.a]?.key === focusKey || nodes[e.b]?.key === focusKey) d += 1;
    }
    return d;
  }

  /** 节点当前该停在哪：星图模式取星图坐标，全景取缓存坐标 */
  function targetPos(n: SimNode): { x: number; y: number } {
    if (focusKey) {
      if (n.key === focusKey) return { x: 0, y: 0 };
      const leaf = focusLeaves().find((l) => l.node.key === n.key);
      if (leaf) return { x: leaf.x, y: leaf.y };
    }
    return posCache.get(n.key) ?? { x: n.x, y: n.y };
  }

  /** 记下起点，开始把给定节点挪到各自目标位置 */
  function startAnim(keys: string[], dur = 300): void {
    const from = new Map<string, { x: number; y: number }>();
    for (const k of keys) {
      const n = nodes.find((x) => x.key === k);
      if (n) from.set(k, { x: n.x, y: n.y });
    }
    anim = { t0: performance.now(), dur, from };
    dirty = true;
  }

  /** 逐帧推进动画：easeInOutQuad；只动「即将可见」的节点 */
  function stepAnim(now: number): void {
    if (!anim) return;
    const raw = Math.min(1, (now - anim.t0) / anim.dur);
    const t = raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2;
    const keys = focusKey ? [focusKey, ...focusLeaves().map((l) => l.node.key)] : nodes.map((n) => n.key);
    for (const key of keys) {
      const n = nodes.find((x) => x.key === key);
      if (!n) continue;
      const to = targetPos(n);
      const f = anim.from.get(key);
      if (f) {
        n.x = f.x + (to.x - f.x) * t;
        n.y = f.y + (to.y - f.y) * t;
      } else {
        n.x = to.x;
        n.y = to.y;
      }
    }
    if (raw >= 1) anim = null;
    dirty = true;
  }

  function updateHeader(): void {
    const st = kgStats(data);
    if (!st.nodes) {
      countEl.textContent = '还没有数据';
      return;
    }
    if (focusKey) {
      countEl.textContent = `${st.nodes} 个知识点`;
      return;
    }
    const shown = strongEdges(edges, edgeTh).length;
    countEl.textContent = `${st.nodes} 个知识点 · ${shown} 条关联${shown < edges.length ? `（共 ${edges.length} 条）` : ''}`;
  }

  /** 同步「全景 / 星图」相关的界面：模式条、阈值开关、标题计数 */
  function syncModeUi(): void {
    const star = !!focusKey;
    modeEl.hidden = !star;
    thEl.hidden = star;
    if (star) {
      const center = nodes.find((x) => x.key === focusKey);
      const leaves = focusLeaves().length;
      const deg = focusDegree();
      modeTextEl.textContent = `聚焦「${center?.name ?? ''}」· ${
        deg > leaves ? `显示最强的 ${leaves} 个，共 ${deg} 个关联` : `${leaves} 个关联知识点`
      }`;
    }
    updateHeader();
  }

  interface Rect {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }

  function overlapsAny(rects: Rect[], r: Rect): boolean {
    for (const o of rects) {
      if (r.x0 < o.x1 && r.x1 > o.x0 && r.y0 < o.y1 && r.y1 > o.y0) return true;
    }
    return false;
  }

  function drawEmpty(w: number, h: number): void {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '13px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillStyle = '#98a2b3';
    ctx.fillText('还没有知识点记录', w / 2, h / 2 - 10);
    ctx.font = '12px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText('点上方「扫描题本补齐」，或用题目时打开一次知识点抽屉', w / 2, h / 2 + 14);
  }

  function draw(): void {
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 480;
    ctx.clearRect(0, 0, w, h);
    if (nodes.length === 0) {
      drawEmpty(w, h);
      return;
    }
    if (focusKey) drawStar();
    else drawOverview();
  }

  /** 全景：章节分团 + 默认只画强边（≥ 阈值）；悬停节点亮出名字、选中节点亮出全部关联 */
  function drawOverview(): void {
    const neighbors = new Set<string>();
    if (selected) {
      for (const e of edges) {
        if (nodes[e.a]?.key === selected) neighbors.add(nodes[e.b]?.key);
        if (nodes[e.b]?.key === selected) neighbors.add(nodes[e.a]?.key);
      }
    }
    if (selectedEdge) {
      neighbors.add(selectedEdge.a);
      neighbors.add(selectedEdge.b);
    }

    const screen = (n: SimNode): { x: number; y: number } => ({ x: n.x * scale + ox, y: n.y * scale + oy });
    const line = (e: SimEdge, style: string, width: number): void => {
      const a = nodes[e.a];
      const b = nodes[e.b];
      if (!a || !b) return;
      const pa = screen(a);
      const pb = screen(b);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.stroke();
    };

    // 强边（共现 ≥ 阈值）：弱的先画，强的压上面
    const base = edges.filter((e) => !sameEdge(e, selectedEdge) && e.count >= edgeTh).sort((x, y) => x.count - y.count);
    // 悬停/选中的节点：把它牵出的弱边（只共现过 1 次的）临时补出来，方便点进去看关系
    const extra = edges.filter((e) => {
      if (sameEdge(e, selectedEdge) || e.count >= edgeTh || selectedEdge) return false;
      const a = nodes[e.a]?.key;
      const b = nodes[e.b]?.key;
      return (
        (!!selected && (a === selected || b === selected)) ||
        (!!hoverNode && (a === hoverNode.key || b === hoverNode.key))
      );
    });

    for (const e of base) {
      const a = nodes[e.a];
      const b = nodes[e.b];
      if (!a || !b) continue;
      const touchSel =
        !!selectedEdge &&
        (a.key === selectedEdge.a || a.key === selectedEdge.b || b.key === selectedEdge.a || b.key === selectedEdge.b);
      if (selectedEdge) {
        line(e, `rgba(120, 130, 150, ${touchSel ? 0.22 : 0.07})`, 0.7);
      } else if (selected) {
        const direct = a.key === selected || b.key === selected;
        line(e, direct ? 'rgba(79, 110, 247, 0.78)' : 'rgba(120, 130, 150, 0.08)', direct ? 1.8 : 0.6);
      } else {
        line(e, `rgba(120, 130, 150, ${Math.min(0.42, 0.16 + (e.count - 1) * 0.12)})`, Math.min(2.2, 0.9 + (e.count - 1) * 0.3));
      }
    }
    for (const e of extra) {
      const a = nodes[e.a]?.key;
      const b = nodes[e.b]?.key;
      const onSel = !!selected && (a === selected || b === selected);
      // 选中节点的弱边跟强边同色系（稍淡）；悬停节点的弱边用橙色区分
      if (onSel) line(e, 'rgba(79, 110, 247, 0.45)', 1.3);
      else line(e, 'rgba(232, 131, 58, 0.55)', 1.2);
    }
    if (hoverEdge && !selectedEdge) line(hoverEdge, 'rgba(79, 110, 247, 0.7)', Math.min(2.8, 1.2 + hoverEdge.count * 0.35));
    for (const e of edges) {
      if (sameEdge(e, selectedEdge)) line(e, 'rgba(79, 110, 247, 0.95)', 2.8);
    }

    // 节点
    for (const n of nodes) {
      const p = screen(n);
      const r = n.r * Math.max(0.6, Math.min(2.2, scale));
      const dim = (!!selected || !!selectedEdge) && n.key !== selected && !neighbors.has(n.key);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = colorOf(n.chapter);
      ctx.globalAlpha = dim ? 0.22 : 0.92;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (n.key === selected) {
        ctx.strokeStyle = '#1f2937';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (selectedEdge && (n.key === selectedEdge.a || n.key === selectedEdge.b)) {
        ctx.strokeStyle = 'rgba(79, 110, 247, 0.95)';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (hoverNode === n) {
        ctx.strokeStyle = '#1f2937';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    }

    // 标签：优先级 = 悬停 > 选中 > 邻居 > 高频（出现≥2题或放大）；低优先级撞车就不画，悬停时再出现
    const cands: Array<{ n: SimNode; pr: number }> = [];
    for (const n of nodes) {
      const near = n.key === selected || neighbors.has(n.key) || hoverNode === n;
      if ((selected || selectedEdge) && !near) continue;
      let pr = 9;
      if (hoverNode === n) pr = 0;
      else if (n.key === selected) pr = 1;
      else if (near) pr = 2;
      else if (n.count >= 2 || scale > 1.35) pr = 3;
      if (pr === 9) continue;
      cands.push({ n, pr });
    }
    cands.sort((a, b) => a.pr - b.pr || b.n.count - a.n.count || (a.n.key < b.n.key ? -1 : 1));
    const rects: Rect[] = [];
    for (const { n, pr } of cands) {
      const p = screen(n);
      const r = n.r * Math.max(0.6, Math.min(2.2, scale));
      const near = pr <= 2;
      const text = n.name.length > 12 ? `${n.name.slice(0, 12)}…` : n.name;
      const size = Math.max(10, Math.min(14, 10 + n.r * 0.35));
      ctx.font = `${near ? 600 : 400} ${size}px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`;
      const tw = ctx.measureText(text).width;
      const ty = p.y + r + 4;
      const rect: Rect = { x0: p.x - tw / 2 - 2, y0: ty - 1, x1: p.x + tw / 2 + 2, y1: ty + size + 3 };
      if (pr >= 3 && overlapsAny(rects, rect)) continue;
      rects.push(rect);
      // 文字垫一层纸色底，线不穿过字
      ctx.fillStyle = 'rgba(250, 251, 253, 0.82)';
      ctx.fillRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillStyle = near ? '#1f2937' : '#5b6472';
      ctx.fillText(text, p.x, ty);
    }
  }

  /** 聚焦星图：中心节点 + 最多 9 个邻居，边粗细 = 共现次数；一次只看一个知识点 */
  function drawStar(): void {
    const center = nodes.find((n) => n.key === focusKey);
    if (!center) return;
    const leaves = focusLeaves();
    const screen = (x: number, y: number): { x: number; y: number } => ({ x: x * scale + ox, y: y * scale + oy });
    const onStar = (e: SimEdge): boolean => {
      const a = nodes[e.a]?.key;
      const b = nodes[e.b]?.key;
      return !!a && !!b && (a === focusKey || b === focusKey);
    };
    const touchSel = (a: SimNode, b: SimNode): boolean =>
      !!selectedEdge &&
      (a.key === selectedEdge.a || a.key === selectedEdge.b || b.key === selectedEdge.a || b.key === selectedEdge.b);

    for (const e of edges) {
      if (!onStar(e) || sameEdge(e, selectedEdge)) continue;
      const a = nodes[e.a];
      const b = nodes[e.b];
      const pa = screen(a.x, a.y);
      const pb = screen(b.x, b.y);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.strokeStyle = selectedEdge
        ? `rgba(79, 110, 247, ${touchSel(a, b) ? 0.4 : 0.12})`
        : `rgba(79, 110, 247, ${Math.min(0.85, 0.3 + e.count * 0.16)})`;
      ctx.lineWidth = selectedEdge ? 1.2 : Math.min(3.4, 1 + e.count * 0.55);
      ctx.stroke();
    }
    // 选中的边最后画，压在最上面
    for (const e of edges) {
      if (!onStar(e) || !sameEdge(e, selectedEdge)) continue;
      const a = nodes[e.a];
      const b = nodes[e.b];
      const pa = screen(a.x, a.y);
      const pb = screen(b.x, b.y);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.strokeStyle = 'rgba(79, 110, 247, 0.95)';
      ctx.lineWidth = 2.8;
      ctx.stroke();
    }

    const drawOne = (n: SimNode, extraR: number, ring: string | null, dim: boolean): void => {
      const p = screen(n.x, n.y);
      const r = n.r * Math.max(0.6, Math.min(2.2, scale)) + extraR;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = colorOf(n.chapter);
      ctx.globalAlpha = dim ? 0.3 : 0.95;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (ring) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 2.2, 0, Math.PI * 2);
        ctx.strokeStyle = ring;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    };

    for (const l of leaves) {
      const dim = !!selectedEdge && l.node.key !== selectedEdge.a && l.node.key !== selectedEdge.b;
      drawOne(l.node, 0, hoverNode === l.node ? '#1f2937' : null, dim);
    }
    const cDim = !!selectedEdge && center.key !== selectedEdge.a && center.key !== selectedEdge.b;
    drawOne(center, 2, '#1f2937', cDim);

    // 中心名字写在点下方
    const pCenter = screen(center.x, center.y);
    const cr = center.r * Math.max(0.6, Math.min(2.2, scale)) + 2;
    const cname = center.name.length > 12 ? `${center.name.slice(0, 12)}…` : center.name;
    ctx.font = '600 12.5px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
    const cw = ctx.measureText(cname).width;
    ctx.fillStyle = 'rgba(250, 251, 253, 0.92)';
    ctx.fillRect(pCenter.x - cw / 2 - 4, pCenter.y + cr + 5, cw + 8, 19);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#1f2937';
    ctx.fillText(cname, pCenter.x, pCenter.y + cr + 8);

    // 邻居名字朝外放
    for (const l of leaves) {
      const p = screen(l.node.x, l.node.y);
      const r = l.node.r * Math.max(0.6, Math.min(2.2, scale));
      const dx = p.x - pCenter.x;
      const dy = p.y - pCenter.y;
      ctx.font = '11.5px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
      const text = l.node.name.length > 9 ? `${l.node.name.slice(0, 9)}…` : l.node.name;
      const tw = ctx.measureText(text).width;
      const horiz = Math.abs(dx) > 36;
      let lx: number;
      let ly: number;
      if (horiz) {
        lx = dx > 0 ? p.x + r + 7 : p.x - r - 7;
        ly = p.y;
        ctx.textAlign = dx > 0 ? 'left' : 'right';
        ctx.textBaseline = 'middle';
      } else {
        lx = p.x;
        ly = dy > 0 ? p.y + r + 5 : p.y - r - 17;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
      }
      const bx = horiz ? (dx > 0 ? lx - 2 : lx - tw - 2) : lx - tw / 2 - 2;
      const by = horiz ? ly - 8 : ly - 2;
      ctx.fillStyle = 'rgba(250, 251, 253, 0.88)';
      ctx.fillRect(bx, by, tw + 4, 16);
      ctx.fillStyle = hoverNode === l.node || l.node.key === selected ? '#1f2937' : '#5b6472';
      ctx.fillText(text, lx, ly);
    }
  }

  /**
   * 渲染循环：只在状态变化时重绘；有动画（进/出星图）时逐帧推进。
   */
  function loop(): void {
    if (!running) return;
    if (anim) stepAnim(performance.now());
    if (dirty) {
      draw();
      dirty = false;
    }
    raf = requestAnimationFrame(loop);
  }

  function start(): void {
    if (running) return;
    running = true;
    raf = requestAnimationFrame(loop);
  }

  function stop(): void {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /** 实际出现了的章节，按 CHAPTERS 固定顺序，未分类（''）垫后 */
  function usedChapters(): string[] {
    const used = new Set(nodes.map((n) => n.chapter || ''));
    const ordered: string[] = [];
    for (const c of CHAPTERS) {
      if (used.has(c)) {
        ordered.push(c);
        used.delete(c);
      }
    }
    used.delete('');
    // 旧数据/手改数据里可能有不在 CHAPTERS 里的章节名：各自成团（按名字排序），别全挤到原点
    for (const c of Array.from(used).sort()) ordered.push(c);
    if (nodes.some((n) => !n.chapter)) ordered.push('');
    return ordered;
  }

  /** 在团中心周围一圈圈找离已有节点足够远的空位（确定性，不走随机） */
  function findSpotNear(center: { x: number; y: number }, self: SimNode): { x: number; y: number } {
    const gap = 38 + self.r;
    let best = { x: center.x, y: center.y };
    let bestD = -Infinity;
    for (let ring = 0; ring <= 16; ring++) {
      const rad = ring * 24;
      const steps = Math.max(1, Math.round((2 * Math.PI * rad) / 24));
      for (let i = 0; i < steps; i++) {
        const ang = (i / steps) * Math.PI * 2 + ring * 0.37;
        const x = center.x + Math.cos(ang) * rad;
        const y = center.y + Math.sin(ang) * rad * 0.62;
        let minD = Infinity;
        for (const o of nodes) {
          if (o === self || !posCache.has(o.key)) continue;
          const op = posCache.get(o.key)!;
          minD = Math.min(minD, Math.hypot(x - op.x, y - op.y) - o.r);
        }
        if (minD >= gap) return { x, y };
        if (minD > bestD) {
          bestD = minD;
          best = { x, y };
        }
      }
    }
    return best;
  }

  /**
   * 布局（按章节分团，纯确定性，算完即静止）：
   *   - 第一次打开 / 章节集合变了（新出现一门章节）→ 全部重新分团；
   *   - 章节没变、只是多了新节点 → 老节点位置一个不动，新节点在自己团的中心周围找空位。
   */
  function layout(): void {
    if (nodes.length === 0) return;
    const chapters = usedChapters();
    const centers = clusterCenters(chapters);
    const sig = chapters.join('|');
    const freshAll = nodes.every((n) => !posCache.has(n.key));
    if (sig !== layoutSig || freshAll) {
      layoutSig = sig;
      const totals = new Map<string, number>();
      for (const n of nodes) {
        const ch = n.chapter || '';
        totals.set(ch, (totals.get(ch) ?? 0) + 1);
      }
      const counters = new Map<string, number>();
      for (const n of nodes) {
        const ch = n.chapter || '';
        const i = counters.get(ch) ?? 0;
        counters.set(ch, i + 1);
        const c = centers[ch] ?? { x: 0, y: 0 };
        const slot = clusterSlot(i, totals.get(ch) ?? 1);
        n.x = c.x + slot.x;
        n.y = c.y + slot.y;
        posCache.set(n.key, { x: n.x, y: n.y });
      }
      return;
    }
    for (const n of nodes) {
      const cached = posCache.get(n.key);
      if (cached) {
        n.x = cached.x;
        n.y = cached.y;
        continue;
      }
      const c = centers[n.chapter || ''] ?? { x: 0, y: 0 };
      const spot = findSpotNear(c, n);
      n.x = spot.x;
      n.y = spot.y;
      posCache.set(n.key, spot);
    }
  }

  function rebuild(): void {
    data = loadKg();
    const sim = buildSim(data);
    nodes = sim.nodes;
    edges = sim.edges;
    layout();
    hoverNode = null;
    hoverEdge = null;
    clickNode = null;
    // 聚焦的知识点被删掉/清空 → 自动退回全景
    if (focusKey && !data.nodes.some((n) => n.key === focusKey)) {
      focusKey = null;
      anim = null;
    }
    if (focusKey) {
      // 重建后节点坐标来自缓存：星图要立刻摆到位（不走动画）
      anim = null;
      const c = nodes.find((n) => n.key === focusKey);
      if (c) {
        c.x = 0;
        c.y = 0;
      }
      for (const l of focusLeaves()) {
        l.node.x = l.x;
        l.node.y = l.y;
      }
    }
    // 图例只显示实际出现过的章节
    const used = new Set(data.nodes.map((n) => n.chapter).filter(Boolean));
    legendEl.innerHTML = [
      ...CHAPTERS.filter((c) => used.has(c)).map(
        (c) => `<span class="kg-lg"><i style="background:${colorOf(c)}"></i>${c}</span>`,
      ),
      used.has('') ? `<span class="kg-lg"><i style="background:${NO_CHAPTER_COLOR}"></i>未分类</span>` : '',
    ].join('');
    if (selected && !data.nodes.some((n) => n.key === selected)) selected = null;
    if (selectedEdge && !getEdge(data, selectedEdge.a, selectedEdge.b)) {
      selectedEdge = null;
      noteLoading = false;
      noteError = '';
      noteToken += 1;
    }
    syncModeUi();
    if (selectedEdge || selected) renderDetail();
    else detailEl.hidden = true;
    if (!userMoved) centerView();
    dirty = true;
  }

  function nodePos(ev: MouseEvent): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  /** 当前可见（可点）的节点：星图只有中心和邻居，全景是全部 */
  function visibleNodes(): SimNode[] {
    if (!focusKey) return nodes;
    const out: SimNode[] = [];
    for (const l of focusLeaves()) out.push(l.node);
    const c = nodes.find((n) => n.key === focusKey);
    if (c) out.push(c); // 中心最后测（画在最上面）
    return out;
  }

  /** 当前画出来（可点）的边：全景是强边 + 悬停/选中节点牵出的弱边；星图是中心牵出的边 */
  function visibleEdges(): SimEdge[] {
    if (focusKey) {
      return edges.filter((e) => nodes[e.a]?.key === focusKey || nodes[e.b]?.key === focusKey);
    }
    return edges.filter((e) => {
      if (e.count >= edgeTh) return true;
      const a = nodes[e.a]?.key;
      const b = nodes[e.b]?.key;
      if (selected && (a === selected || b === selected)) return true;
      if (hoverNode && (a === hoverNode.key || b === hoverNode.key)) return true;
      return false;
    });
  }

  /** 命中测试：从后往前（后画的在上面） */
  function hitTest(px: number, py: number): SimNode | null {
    const list = visibleNodes();
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i];
      const sx = n.x * scale + ox;
      const sy = n.y * scale + oy;
      const r = n.r * Math.max(0.6, Math.min(2.2, scale)) + 4;
      if ((px - sx) ** 2 + (py - sy) ** 2 <= r * r) return n;
    }
    return null;
  }

  /** 边的命中测试：屏幕像素到线段距离 ≤ 8px（只测当前画出来的边） */
  function hitEdge(px: number, py: number): SimEdge | null {
    const segs: Array<HitSegment<SimEdge>> = [];
    for (const e of visibleEdges()) {
      const a = nodes[e.a];
      const b = nodes[e.b];
      if (!a || !b) continue;
      segs.push({
        edge: e,
        x1: a.x * scale + ox,
        y1: a.y * scale + oy,
        x2: b.x * scale + ox,
        y2: b.y * scale + oy,
      });
    }
    return pickEdgeHit(segs, px, py, 8);
  }

  /** 清掉边相关的异步状态（切回节点 / 点空白 / 关面板时调） */
  function resetEdgeState(): void {
    selectedEdge = null;
    noteToken += 1;
    noteLoading = false;
    noteError = '';
  }

  /**
   * 边详情：事实层（共现次数 + 共同题）立即可见；
   * 关系层（衔接 / 配合 / 易错）来自模型，点击时生成并缓存。
   */
  function renderEdgeDetail(): void {
    if (!selectedEdge) return;
    const edge = getEdge(data, selectedEdge.a, selectedEdge.b);
    const na = data.nodes.find((x) => x.key === selectedEdge?.a);
    const nb = data.nodes.find((x) => x.key === selectedEdge?.b);
    if (!edge || !na || !nb) {
      detailEl.hidden = true;
      return;
    }
    const probs = [...edge.problems].sort((a, b) => b.at - a.at).slice(0, 8);
    const note = edge.note;

    let rel = '';
    if (noteLoading) {
      rel += '<div class="kg-rel-loading">正在生成关系说明…</div>';
    }
    if (note) {
      const stale = note.count < edge.count;
      rel += `
        ${note.link ? `<div class="kg-d-line kg-rel-link"><i>衔接</i>${renderMathText(note.link)}</div>` : ''}
        ${note.use ? `<div class="kg-d-line kg-rel-use"><i>配合</i>${renderMathText(note.use)}</div>` : ''}
        ${note.misuse ? `<div class="kg-d-line kg-rel-misuse"><i>易错</i>${renderMathText(note.misuse)}</div>` : ''}
        <div class="kg-rel-foot">
          <span class="kg-rel-tag">AI 生成</span>
          ${stale ? '<span class="kg-rel-stale">有新题加入，可刷新</span>' : ''}
          <button class="kg-rel-btn" data-action="regen-relation"${noteLoading ? ' disabled' : ''}>重新生成</button>
        </div>`;
    } else if (!noteLoading) {
      if (noteError) {
        rel += `<div class="kg-rel-err">${escapeHtml(noteError)}${
          hasLlmKey() ? ' <button class="kg-rel-btn" data-action="gen-relation">重试</button>' : ''
        }</div>`;
      } else {
        rel += `<div class="kg-rel-empty">
          <button class="kg-rel-btn" data-action="gen-relation">生成关系说明</button>
          <span class="kg-rel-tag">由 AI 依据两个知识点的用法和共同题目整理</span>
        </div>`;
      }
    }

    detailEl.innerHTML = `
      <div class="kg-d-head kg-d-edge-head">
        <b>${escapeHtml(na.name)}</b><span class="kg-d-arrow">↔</span><b>${escapeHtml(nb.name)}</b>
        <span class="kg-d-count">共同出现在 ${edge.count} 道题</span>
        <button class="nb-icon-btn" data-action="close-edge" title="关闭">×</button>
      </div>
      ${rel}
      <div class="kg-d-probs">${
        probs.length
          ? probs
              .map(
                (p) =>
                  `<button class="kg-prob" data-entry="${escapeHtml(p.entryId ?? '')}"${
                    p.entryId ? '' : ' disabled title="这道题没有存进题本"'
                  }>${escapeHtml(p.title)}</button>`,
              )
              .join('')
          : '<span class="msg">还没有共同题目</span>'
      }</div>`;
    detailEl.hidden = false;
  }

  /** 从题本里取共现题的题面与步骤标题（最多 2 道，按新到旧） */
  function sharedProblemContexts(edge: KgEdge): Array<{ title: string; prompt?: string; steps?: string[] }> {
    const entries = loadEntries();
    const out: Array<{ title: string; prompt?: string; steps?: string[] }> = [];
    const sorted = [...edge.problems].sort((a, b) => b.at - a.at);
    for (const p of sorted) {
      if (out.length >= 2) break;
      const e =
        (p.entryId ? entries.find((x) => x.id === p.entryId) : undefined) ??
        entries.find((x) => problemKey(x.prompt) === p.key);
      let prompt = '';
      let steps: string[] = [];
      if (e) {
        prompt = e.prompt ?? '';
        try {
          const p2 = parseScene(e.sceneJson);
          let scene: Scene | Scene3D | null = p2.ok ? p2.scene : null;
          if (!scene) {
            const p3 = parseScene3D(e.sceneJson);
            if (p3.ok) scene = p3.scene;
          }
          if (scene) steps = (scene.steps ?? []).map((s) => s.title).filter(Boolean);
        } catch {
          // 存档解析不了就不带步骤，不影响生成
        }
      }
      out.push({ title: p.title, prompt, steps });
    }
    return out;
  }

  async function generateEdgeNote(force: boolean): Promise<void> {
    if (!selectedEdge) return;
    const { a, b } = selectedEdge;
    if (!hasLlmKey()) {
      noteError = '需要先在右侧填好 DeepSeek API Key，才能生成关系说明。';
      renderDetail();
      return;
    }
    const edge0 = getEdge(data, a, b);
    if (!edge0) return;
    if (!force && edge0.note && edge0.note.count >= edge0.count) return;

    noteToken += 1;
    const token = noteToken;
    noteLoading = true;
    noteError = '';
    renderDetail();
    try {
      const na = data.nodes.find((n) => n.key === a);
      const nb = data.nodes.find((n) => n.key === b);
      if (!na || !nb) throw new Error('知识点已不在图谱里');
      const rel = await requestEdgeRelation({
        a: { name: na.name, formula: na.formula, use: na.use, pitfall: na.pitfall },
        b: { name: nb.name, formula: nb.formula, use: nb.use, pitfall: nb.pitfall },
        count: edge0.count,
        problems: sharedProblemContexts(edge0),
      });
      // 结果先落盘：哪怕用户已经点走了，也别白花这次调用
      data = setEdgeNote(a, b, { ...rel, count: edge0.count });
      if (token !== noteToken) return;
      noteLoading = false;
      renderDetail();
    } catch (err) {
      if (token !== noteToken) return;
      noteLoading = false;
      noteError = (err as Error)?.message || '生成失败，请重试';
      renderDetail();
    }
  }

  /** 选中一条边，并决定要不要顺手生成说明 */
  function selectEdge(e: SimEdge): void {
    const a = nodes[e.a]?.key;
    const b = nodes[e.b]?.key;
    if (!a || !b) return;
    selected = null;
    selectedEdge = { a, b };
    noteToken += 1;
    noteLoading = false;
    noteError = '';
    renderDetail();
    dirty = true;
    const edge = getEdge(data, a, b);
    // 没说明且有 Key → 自动生成；有旧说明但已过时 → 只提示不自动重算（花钱的事不替用户决定）
    if (edge && !edge.note && hasLlmKey()) void generateEdgeNote(false);
  }

  function renderDetail(): void {
    if (selectedEdge) {
      renderEdgeDetail();
      return;
    }
    const n = data.nodes.find((x) => x.key === selected);
    if (!n) {
      detailEl.hidden = true;
      return;
    }
    const probs = [...n.problems].sort((a, b) => b.at - a.at).slice(0, 8);
    detailEl.innerHTML = `
      <div class="kg-d-head">
        <b>${escapeHtml(n.name)}</b>
        <span class="kg-d-count">出现在 ${n.count} 道题</span>
        ${n.chapter ? `<span class="kg-d-ch">${escapeHtml(n.chapter)}</span>` : ''}
        <button class="nb-icon-btn" data-action="remove-node" title="从图谱里删掉这个知识点">×</button>
      </div>
      ${n.formula ? `<div class="kg-d-formula">${renderMathText(n.formula)}</div>` : ''}
      ${n.use ? `<div class="kg-d-line"><i>用法</i>${renderMathText(n.use)}</div>` : ''}
      ${n.pitfall ? `<div class="kg-d-line"><i>易错</i>${renderMathText(n.pitfall)}</div>` : ''}
      <div class="kg-d-probs">${
        probs.length
          ? probs
              .map(
                (p) =>
                  `<button class="kg-prob" data-entry="${escapeHtml(p.entryId ?? '')}"${
                    p.entryId ? '' : ' disabled title="这道题没有存进题本"'
                  }>${escapeHtml(p.title)}</button>`,
              )
              .join('')
          : '<span class="msg">还没有关联题目</span>'
      }</div>`;
    detailEl.hidden = false;
  }

  /** 进入/切换星图：只留这个知识点和它共现最强的邻居（收拢动画） */
  function enterFocus(key: string): void {
    const entering = !focusKey;
    focusKey = key;
    selected = key;
    hoverNode = null;
    resetEdgeState();
    if (entering) {
      // 从全景进星图：星图按画布中心摆，视角先归位
      userMoved = false;
      centerView();
    }
    startAnim([key, ...focusLeaves().map((l) => l.node.key)]);
    syncModeUi();
    renderDetail();
    dirty = true;
  }

  /** 退出星图回全景；「返回全景」保留选中，点空白不保留 */
  function exitFocus(keepSelected: boolean): void {
    if (!focusKey) return;
    const prev = focusKey;
    focusKey = null;
    hoverNode = null;
    selected = keepSelected ? prev : null;
    if (!keepSelected) resetEdgeState();
    userMoved = false;
    centerView();
    startAnim(nodes.map((n) => n.key));
    syncModeUi();
    if (selected) renderDetail();
    else detailEl.hidden = true;
    dirty = true;
  }

  /** 点节点：全景 → 收拢成星图；星图里点邻居 → 换中心 */
  function handleNodeClick(n: SimNode): void {
    if (focusKey && n.key === focusKey) return;
    enterFocus(n.key);
  }

  // ---------------- 交互 ----------------

  canvas.addEventListener('mousedown', (ev) => {
    const { x, y } = nodePos(ev);
    const hit = hitTest(x, y);
    const edgeHit = hit ? null : hitEdge(x, y);
    moved = false;
    pendingEdge = null;
    clickNode = null;
    if (focusKey) {
      // 星图里节点不拖动（位置由星图决定）：按在点上记成候选点击，空白/边上照常可平移
      if (hit) {
        clickNode = hit;
      } else {
        pendingEdge = edgeHit;
        dragCanvas = { x, y, ox, oy };
        if (!edgeHit) userMoved = true;
      }
      return;
    }
    if (hit) {
      dragNode = hit;
    } else {
      // 按在边上：先记成候选点击，同时允许拖动平移；抬起时没动才算点了边
      pendingEdge = edgeHit;
      dragCanvas = { x, y, ox, oy };
      if (!edgeHit) userMoved = true;
    }
  });

  /** 悬停反馈：悬停节点亮出名字与关联边，悬停边整条边亮一点 */
  canvas.addEventListener('mousemove', (ev) => {
    if (dragNode || dragCanvas) return;
    const { x, y } = nodePos(ev);
    const overNode = hitTest(x, y);
    const overEdge = overNode ? null : hitEdge(x, y);
    if (overNode !== hoverNode || overEdge !== hoverEdge) {
      hoverNode = overNode;
      hoverEdge = overEdge;
      dirty = true;
    }
    const want = overNode || overEdge ? 'pointer' : '';
    if (canvas.style.cursor !== want) canvas.style.cursor = want;
  });

  canvas.addEventListener('mouseleave', () => {
    if (hoverEdge || hoverNode) dirty = true;
    hoverEdge = null;
    hoverNode = null;
    canvas.style.cursor = '';
  });

  window.addEventListener('mousemove', (ev) => {
    if (!running && !dragNode && !dragCanvas) return;
    if (!dragNode && !dragCanvas) return;
    const { x, y } = nodePos(ev);
    if (dragNode) {
      moved = true;
      dragNode.x = (x - ox) / scale;
      dragNode.y = (y - oy) / scale;
      dirty = true;
    } else if (dragCanvas) {
      moved = true;
      userMoved = true;
      ox = dragCanvas.ox + (x - dragCanvas.x);
      oy = dragCanvas.oy + (y - dragCanvas.y);
      dirty = true;
    }
  });

  window.addEventListener('mouseup', (ev) => {
    // 星图里点节点（不拖动）
    if (clickNode) {
      const target = clickNode;
      clickNode = null;
      handleNodeClick(target);
      return;
    }
    if (dragNode) {
      const wasDrag = moved;
      // 位置记进缓存：关掉面板再打开仍停在这里
      posCache.set(dragNode.key, { x: dragNode.x, y: dragNode.y });
      const target = dragNode;
      dragNode = null;
      pendingEdge = null;
      dirty = true;
      // 拖完不当作点击；没拖动才算点击 → 收拢成星图
      if (!wasDrag) handleNodeClick(target);
      return;
    }
    if (dragCanvas) {
      const wasDrag = moved;
      dragCanvas = null;
      const pe = pendingEdge;
      pendingEdge = null;
      if (wasDrag) dirty = true;
      if (!wasDrag) {
        if (pe) {
          selectEdge(pe);
        } else {
          // 点空白处：星图 → 退回全景；全景 → 取消选中
          const { x, y } = nodePos(ev);
          if (!hitTest(x, y) && !hitEdge(x, y)) {
            if (focusKey) {
              exitFocus(false);
            } else {
              selected = null;
              resetEdgeState();
              detailEl.hidden = true;
              dirty = true;
            }
          }
        }
      }
    }
  });

  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      userMoved = true;
      const { x, y } = nodePos(ev);
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      const next = Math.max(0.25, Math.min(3.5, scale * factor));
      // 以鼠标位置为锚点缩放：锚点处的世界坐标在缩放前后保持屏幕位置不变
      ox = x - ((x - ox) / scale) * next;
      oy = y - ((y - oy) / scale) * next;
      scale = next;
      dirty = true;
    },
    { passive: false },
  );

  searchEl.addEventListener('input', () => {
    keyword = searchEl.value.trim();
    if (!keyword) {
      selected = null;
      resetEdgeState();
      detailEl.hidden = true;
      dirty = true;
      return;
    }
    const hit = nodes.find((n) => n.name.includes(keyword) || n.key.includes(keyword));
    if (hit) {
      if (focusKey) {
        // 星图里搜别的知识点：直接换中心
        enterFocus(hit.key);
        return;
      }
      selected = hit.key;
      resetEdgeState();
      // 把命中的节点挪到视野中心
      ox = (canvas.clientWidth || 600) / 2 - hit.x * scale;
      oy = (canvas.clientHeight || 480) / 2 - hit.y * scale;
      renderDetail();
      dirty = true;
    }
  });

  // ---------------- 扫描补齐 ----------------

  function setScanUi(on: boolean, done = 0, total = 0, note = ''): void {
    scanEl.hidden = !on && !note;
    if (on) {
      scanText.textContent = `${done} / ${total}${note ? ` · ${note}` : ''}`;
      scanBar.style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
    } else {
      scanText.textContent = note;
      scanBar.style.width = '100%';
    }
    const btn = root.querySelector<HTMLButtonElement>('[data-action="scan"]');
    if (btn) {
      btn.textContent = on ? '停止' : '扫描题本补齐';
      btn.dataset.action = on ? 'stop-scan' : 'scan';
    }
  }

  async function scan(): Promise<void> {
    if (scanning) return;
    if (!hasLlmKey()) {
      alert('「扫描补齐」需要模型整理知识点，请先在右侧填好 DeepSeek API Key。');
      return;
    }
    const entries = loadEntries();
    if (entries.length === 0) {
      alert('题本还是空的，没有可以扫描的题目。');
      return;
    }
    // 已经有知识点记录的题不再重复请求（省钱）
    const seen = new Set<string>();
    for (const n of data.nodes) for (const p of n.problems) seen.add(p.key);
    const todo = entries.filter((e) => !seen.has(problemKey(e.prompt)));
    if (todo.length === 0) {
      alert(`题本里的 ${entries.length} 道题都已经有知识点记录了。`);
      return;
    }
    // 每题一次模型调用：先把成本说清楚，别让人手一滑花掉几百次额度
    if (
      !confirm(
        `将逐题请求知识点：共 ${todo.length} 道（已有记录的 ${entries.length - todo.length} 道会跳过）。\n` +
          `每题消耗一次模型调用，可能要几十秒。继续？`,
      )
    ) {
      return;
    }

    scanning = true;
    scanStop = false;
    setScanUi(true, 0, todo.length);
    let failed = 0;
    for (let i = 0; i < todo.length; i++) {
      if (scanStop) break;
      const e = todo[i];
      setScanUi(true, i, todo.length, e.title.slice(0, 14));
      try {
        const p2 = parseScene(e.sceneJson);
        // 2D / 3D 两种解析器各自返回自己的 Scene 类型，取并集
        let scene: Scene | Scene3D | null = p2.ok ? p2.scene : null;
        if (!scene) {
          const p3 = parseScene3D(e.sceneJson);
          if (p3.ok) scene = p3.scene;
        }
        if (!scene) {
          failed += 1;
          continue;
        }
        const facts = buildFactSheet(scene, defaultsOf(scene));
        const { points, chapter } = await requestKnowledge(
          e.prompt,
          facts,
          (scene.steps ?? []).map((s) => s.title),
        );
        data = recordKnowledge({
          points,
          chapter: chapter || e.chapter || '',
          prompt: e.prompt,
          title: e.title,
          entryId: e.id,
        }).data;
      } catch (err) {
        // 单题失败不打断整轮：网络抖动/单题太长都可能失败，跳过就好
        console.warn('[知识图谱] 补齐失败：', e.title, err);
        failed += 1;
      }
    }
    scanning = false;
    const stopped = scanStop;
    setScanUi(
      false,
      0,
      0,
      stopped
        ? `已停止，共记录 ${data.nodes.length} 个知识点`
        : `补齐完成${failed ? `，${failed} 道题失败` : ''}，共 ${data.nodes.length} 个知识点`,
    );
    rebuild();
    setTimeout(() => {
      if (!scanning) scanEl.hidden = true;
    }, 4000);
  }

  // ---------------- 面板事件 ----------------

  // 全景边阈值：≥2 题 / ≥3 题 / 全部
  thEl.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-th]');
    if (!btn) return;
    const th = Number(btn.dataset.th) || 2;
    if (th === edgeTh) return;
    edgeTh = th;
    for (const b of thEl.querySelectorAll<HTMLElement>('[data-th]')) b.classList.toggle('on', b === btn);
    updateHeader();
    dirty = true;
  });

  root.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const btn = t.closest<HTMLElement>('[data-action]');
    if (!btn) {
      const prob = t.closest<HTMLElement>('.kg-prob');
      if (prob && !prob.hasAttribute('disabled')) {
        const id = prob.dataset.entry ?? '';
        if (id) handlers.onOpenProblem(id);
      }
      return;
    }
    const action = btn.dataset.action;
    if (action === 'close') {
      api.close();
      return;
    }
    if (action === 'scan') {
      void scan();
      return;
    }
    if (action === 'stop-scan') {
      scanStop = true;
      return;
    }
    if (action === 'close-edge') {
      resetEdgeState();
      if (selected) renderDetail();
      else detailEl.hidden = true;
      return;
    }
    if (action === 'exit-focus') {
      exitFocus(true);
      return;
    }
    if (action === 'gen-relation' || action === 'regen-relation') {
      void generateEdgeNote(true);
      return;
    }
    if (action === 'remove-node') {
      if (!selected) return;
      const n = data.nodes.find((x) => x.key === selected);
      if (!n) return;
      if (confirm(`从图谱里删掉「${n.name}」？它的关联边也会一起删除。`)) {
        data = removeKgNode(selected);
        selected = null;
        focusKey = null;
        anim = null;
        resetEdgeState();
        detailEl.hidden = true;
        rebuild();
      }
      return;
    }
    if (action === 'clear') {
      if (data.nodes.length === 0) return;
      if (confirm(`清空整个知识图谱（${data.nodes.length} 个知识点）？题本不受影响。`)) {
        data = clearKg();
        selected = null;
        focusKey = null;
        anim = null;
        hoverNode = null;
        resetEdgeState();
        posCache.clear();
        layoutSig = '';
        detailEl.hidden = true;
        rebuild();
      }
      return;
    }
    if (action === 'reset-view') {
      if (focusKey) {
        // 星图里点复位 = 退回全景
        exitFocus(true);
        return;
      }
      userMoved = false;
      centerView();
      dirty = true;
      return;
    }
  });

  const ro = new ResizeObserver(() => {
    resize();
    // 画布尺寸变了（详情面板展开/收起、窗口缩放）：没被用户挪过视角就重新居中
    if (!userMoved) centerView();
    dirty = true;
    if (!running) draw();
  });
  ro.observe(canvas);

  const api: KnowledgeGraphController = {
    open() {
      root.hidden = false;
      resize();
      // 面板隐藏时 canvas 量到的宽度是 0，中心得按真实尺寸重算一次——
      // 否则节点云会整体偏离画布中心（第一次实现就踩了这个坑）
      if (!userMoved) centerView();
      rebuild();
      dirty = true;
      start();
    },
    close() {
      root.hidden = true;
      stop();
      dragNode = null;
      dragCanvas = null;
      clickNode = null;
      if (focusKey) {
        // 收起面板时退回全景，下次打开从整张图开始
        focusKey = null;
        selected = null;
        hoverNode = null;
        anim = null;
        resetEdgeState();
        detailEl.hidden = true;
        syncModeUi();
      }
    },
    toggle() {
      if (root.hidden) this.open();
      else this.close();
    },
    isOpen() {
      return !root.hidden;
    },
    refresh() {
      rebuild();
      if (!running) draw();
    },
    record(args) {
      if (!args.points.length) return;
      data = recordKnowledge({
        points: args.points,
        chapter: args.chapter,
        prompt: args.prompt,
        title: args.title,
        entryId: args.entryId,
      }).data;
      if (!root.hidden) {
        rebuild();
        if (!running) draw();
      }
    },
    moveTo(host) {
      if (root.parentElement !== host) host.appendChild(root);
    },
    moveBack() {
      if (home && root.parentElement !== home) home.appendChild(root);
    },
  };

  rebuild();
  centerView();
  return api;
}
