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
// 力导向模拟
// ---------------------------------------------------------------
interface SimNode {
  key: string;
  name: string;
  count: number;
  chapter: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  /** 拖动中的节点不参与受力，否则会跟手指打架 */
  pinned: boolean;
}

interface SimEdge {
  a: number;
  b: number;
  count: number;
}

/** 位置缓存：跨开关面板保留布局，避免每次打开都"重新长"一遍 */
const posCache = new Map<string, { x: number; y: number }>();

function buildSim(data: KgData): { nodes: SimNode[]; edges: SimEdge[] } {
  const idx = new Map<string, number>();
  const nodes: SimNode[] = data.nodes.map((n, i) => {
    idx.set(n.key, i);
    const cached = posCache.get(n.key);
    // 初始撒在一个圆环上，加一点按索引的抖动，避免全部重叠在同一个点
    const ang = (i / Math.max(1, data.nodes.length)) * Math.PI * 2;
    const rad = 120 + ((i * 37) % 90);
    return {
      key: n.key,
      name: n.name,
      count: n.count,
      chapter: n.chapter,
      x: cached?.x ?? Math.cos(ang) * rad,
      y: cached?.y ?? Math.sin(ang) * rad,
      vx: 0,
      vy: 0,
      // 半径：出现题数多的更大，但压住上限，不让一个大节点吃掉整个画面
      r: 4 + Math.min(11, Math.log2(n.count + 1) * 3.2),
      pinned: false,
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

/** 一次物理迭代。参数按「画布约 700×600」调过 */
function tick(nodes: SimNode[], edges: SimEdge[]): void {
  const REPULSE = 2600;
  const SPRING = 0.014;
  const REST = 92;
  /**
   * 向心加速度系数。这个值很敏感：
   * 太小 → 图会飘出画布外；太大 → 所有节点挤成一团分不清。
   * 0.001 时，中心力与斥力的平衡半径约 140px，正好是画布可读的密度。
   */
  const CENTER = 0.001;
  const DAMP = 0.86;
  const MAX_V = 9;

  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    let ax = 0;
    let ay = 0;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      let d2 = dx * dx + dy * dy;
      if (d2 < 1) {
        // 完全重合：给一个确定性的小推力，避免随机导致布局抖动
        dx = (i % 3) - 1 + 0.1;
        dy = (j % 3) - 1 + 0.1;
        d2 = dx * dx + dy * dy;
      }
      if (d2 > 90000) continue; // 离得远的不用算，省一半开销
      const f = REPULSE / d2;
      const d = Math.sqrt(d2);
      ax += (dx / d) * f;
      ay += (dy / d) * f;
      // 同时给 b 反向力（牛顿第三定律），这里直接改 b 的速度
      b.vx -= (dx / d) * f * 0.5;
      b.vy -= (dy / d) * f * 0.5;
    }
    // 向中心聚拢
    ax -= a.x * CENTER;
    ay -= a.y * CENTER;
    a.vx += ax;
    a.vy += ay;
  }

  for (const e of edges) {
    const a = nodes[e.a];
    const b = nodes[e.b];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    // 共现题数多的边更"硬"，把强相关的知识点拉得更近
    const f = (d - REST) * SPRING * (1 + Math.min(1.5, e.count * 0.25));
    const ux = dx / d;
    const uy = dy / d;
    a.vx += ux * f;
    a.vy += uy * f;
    b.vx -= ux * f;
    b.vy -= uy * f;
  }

  for (const n of nodes) {
    if (n.pinned) {
      n.vx = 0;
      n.vy = 0;
      continue;
    }
    n.vx *= DAMP;
    n.vy *= DAMP;
    const v = Math.hypot(n.vx, n.vy);
    if (v > MAX_V) {
      n.vx = (n.vx / v) * MAX_V;
      n.vy = (n.vy / v) * MAX_V;
    }
    n.x += n.vx;
    n.y += n.vy;
  }

  /**
   * 整体质心缓慢归零。
   * 只有中心力的话，节点云会整体漂到画布某个角落（斥力不对称 + 初始圆环偏移），
   * 看起来像"图没居中"。每帧往回拉 5%，人眼察觉不到，但布局始终居中。
   * 有节点被拖动时不拉——否则手会被"抢"走。
   */
  if (!nodes.some((n) => n.pinned)) {
    let cx = 0;
    let cy = 0;
    for (const n of nodes) {
      cx += n.x;
      cy += n.y;
    }
    cx /= nodes.length || 1;
    cy /= nodes.length || 1;
    for (const n of nodes) {
      n.x -= cx * 0.05;
      n.y -= cy * 0.05;
    }
  }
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
  /** 按下鼠标时命中的候选边：抬起时没拖动才算点击 */
  let pendingEdge: SimEdge | null = null;
  let keyword = '';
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

  function resize(): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 480;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** 把世界原点放到画布中心（= 节点云的质心位置） */
  function centerView(): void {
    scale = 1;
    ox = (canvas.clientWidth || 600) / 2;
    oy = (canvas.clientHeight || 480) / 2;
  }

  /** 这条 sim 边是不是当前选中的那条（按两端 key 比较，顺序无关） */
  function sameEdge(e: SimEdge, sel: { a: string; b: string } | null): boolean {
    if (!sel) return false;
    const ka = nodes[e.a]?.key;
    const kb = nodes[e.b]?.key;
    if (!ka || !kb) return false;
    return (ka === sel.a && kb === sel.b) || (ka === sel.b && kb === sel.a);
  }

  function draw(): void {
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 480;
    ctx.clearRect(0, 0, w, h);

    /** 选中节点的邻居 / 选中边的两端：高亮直连边与相关节点 */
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

    const strokeEdge = (e: SimEdge, isSel: boolean, direct: boolean, touchesSel: boolean): void => {
      const a = nodes[e.a];
      const b = nodes[e.b];
      if (!a || !b) return;
      ctx.beginPath();
      ctx.moveTo(a.x * scale + ox, a.y * scale + oy);
      ctx.lineTo(b.x * scale + ox, b.y * scale + oy);
      if (isSel) {
        ctx.strokeStyle = 'rgba(79, 110, 247, 0.95)';
        ctx.lineWidth = 2.8;
      } else if (hoverEdge === e && !selected && !selectedEdge) {
        ctx.strokeStyle = 'rgba(79, 110, 247, 0.7)';
        ctx.lineWidth = Math.min(2.8, 1.2 + e.count * 0.35);
      } else if (direct) {
        ctx.strokeStyle = 'rgba(232, 131, 58, 0.75)';
        ctx.lineWidth = 1.6;
      } else if (selectedEdge) {
        // 选了一条边：只保留它两端牵出的边稍亮，其余压暗
        ctx.strokeStyle = `rgba(120, 130, 150, ${touchesSel ? 0.22 : 0.07})`;
        ctx.lineWidth = 0.7;
      } else if (selected) {
        ctx.strokeStyle = 'rgba(120, 130, 150, 0.08)';
        ctx.lineWidth = 0.6;
      } else {
        ctx.strokeStyle = `rgba(120, 130, 150, ${Math.min(0.45, 0.12 + e.count * 0.08)})`;
        ctx.lineWidth = Math.min(2.4, 0.6 + e.count * 0.35);
      }
      ctx.stroke();
    };

    // 先画普通边，选中的边最后画（压在别的线上，不被遮住）
    for (const e of edges) {
      if (sameEdge(e, selectedEdge)) continue;
      const a = nodes[e.a];
      const b = nodes[e.b];
      if (!a || !b) continue;
      const direct = !!selected && (a.key === selected || b.key === selected);
      const touchesSel =
        !!selectedEdge &&
        (a.key === selectedEdge.a ||
          a.key === selectedEdge.b ||
          b.key === selectedEdge.a ||
          b.key === selectedEdge.b);
      strokeEdge(e, false, direct, touchesSel);
    }
    for (const e of edges) {
      if (!sameEdge(e, selectedEdge)) continue;
      strokeEdge(e, true, false, true);
    }

    // 节点
    for (const n of nodes) {
      const sx = n.x * scale + ox;
      const sy = n.y * scale + oy;
      const r = n.r * Math.max(0.6, Math.min(2.2, scale));
      const dim = (!!selected || !!selectedEdge) && n.key !== selected && !neighbors.has(n.key);
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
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
      }
    }

    // 标签：只画重要的 / 选中的 / 邻居，避免糊成一团
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const n of nodes) {
      const sx = n.x * scale + ox;
      const sy = n.y * scale + oy;
      const important = n.count >= 2 || scale > 1.35;
      const near = n.key === selected || neighbors.has(n.key);
      if (!important && !near) continue;
      if ((selected || selectedEdge) && !near) continue;
      const r = n.r * Math.max(0.6, Math.min(2.2, scale));
      const size = Math.max(10, Math.min(14, 10 + n.r * 0.35));
      ctx.font = `${near ? 600 : 400} ${size}px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`;
      ctx.fillStyle = near ? '#1f2937' : '#5b6472';
      const text = n.name.length > 12 ? `${n.name.slice(0, 12)}…` : n.name;
      ctx.fillText(text, sx, sy + r + 4);
    }

    // 空状态提示
    if (nodes.length === 0) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '13px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#98a2b3';
      ctx.fillText('还没有知识点记录', w / 2, h / 2 - 10);
      ctx.font = '12px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText('点上方「扫描题本补齐」，或用题目时打开一次知识点抽屉', w / 2, h / 2 + 14);
    }
  }

  /**
   * 渲染循环：只负责在状态变化时重绘，不再逐帧跑物理。
   * （历史问题：力导向每帧都在算，节点永远在轻微漂移，所以改成同步算完就定住）
   */
  function loop(): void {
    if (!running) return;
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

  /**
   * 给新节点找空位：从已有节点云的质心向外一圈圈找，取离所有已有节点足够远的位置。
   * 完全确定性（无随机数），同一批节点重算结果一致。
   */
  function findFreeSpot(placed: SimNode[], r: number): { x: number; y: number } {
    let cx = 0;
    let cy = 0;
    for (const n of placed) {
      cx += n.x;
      cy += n.y;
    }
    cx /= placed.length || 1;
    cy /= placed.length || 1;
    const gap = 44 + r;
    let best = { x: cx, y: cy };
    let bestD = -Infinity;
    for (let ring = 1; ring <= 14; ring++) {
      const rad = ring * 55;
      const steps = Math.max(8, Math.round((2 * Math.PI * rad) / 60));
      for (let i = 0; i < steps; i++) {
        // 每环角度错开一点，避免多圈排成同一条射线
        const ang = (i / steps) * Math.PI * 2 + ring * 0.37;
        const x = cx + Math.cos(ang) * rad;
        const y = cy + Math.sin(ang) * rad;
        let minD = Infinity;
        for (const n of placed) minD = Math.min(minD, Math.hypot(x - n.x, y - n.y) - n.r);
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
   * 布局策略（直接对应「节点不要动来动去、老节点不动」）：
   *   - 第一次进图谱（一个缓存位置都没有）→ 跑一次力导向，收敛后冻结；
   *   - 已有老节点 → 老节点位置原样保留，只给新节点找空位，不重排；
   *   - 全部都有缓存位置 → 物理根本不启动，直接静止显示。
   */
  function layout(): void {
    if (nodes.length === 0) return;
    const fresh = nodes.filter((n) => !posCache.has(n.key));
    if (fresh.length === 0) return;
    if (fresh.length === nodes.length) {
      // 全是新节点（第一次进图谱）：在内存里把力导向一次算够，不走逐帧动画。
      // 迭代次数按节点数收着给：tick 是 O(n²)，几百个节点不能算太多轮。
      const ticks = nodes.length <= 120 ? 180 : nodes.length <= 300 ? 120 : 70;
      for (let i = 0; i < ticks; i++) tick(nodes, edges);
      for (const n of nodes) {
        n.vx = 0;
        n.vy = 0;
        posCache.set(n.key, { x: n.x, y: n.y });
      }
      return;
    }
    // 已有老节点：老位置一个不动，只给新节点找空位
    const placed = nodes.filter((n) => posCache.has(n.key));
    for (const n of fresh) {
      const p = findFreeSpot(placed, n.r);
      n.x = p.x;
      n.y = p.y;
      n.vx = 0;
      n.vy = 0;
      posCache.set(n.key, { x: p.x, y: p.y });
      placed.push(n);
    }
  }

  function rebuild(): void {
    data = loadKg();
    const sim = buildSim(data);
    nodes = sim.nodes;
    edges = sim.edges;
    layout();
    const st = kgStats(data);
    countEl.textContent = st.nodes
      ? `${st.nodes} 个知识点 · ${st.edges} 条关联`
      : '还没有数据';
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
    if (selectedEdge || selected) renderDetail();
    else detailEl.hidden = true;
    dirty = true;
  }

  function nodePos(ev: MouseEvent): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  /** 命中测试：从后往前（后画的在上面） */
  function hitTest(px: number, py: number): SimNode | null {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const sx = n.x * scale + ox;
      const sy = n.y * scale + oy;
      const r = n.r * Math.max(0.6, Math.min(2.2, scale)) + 4;
      if ((px - sx) ** 2 + (py - sy) ** 2 <= r * r) return n;
    }
    return null;
  }

  /** 边的命中测试：屏幕像素到线段距离 ≤ 8px */
  function hitEdge(px: number, py: number): SimEdge | null {
    const segs: Array<HitSegment<SimEdge>> = [];
    for (const e of edges) {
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

  // ---------------- 交互 ----------------

  canvas.addEventListener('mousedown', (ev) => {
    const { x, y } = nodePos(ev);
    const hit = hitTest(x, y);
    const edgeHit = hit ? null : hitEdge(x, y);
    moved = false;
    pendingEdge = null;
    if (hit) {
      dragNode = hit;
      hit.pinned = true;
    } else {
      // 按在边上：先记成候选点击，同时允许拖动平移；抬起时没动才算点了边
      pendingEdge = edgeHit;
      dragCanvas = { x, y, ox, oy };
      if (!edgeHit) userMoved = true;
    }
  });

  /** 悬停到边/节点上给指针反馈（悬停边可见时整条边会亮一点） */
  canvas.addEventListener('mousemove', (ev) => {
    if (dragNode || dragCanvas) return;
    const { x, y } = nodePos(ev);
    const overNode = !!hitTest(x, y);
    const overEdge = overNode ? null : hitEdge(x, y);
    if (overEdge !== hoverEdge) {
      hoverEdge = overEdge;
      dirty = true;
    }
    const want = overNode || overEdge ? 'pointer' : '';
    if (canvas.style.cursor !== want) canvas.style.cursor = want;
  });

  canvas.addEventListener('mouseleave', () => {
    if (hoverEdge) dirty = true;
    hoverEdge = null;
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
    if (dragNode) {
      const wasDrag = moved;
      dragNode.pinned = false;
      // 位置记进缓存：关掉面板再打开仍停在这里
      posCache.set(dragNode.key, { x: dragNode.x, y: dragNode.y });
      const target = dragNode;
      dragNode = null;
      pendingEdge = null;
      dirty = true;
      // 拖完不当作点击；没拖动才算选中
      if (!wasDrag) {
        selected = selected === target.key ? null : target.key;
        resetEdgeState();
        if (selected) renderDetail();
        else detailEl.hidden = true;
      }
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
          // 点空白处取消选中
          const { x, y } = nodePos(ev);
          if (!hitTest(x, y) && !hitEdge(x, y)) {
            selected = null;
            resetEdgeState();
            detailEl.hidden = true;
            dirty = true;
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
      detailEl.hidden = true;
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
        resetEdgeState();
        posCache.clear();
        detailEl.hidden = true;
        rebuild();
      }
      return;
    }
    if (action === 'reset-view') {
      userMoved = false;
      centerView();
      dirty = true;
      return;
    }
  });

  const ro = new ResizeObserver(() => {
    resize();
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
