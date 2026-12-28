/**
 * templates.ts —— 图形模板库：模型挑模板，程序算坐标
 *
 * ===== 为什么需要它 =====
 *
 * 模型手写坐标是整条生成链路里最大的错误源：
 * 垂足投影算错、角平分线比例取反、正方体 8 个顶点写共面了……
 * 体检器能拦住这些错，但拦住的代价是「打回重试」——慢、费钱、体验差。
 *
 * 模板把这件事反过来：**高频图形的坐标由程序用三角函数硬算**，
 * 模型只做两件它擅长的事——挑模板、填标签和数值。
 * 命中模板的图，坐标第一次就全对，体检照跑（作为最后防线）。
 *
 * ===== 设计约定 =====
 *
 * 1. 模板声明挂在场景顶层 "template" 字段上，编译器把它**展开成
 *    普通的 objects + constraints**，然后走原有的 parse → resolve → verify
 *    全链路。渲染器、体检器、视频、组卷截图**一行都不用改**。
 * 2. 展开失败（未知模板、角和不到 180°、id 撞车）→ 直接打回，
 *    报错点名原因，绝不静默降级——静默降级会让模型以为自己写对了。
 * 3. 模板生成的约束（angle-value / perp / on-curve …）是图形的**真实性质**
 *    （坐标按定义算出来的），不是编造——体检器照常逐条验算。
 * 4. 坐标是数字（批量 1 不带滑杆参数）；模型自己的 objects 可以引用
 *    模板生成的 id（"from": "A"），后续照常 resolve。
 * 5. 第二批 3D 模板：prism（正 n 棱柱）、pyramid（正 n 棱锥）、
 *    foldTrapezoid（等腰梯形沿 BE 翻折骨架，自带 fold 声明）。
 */

/* ------------------------------------------------------------------ */
/* 类型与展开结果                                                       */
/* ------------------------------------------------------------------ */

export interface TemplateExpand2D {
  errors: string[];
  objects: any[];
  constraints: any[];
  /** 模板自带 view：按生成对象的包围盒加边距算。模型没写 view 时用它 */
  view?: { xMin: number; xMax: number; yMin: number; yMax: number };
}

export interface TemplateExpand3D {
  errors: string[];
  objects: any[];
  constraints: any[];
  /** 模板自带的折叠声明（foldTrapezoid 用）：parser 会并入场景，视频据此演折起 */
  fold?: any;
}

export const TEMPLATE_KINDS_2D = ['triangle', 'circle'] as const;
export const TEMPLATE_KINDS_3D = [
  'cube',
  'tetrahedron',
  'prism',
  'pyramid',
  'foldTrapezoid',
] as const;

/* ------------------------------------------------------------------ */
/* 公共小工具                                                           */
/* ------------------------------------------------------------------ */

const deg = (d: number) => (d * Math.PI) / 180;
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * 解析数字或分数："1/3" → 1/3、0.5 → 0.5；其他返回 null。
 * 为什么专门支持分数？——三等分点的 t 必须精确，0.3333 的累积误差
 * 会被体检器的 on-segment / length-ratio 检查量出来。
 */
function fracOrNum(v: unknown): number | null {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const m = v.trim().match(/^(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)$/);
    if (m) {
      const den = Number(m[2]);
      if (den === 0) return null;
      return Number(m[1]) / den;
    }
    const n = Number(v);
    return isFinite(n) ? n : null;
  }
  return null;
}

/** 把 "A1" 这类顶点 id 的尾部数字换成下标显示（A₁） */
function subLabel(id: string): string {
  return id.replace(/(\d+)$/, (_, d) =>
    [...String(d)].map((ch) => '₀₁₂₃₄₅₆₇₈₉'[Number(ch)]).join(''),
  );
}

/** 包围盒 + 边距 → view。边距按跨度 30% 取，至少 1 个单位 */
function bboxView(pts: [number, number][]): TemplateExpand2D['view'] {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  const px = Math.max((xMax - xMin) * 0.3, 1);
  const py = Math.max((yMax - yMin) * 0.3, 1);
  return {
    xMin: round3(xMin - px),
    xMax: round3(xMax + px),
    yMin: round3(yMin - py),
    yMax: round3(yMax + py),
  };
}

/**
 * id 撞车检查：模板生成的 id 不能和模型自己的 objects 重名。
 * 重名时整个场景无从取舍，必须打回（报错点名撞了哪个）。
 */
function idCollisions(genIds: string[], modelObjects: any[]): string[] {
  const modelIds = new Set<string>(
    (Array.isArray(modelObjects) ? modelObjects : [])
      .map((o) => (o && typeof o.id === 'string' ? o.id : ''))
      .filter(Boolean),
  );
  const seen = new Set<string>();
  const hits: string[] = [];
  for (const id of genIds) {
    if (modelIds.has(id) || seen.has(id)) hits.push(id);
    seen.add(id);
  }
  return hits;
}

/* ------------------------------------------------------------------ */
/* 2D：三角形骨架 + 插件                                                */
/* ------------------------------------------------------------------ */

/**
 * 三角形模板。模型写法：
 * {
 *   "kind": "triangle",
 *   "labels": ["A","B","C"],           可省，默认 A/B/C
 *   "angles": { "A": 30, "B": 90 },    可整体省略；给了至少两个角（度），第三个自动补齐。
 *                                      题面没给角度条件（只给中点/比例）时**省略它**，
 *                                      程序用一般形状 50°/60°/70° 摆图，避免默认直角
 *   "side":   { "AB": 10 },            可省；给一条已知边定缩放，默认 AB=6
 *   "plugins": [
 *     { "kind":"foot",     "id":"D", "vertex":"A", "side":"BC" },  A 到 BC 的垂足
 *     { "kind":"bisector", "id":"E", "vertex":"A", "side":"BC" },  ∠A 平分线交 BC 于 E
 *     { "kind":"midpoint", "id":"M", "a":"B", "b":"C", "vertex":"A" }  BC 中点（vertex 可选=画中线）
 *     { "kind":"section",  "id":"D", "a":"B", "b":"C", "t":"1/3" }  BC 上的定比分点
 *   ]
 * }
 * 也可以给 "sides": { "AB":3, "BC":4, "CA":5 }（三边定形，角度用余弦定理算）。
 */
function expandTriangle(tpl: any): TemplateExpand2D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const labels: string[] =
    Array.isArray(tpl.labels) && tpl.labels.length === 3
      ? tpl.labels.map(String)
      : ['A', 'B', 'C'];
  if (new Set(labels).size !== 3 || labels.some((s) => !s.trim())) {
    return {
      errors: ['triangle 模板的 labels 必须是 3 个互不相同的非空字符串'],
      objects,
      constraints,
    };
  }
  const [LA, LB, LC] = labels;

  // ---- 角：至少两个，第三个按内角和补齐 ----
  const ang = tpl.angles && typeof tpl.angles === 'object' ? tpl.angles : null;
  const sidesIn = tpl.sides && typeof tpl.sides === 'object' ? tpl.sides : null;
  let A: number | null = ang && isFinite(ang.A) ? Number(ang.A) : null;
  let B: number | null = ang && isFinite(ang.B) ? Number(ang.B) : null;
  let C: number | null = ang && isFinite(ang.C) ? Number(ang.C) : null;
  const given = [A, B, C].filter((v) => v !== null) as number[];
  if (given.length >= 2) {
    if (given.some((v) => v <= 0 || v >= 180)) {
      errors.push('triangle 的 angles 必须是 0~180 之间的度数（不含 0 和 180）');
    }
    if (given.length === 3 && Math.abs(A! + B! + C! - 180) > 0.5) {
      errors.push(
        `triangle 的三个角加起来是 ${round3(A! + B! + C!)}°，不是 180°——请检查题面读数`,
      );
    }
    if (A === null) A = 180 - B! - C!;
    if (B === null) B = 180 - A! - C!;
    if (C === null) C = 180 - A! - B!;
  } else if (sidesIn && isFinite(sidesIn.AB) && isFinite(sidesIn.BC) && isFinite(sidesIn.CA)) {
    // 三边定形：余弦定理反推三个角。边对应：a=BC（对 A）、b=CA（对 B）、c=AB（对 C）
    const a = Number(sidesIn.BC);
    const b = Number(sidesIn.CA);
    const c = Number(sidesIn.AB);
    if (a + b <= c || b + c <= a || a + c <= b) {
      errors.push(
        `triangle 的三条边 ${a}/${b}/${c} 不能构成三角形（两边之和必须大于第三边）`,
      );
    }
    A = round3((Math.acos((b * b + c * c - a * a) / (2 * b * c)) * 180) / Math.PI);
    B = round3((Math.acos((a * a + c * c - b * b) / (2 * a * c)) * 180) / Math.PI);
    C = round3(180 - A - B);
  } else {
    // 题面没给任何形状条件（只给中点/比例这类与形状无关的条件）：
    // 用一般三角形默认形状摆图。**绝不默认等腰直角**——那是"生成的图
    // 和原题长得不一样"事故的直接来源（2026-11-30 中点面积题实测）。
    A = 50;
    B = 60;
    C = 70;
  }
  if (errors.length > 0) return { errors, objects, constraints };

  // ---- 缩放：题面给的已知边定标；没给就默认 AB = 6 ----
  const sideIn = tpl.side && typeof tpl.side === 'object' ? tpl.side : null;
  let c = 6; // AB 的长度（对角是 C）
  if (sideIn) {
    if (isFinite(sideIn.AB)) c = Number(sideIn.AB);
    else if (isFinite(sideIn.BC)) c = (Number(sideIn.BC) * Math.sin(deg(C!))) / Math.sin(deg(A!));
    else if (isFinite(sideIn.CA)) c = (Number(sideIn.CA) * Math.sin(deg(C!))) / Math.sin(deg(B!));
    else errors.push('triangle 的 side 只认 "AB" / "BC" / "CA" 之一（数值），如 {"AB":10}');
  }
  if (errors.length > 0) return { errors, objects, constraints };
  if (c <= 0 || !isFinite(c)) {
    return {
      errors: ['triangle 的已知边长必须是正数'],
      objects,
      constraints,
    };
  }

  // ---- 摆坐标：AB 水平（A 左 B 右），C 在上方；b = CA、按 ∠A 定方向 ----
  const bLen = (c * Math.sin(deg(B!))) / Math.sin(deg(C!)); // CA（对 B）
  const PA: [number, number] = [0, 0];
  const PB: [number, number] = [round3(c), 0];
  const PC: [number, number] = [
    round3(bLen * Math.cos(deg(A!))),
    round3(bLen * Math.sin(deg(A!))),
  ];
  const ptOf: Record<string, [number, number]> = { [LA]: PA, [LB]: PB, [LC]: PC };

  for (const [id, at] of [
    [LA, PA],
    [LB, PB],
    [LC, PC],
  ] as const) {
    objects.push({
      type: 'point',
      id,
      label: subLabel(id),
      at: [at[0], at[1]],
    });
  }
  // 三角形本体：轻填充，让"区域"看得见
  objects.push({
    type: 'polygon',
    id: `tri_${LA}${LB}${LC}`,
    points: [LA, LB, LC],
    fill: true,
    fillOpacity: 0.08,
  });

  // 三个角的 angle-value：坐标按定义算出来的，这三条是图形的真实性质，
  // 同时把三个顶点全部纳入约束管理（体检器不再报"位置未经核实"）
  constraints.push({ type: 'angle-value', points: [LB, LA, LC], deg: round3(A!) });
  constraints.push({ type: 'angle-value', points: [LA, LB, LC], deg: round3(B!) });
  constraints.push({ type: 'angle-value', points: [LA, LC, LB], deg: round3(C!) });

  const useIds = new Set<string>(labels);
  const dist = (p: [number, number], q: [number, number]) =>
    Math.hypot(p[0] - q[0], p[1] - q[1]);

  // ---- 插件 ----
  const plugins: any[] = Array.isArray(tpl.plugins) ? tpl.plugins : [];
  for (let i = 0; i < plugins.length; i++) {
    const pl = plugins[i] ?? {};
    const where = `plugins[${i}]`;
    const pid = typeof pl.id === 'string' ? pl.id.trim() : '';
    if (!pid) {
      errors.push(`${where} 缺少 id（插件生成的点叫什么名字）`);
      continue;
    }
    if (useIds.has(pid)) {
      errors.push(`${where} 的 id "${pid}" 和已有点重名，请换一个字母`);
      continue;
    }
    const ref = (v: unknown, name: string): string => {
      const s = typeof v === 'string' ? v.trim() : '';
      if (!s || !ptOf[s]) errors.push(`${where} 的 ${name} "${v}" 不是三角形顶点（可选：${labels.join('/')}）`);
      return s;
    };
    const dashed = pl.dashed === true;
    const pushSeg = (from: [number, number], to: [number, number], segId?: string) => {
      if (!segId) return;
      objects.push({
        type: 'segment',
        id: segId,
        from: [from[0], from[1]],
        to: [to[0], to[1]],
        dashed,
      });
    };

    if (pl.kind === 'foot') {
      const v = ref(pl.vertex, 'vertex');
      const sd = typeof pl.side === 'string' ? pl.side.trim() : '';
      if (!segOk(sd, labels)) {
        errors.push(`${where} 的 side "${pl.side}" 应该是一条边的两个顶点，如 "BC"`);
        continue;
      }
      const P = ptOf[v];
      const E0 = ptOf[sd[0]];
      const E1 = ptOf[sd[1]];
      // 垂足 = 端点 + t·(E1−E0)，t = 投影比例（教科书公式，程序算）
      const dx = E1[0] - E0[0];
      const dy = E1[1] - E0[1];
      const t = ((P[0] - E0[0]) * dx + (P[1] - E0[1]) * dy) / (dx * dx + dy * dy);
      const F: [number, number] = [round3(E0[0] + t * dx), round3(E0[1] + t * dy)];
      ptOf[pid] = F;
      useIds.add(pid);
      objects.push({ type: 'point', id: pid, label: subLabel(pid), at: F });
      pushSeg(P, F, `${v}${pid}`);
      // 垂直是这条插件的存在理由，必须登记给体检器。
      // perp 的中间点是直角顶点：∠(顶点, 垂足, 边端点) = 90°；
      // 写成 [边端点, 垂足, 另一端点] 会是 180°（三点共线），别搞混。
      constraints.push({ type: 'perp', points: [v, pid, sd[0]] });
    } else if (pl.kind === 'bisector') {
      const v = ref(pl.vertex, 'vertex');
      const sd = typeof pl.side === 'string' ? pl.side.trim() : '';
      if (!segOk(sd, labels)) {
        errors.push(`${where} 的 side "${pl.side}" 应该是顶点对面那条边，如 "BC"`);
        continue;
      }
      const E0 = ptOf[sd[0]];
      const E1 = ptOf[sd[1]];
      // 角平分线定理：分点比例 = 两邻边之比。|vertex−E0| : |vertex−E1| = t : 1−t
      const d0 = dist(ptOf[v], E0);
      const d1 = dist(ptOf[v], E1);
      const t = d0 / (d0 + d1);
      const D: [number, number] = [
        round3(E0[0] + t * (E1[0] - E0[0])),
        round3(E0[1] + t * (E1[1] - E0[1])),
      ];
      ptOf[pid] = D;
      useIds.add(pid);
      objects.push({ type: 'point', id: pid, label: subLabel(pid), at: D });
      pushSeg(ptOf[v], D, `${v}${pid}`);
      constraints.push({
        type: 'angle-bisector',
        vertex: v,
        sides: [sd[0], sd[1]],
        ray: pid,
      });
    } else if (pl.kind === 'midpoint') {
      const a = ref(pl.a, 'a');
      const bb = ref(pl.b, 'b');
      const Pa = ptOf[a];
      const Pb = ptOf[bb];
      const M: [number, number] = [
        round3((Pa[0] + Pb[0]) / 2),
        round3((Pa[1] + Pb[1]) / 2),
      ];
      ptOf[pid] = M;
      useIds.add(pid);
      objects.push({ type: 'point', id: pid, label: subLabel(pid), at: M });
      // vertex 可选：给了就顺手画出中线
      if (typeof pl.vertex === 'string' && ptOf[pl.vertex.trim()]) {
        pushSeg(ptOf[pl.vertex.trim()], M, `${pl.vertex.trim()}${pid}`);
      }
      constraints.push({ type: 'midpoint', m: pid, ends: [a, bb] });
    } else if (pl.kind === 'section') {
      const a = ref(pl.a, 'a');
      const bb = ref(pl.b, 'b');
      // t 接受数字或分数字符串："1/3" 这类必须精确，0.3333 会带来可测的误差
      const tNum = fracOrNum(pl.t);
      if (tNum === null) {
        errors.push(`${where} 的 t 必须是数字或分数（如 0.5、"1/3"、"2/5"）`);
        continue;
      }
      const Pa = ptOf[a];
      const Pb = ptOf[bb];
      const P: [number, number] = [
        round3(Pa[0] + tNum * (Pb[0] - Pa[0])),
        round3(Pa[1] + tNum * (Pb[1] - Pa[1])),
      ];
      ptOf[pid] = P;
      useIds.add(pid);
      objects.push({ type: 'point', id: pid, label: subLabel(pid), at: P });
      if (tNum >= 0 && tNum <= 1) {
        constraints.push({ type: 'on-segment', p: pid, ends: [a, bb] });
      }
    } else {
      errors.push(
        `${where} 未知插件 "${pl.kind}"，可选：foot（垂足）/ bisector（角平分线）/ midpoint（中点）/ section（定比分点）`,
      );
    }
  }
  if (errors.length > 0) return { errors, objects, constraints };

  // 插件点也进了包围盒
  return { errors: [], objects, constraints, view: bboxView(Object.values(ptOf)) };
}

function segOk(sd: string, labels: string[]): boolean {
  return (
    sd.length === 2 && labels.includes(sd[0]) && labels.includes(sd[1])
  );
}

/* ------------------------------------------------------------------ */
/* 2D：圆骨架 + 插件                                                    */
/* ------------------------------------------------------------------ */

/**
 * 圆模板。模型写法：
 * {
 *   "kind": "circle",
 *   "center": "O",          可省，默认 O
 *   "centerAt": [0, 0],     可省，默认原点
 *   "radius": 3,            可省，默认 3
 *   "circleId": "circle",   可省（模型自己的 on-curve 约束用这个 id 引用圆）
 *   "plugins": [
 *     { "kind":"tangent", "from":"P", "points":["A","B"], "dist":5, "chord":true }
 *     //   外点 P 在距圆心 dist 处（+x 方向），切点 A/B 程序算并画出 PA/PB，
 *     //   chord:true 顺带画弦 AB（虚线）
 *     { "kind":"point-on", "id":"C", "angle": 60 }
 *     //   圆上一点，angle 是相对圆心的方位角（度，从 +x 轴逆时针）
 *   ]
 * }
 */
function expandCircle(tpl: any): TemplateExpand2D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const cid = typeof tpl.center === 'string' && tpl.center.trim() ? tpl.center.trim() : 'O';
  const circleId = typeof tpl.circleId === 'string' && tpl.circleId.trim() ? tpl.circleId.trim() : 'circle';
  const cAt: [number, number] =
    Array.isArray(tpl.centerAt) && tpl.centerAt.length === 2
      ? [Number(tpl.centerAt[0]), Number(tpl.centerAt[1])]
      : [0, 0];
  const r = isFinite(tpl.radius) ? Number(tpl.radius) : 3;
  if (!isFinite(cAt[0]) || !isFinite(cAt[1])) {
    return { errors: ['circle 的 centerAt 必须是 [x, y] 数字数组'], objects, constraints };
  }
  if (r <= 0 || !isFinite(r)) {
    return { errors: ['circle 的 radius 必须是正数'], objects, constraints };
  }

  objects.push({
    type: 'point',
    id: cid,
    label: subLabel(cid),
    at: [cAt[0], cAt[1]],
  });
  objects.push({
    type: 'circle',
    id: circleId,
    center: cid,
    radius: String(r),
  });

  const useIds = new Set<string>([cid, circleId]);
  const extraPts: [number, number][] = [];

  const plugins: any[] = Array.isArray(tpl.plugins) ? tpl.plugins : [];
  for (let i = 0; i < plugins.length; i++) {
    const pl = plugins[i] ?? {};
    const where = `plugins[${i}]`;
    if (pl.kind === 'tangent') {
      const pid = typeof pl.from === 'string' ? pl.from.trim() : '';
      const names = Array.isArray(pl.points) ? pl.points.map((s: any) => String(s).trim()) : [];
      if (!pid || names.length !== 2 || names.some((s: string) => !s)) {
        errors.push(`${where}（tangent）需要 "from"（外点 id）和 "points"（两个切点 id，如 ["A","B"]）`);
        continue;
      }
      const all = [pid, ...names];
      if (all.some((s) => useIds.has(s))) {
        errors.push(`${where} 的 id 与已有对象重名（${all.filter((s) => useIds.has(s)).join('/')}）`);
        continue;
      }
      const distP = isFinite(pl.dist) ? Number(pl.dist) : NaN;
      if (isFinite(distP) && distP <= r) {
        errors.push(`${where} 的 dist（外点到圆心的距离）必须大于 radius（${r}），否则切线不存在`);
        continue;
      }
      const d = isFinite(distP) ? distP : 2 * r;
      const theta = Math.acos(r / d); // 切点相对"圆心→外点"方向的张角
      const P: [number, number] = [round3(cAt[0] + d), round3(cAt[1])];
      const T1: [number, number] = [
        round3(cAt[0] + r * Math.cos(theta)),
        round3(cAt[1] + r * Math.sin(theta)),
      ];
      const T2: [number, number] = [
        round3(cAt[0] + r * Math.cos(theta)),
        round3(cAt[1] - r * Math.sin(theta)),
      ];
      objects.push({ type: 'point', id: pid, label: subLabel(pid), at: P });
      objects.push({ type: 'point', id: names[0], label: subLabel(names[0]), at: T1 });
      objects.push({ type: 'point', id: names[1], label: subLabel(names[1]), at: T2 });
      objects.push({ type: 'segment', id: `${pid}${names[0]}`, from: pid, to: names[0] });
      objects.push({ type: 'segment', id: `${pid}${names[1]}`, from: pid, to: names[1] });
      if (pl.chord === true) {
        objects.push({
          type: 'segment',
          id: `${names[0]}${names[1]}`,
          from: names[0],
          to: names[1],
          dashed: true,
        });
      }
      // 切点在圆上——把这条题意钉死给体检器
      constraints.push({ type: 'on-curve', p: names[0], curve: circleId });
      constraints.push({ type: 'on-curve', p: names[1], curve: circleId });
      useIds.add(pid);
      names.forEach((s: string) => useIds.add(s));
      extraPts.push(P, T1, T2);
    } else if (pl.kind === 'point-on') {
      const pid = typeof pl.id === 'string' ? pl.id.trim() : '';
      if (!pid) {
        errors.push(`${where}（point-on）缺少 id`);
        continue;
      }
      if (useIds.has(pid)) {
        errors.push(`${where} 的 id "${pid}" 与已有对象重名`);
        continue;
      }
      const a = isFinite(pl.angle) ? deg(Number(pl.angle)) : 0;
      const P: [number, number] = [
        round3(cAt[0] + r * Math.cos(a)),
        round3(cAt[1] + r * Math.sin(a)),
      ];
      objects.push({ type: 'point', id: pid, label: subLabel(pid), at: P });
      constraints.push({ type: 'on-curve', p: pid, curve: circleId });
      useIds.add(pid);
      extraPts.push(P);
    } else {
      errors.push(
        `${where} 未知插件 "${pl.kind}"，可选：tangent（切线）/ point-on（圆上的点）`,
      );
    }
  }
  if (errors.length > 0) return { errors, objects, constraints };

  return {
    errors: [],
    objects,
    constraints,
    view: bboxView([cAt, [cAt[0] + r, cAt[1]], [cAt[0] - r, cAt[1]], [cAt[0], cAt[1] + r], [cAt[0], cAt[1] - r], ...extraPts]),
  };
}

/* ------------------------------------------------------------------ */
/* 3D：正方体 / 正四面体                                                */
/* ------------------------------------------------------------------ */

/**
 * 正方体模板。模型写法：
 * {
 *   "kind": "cube",
 *   "size": 2,                       可省，默认 2
 *   "labels": { "bottom": ["A","B","C","D"], "top": ["A1","B1","C1","D1"] }
 * }                                  可省，用默认 ABCD / A₁B₁C₁D₁
 * 底面 A→B→C→D 逆时针、z=0；顶面 z=size。12 条棱 id 用两端点拼接（"AB"、"AA1"），
 * 6 个面 id 用四顶点拼接（"faceABCD"）——steps 的高亮直接写这些 id。
 */
function expandCube(tpl: any): TemplateExpand3D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const s = isFinite(tpl.size) && Number(tpl.size) > 0 ? Number(tpl.size) : 2;
  const bottom =
    tpl.labels && Array.isArray(tpl.labels.bottom) && tpl.labels.bottom.length === 4
      ? tpl.labels.bottom.map(String)
      : ['A', 'B', 'C', 'D'];
  const top =
    tpl.labels && Array.isArray(tpl.labels.top) && tpl.labels.top.length === 4
      ? tpl.labels.top.map(String)
      : bottom.map((id: string) => `${id}1`);
  const all = [...bottom, ...top];
  if (new Set(all).size !== 8 || all.some((x: string) => !x.trim())) {
    return {
      errors: ['cube 模板的 labels 必须是 8 个互不相同的非空顶点名（bottom 4 个 + top 4 个）'],
      objects,
      constraints,
    };
  }

  // 底面 z=0 逆时针，顶面 z=s
  const coords: Record<string, [number, number, number]> = {
    [bottom[0]]: [0, 0, 0],
    [bottom[1]]: [s, 0, 0],
    [bottom[2]]: [s, s, 0],
    [bottom[3]]: [0, s, 0],
  };
  top.forEach((id: string, i: number) => {
    coords[id] = [coords[bottom[i]][0], coords[bottom[i]][1], s];
  });
  for (const id of all) {
    objects.push({
      type: 'point3',
      id,
      label: subLabel(id),
      at: [round3(coords[id][0]), round3(coords[id][1]), round3(coords[id][2])],
    });
  }

  // 12 条棱
  const edges: [string, string][] = [
    ...([0, 1, 2, 3] as number[]).map((i) => [bottom[i], bottom[(i + 1) % 4]] as [string, string]),
    ...([0, 1, 2, 3] as number[]).map((i) => [top[i], top[(i + 1) % 4]] as [string, string]),
    ...([0, 1, 2, 3] as number[]).map((i) => [bottom[i], top[i]] as [string, string]),
  ];
  for (const [a, b] of edges) {
    objects.push({ type: 'edge3', id: `${a}${b}`, a, b });
  }
  // 6 个面（有面才有可靠的遮挡判断，虚线才画得准）
  const faces: string[][] = [
    [bottom[0], bottom[1], bottom[2], bottom[3]],
    [top[0], top[1], top[2], top[3]],
    [bottom[0], bottom[1], top[1], top[0]],
    [bottom[1], bottom[2], top[2], top[1]],
    [bottom[2], bottom[3], top[3], top[2]],
    [bottom[3], bottom[0], top[0], top[3]],
  ];
  for (const f of faces) {
    objects.push({ type: 'face3', id: `face${f.join('')}`, points: f, opacity: 0.45 });
  }

  // 三条从 A 出发的棱两两垂直 + 相邻棱等长——都是按构造天然成立的性质，交给体检器复核
  constraints.push({ type: 'perp-lines', a: [bottom[0], bottom[1]], b: [bottom[0], bottom[3]] });
  constraints.push({ type: 'perp-lines', a: [bottom[0], top[0]], b: [bottom[0], bottom[1]] });
  constraints.push({ type: 'perp-lines', a: [bottom[0], top[0]], b: [bottom[0], bottom[3]] });
  constraints.push({ type: 'equal-length', a: [bottom[0], bottom[1]], b: [bottom[0], bottom[3]] });
  constraints.push({ type: 'equal-length', a: [bottom[0], bottom[1]], b: [bottom[0], top[0]] });

  return { errors: [], objects, constraints };
}

/**
 * 正四面体模板。模型写法：
 * { "kind": "tetrahedron", "size": 2, "labels": ["A","B","C","S"] }
 * labels 可省（底面 A/B/C、顶点 S）；底面 z=0 正三角形，六条棱全等。
 */
function expandTetrahedron(tpl: any): TemplateExpand3D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const s = isFinite(tpl.size) && Number(tpl.size) > 0 ? Number(tpl.size) : 2;
  const labels: string[] =
    Array.isArray(tpl.labels) && tpl.labels.length === 4
      ? tpl.labels.map(String)
      : ['A', 'B', 'C', 'S'];
  if (new Set(labels).size !== 4 || labels.some((x: string) => !x.trim())) {
    return {
      errors: ['tetrahedron 模板的 labels 必须是 4 个互不相同的非空顶点名'],
      objects,
      constraints,
    };
  }
  const [LA, LB, LC, LS] = labels;
  const h3 = (s * Math.sqrt(3)) / 2; // 底面正三角形的高
  const coords: Record<string, [number, number, number]> = {
    [LA]: [0, 0, 0],
    [LB]: [s, 0, 0],
    [LC]: [round3(s / 2), round3(h3), 0],
    // 顶点在底面正三角形的中心正上方
    [LS]: [round3(s / 2), round3(h3 / 3), round3(s * Math.sqrt(2 / 3))],
  };
  for (const id of labels) {
    objects.push({
      type: 'point3',
      id,
      label: subLabel(id),
      at: coords[id],
    });
  }
  const edges: [string, string][] = [
    [LA, LB],
    [LB, LC],
    [LC, LA],
    [LS, LA],
    [LS, LB],
    [LS, LC],
  ];
  for (const [a, b] of edges) objects.push({ type: 'edge3', id: `${a}${b}`, a, b });
  const faces: string[][] = [
    [LA, LB, LC],
    [LS, LB, LC],
    [LS, LC, LA],
    [LS, LA, LB],
  ];
  for (const f of faces) {
    objects.push({ type: 'face3', id: `face${f.join('')}`, points: f, opacity: 0.3 });
  }

  // 六条棱全等是"正"四面体的定义，登记两条让体检器复核
  constraints.push({ type: 'equal-length', a: [LA, LB], b: [LS, LC] });
  constraints.push({ type: 'equal-length', a: [LA, LB], b: [LS, LA] });

  return { errors: [], objects, constraints };
}

/* ------------------------------------------------------------------ */
/* 3D 第二批：正 n 棱柱 / 正 n 棱锥 / 等腰梯形翻折骨架                    */
/* ------------------------------------------------------------------ */

const POLY_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

/**
 * 正 n 边形的底面坐标（重心在原点、外接圆半径由边长反推）。
 * 起始角取 -90° - 180°/n：n=4 得到轴对齐正方形（四条边水平/竖直），
 * n=3 得到一条边水平、尖朝上的正三角形——都是教材里最顺眼的方向。
 */
function regularBase(n: number, side: number): [number, number][] {
  const R = side / (2 * Math.sin(Math.PI / n));
  const start = -Math.PI / 2 - Math.PI / n;
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = start + (2 * Math.PI * i) / n;
    out.push([round3(R * Math.cos(a)), round3(R * Math.sin(a))]);
  }
  return out;
}

/**
 * 正 n 棱柱模板。模型写法：
 * {
 *   "kind": "prism",
 *   "sides": 3,                     可省，默认 3（三棱柱）；支持 3~8
 *   "size": 2,                      可省，底面边长，默认 2
 *   "height": 2,                    可省，高，默认 2
 *   "labels": { "bottom": ["A","B","C"], "top": ["A1","B1","C1"] }  可省
 * }
 * 底面 z=0、顶面 z=height；生成顶点、3n 条棱（底 n + 顶 n + 竖 n）、n+2 个面。
 * 棱 id = 两端点拼接（"AB"、"AA1"）；面 id = "face" + 顶点拼接（"faceABC"、"faceABB1A1"）。
 */
function expandPrism(tpl: any): TemplateExpand3D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const n = tpl.sides === undefined ? 3 : Number(tpl.sides);
  if (!Number.isInteger(n) || n < 3 || n > 8) {
    return {
      errors: ['prism 模板的 sides 必须是 3~8 的整数（默认 3，即三棱柱）'],
      objects,
      constraints,
    };
  }
  const s = isFinite(tpl.size) && Number(tpl.size) > 0 ? Number(tpl.size) : 2;
  const hgt = isFinite(tpl.height) && Number(tpl.height) > 0 ? Number(tpl.height) : 2;

  let bottom: string[] = POLY_LETTERS.slice(0, n);
  let top: string[] = bottom.map((id) => `${id}1`);
  if (tpl.labels !== undefined) {
    const lb = tpl.labels;
    if (
      !lb ||
      typeof lb !== 'object' ||
      !Array.isArray(lb.bottom) ||
      !Array.isArray(lb.top) ||
      lb.bottom.length !== n ||
      lb.top.length !== n
    ) {
      return {
        errors: [`prism 模板的 labels 需要 bottom / top 两个数组，各 ${n} 个顶点名（sides=${n}）`],
        objects,
        constraints,
      };
    }
    bottom = lb.bottom.map(String);
    top = lb.top.map(String);
  }
  const all = [...bottom, ...top];
  if (new Set(all).size !== 2 * n || all.some((x) => !x.trim())) {
    return {
      errors: ['prism 模板的 labels 必须是 2n 个互不相同的非空顶点名'],
      objects,
      constraints,
    };
  }

  const base = regularBase(n, s);
  const coords: Record<string, [number, number, number]> = {};
  for (let i = 0; i < n; i++) {
    coords[bottom[i]] = [base[i][0], base[i][1], 0];
    coords[top[i]] = [base[i][0], base[i][1], round3(hgt)];
  }
  for (const id of all) {
    objects.push({
      type: 'point3',
      id,
      label: subLabel(id),
      at: coords[id],
    });
  }

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    objects.push({ type: 'edge3', id: `${bottom[i]}${bottom[j]}`, a: bottom[i], b: bottom[j] });
    objects.push({ type: 'edge3', id: `${top[i]}${top[j]}`, a: top[i], b: top[j] });
    objects.push({ type: 'edge3', id: `${bottom[i]}${top[i]}`, a: bottom[i], b: top[i] });
  }
  const faces: string[][] = [
    [...bottom],
    [...top],
    ...Array.from({ length: n }, (_, i) => {
      const j = (i + 1) % n;
      return [bottom[i], bottom[j], top[j], top[i]];
    }),
  ];
  for (const f of faces) {
    objects.push({ type: 'face3', id: `face${f.join('')}`, points: f, opacity: 0.45 });
  }

  // 正棱柱的真实性质：底面各边相等、侧棱相等、上下底对应边平行
  constraints.push({ type: 'equal-length', a: [bottom[0], bottom[1]], b: [bottom[1], bottom[2]] });
  constraints.push({ type: 'equal-length', a: [bottom[0], top[0]], b: [bottom[1], top[1]] });
  constraints.push({ type: 'parallel-lines', a: [bottom[0], bottom[1]], b: [top[0], top[1]] });

  return { errors: [], objects, constraints };
}

/**
 * 正 n 棱锥模板。模型写法：
 * {
 *   "kind": "pyramid",
 *   "sides": 4,                     可省，默认 4（正四棱锥）；支持 3~8
 *   "size": 2,                      可省，底面边长，默认 2
 *   "height": 2,                    可省，高，默认 2
 *   "labels": { "base": ["A","B","C","D"], "apex": "P" }  可省（也接受长度 n+1 的数组）
 * }
 * 底面正 n 边形 z=0、顶点在底面中心正上方 z=height；n+1 个顶点、2n 条棱、n+1 个面。
 */
function expandPyramid(tpl: any): TemplateExpand3D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const n = tpl.sides === undefined ? 4 : Number(tpl.sides);
  if (!Number.isInteger(n) || n < 3 || n > 8) {
    return {
      errors: ['pyramid 模板的 sides 必须是 3~8 的整数（默认 4，即正四棱锥）'],
      objects,
      constraints,
    };
  }
  const s = isFinite(tpl.size) && Number(tpl.size) > 0 ? Number(tpl.size) : 2;
  const hgt = isFinite(tpl.height) && Number(tpl.height) > 0 ? Number(tpl.height) : 2;

  let base: string[] = POLY_LETTERS.slice(0, n);
  let apex = 'P';
  if (tpl.labels !== undefined) {
    const lb = tpl.labels;
    if (Array.isArray(lb) && lb.length === n + 1) {
      base = lb.slice(0, n).map(String);
      apex = String(lb[n]);
    } else if (lb && typeof lb === 'object' && Array.isArray(lb.base) && lb.base.length === n) {
      base = lb.base.map(String);
      if (lb.apex !== undefined) {
        if (typeof lb.apex !== 'string') {
          return {
            errors: ['pyramid 模板的 labels.apex 必须是顶点名字符串（如 "P"）'],
            objects,
            constraints,
          };
        }
        apex = lb.apex;
      }
    } else {
      return {
        errors: [
          `pyramid 模板的 labels 应写 { "base": [${n} 个顶点名], "apex": "P" }（sides=${n}）`,
        ],
        objects,
        constraints,
      };
    }
  }
  const all = [...base, apex];
  if (new Set(all).size !== n + 1 || all.some((x) => !x.trim())) {
    return {
      errors: ['pyramid 模板的 labels 必须是 n+1 个互不相同的非空顶点名'],
      objects,
      constraints,
    };
  }

  const pts = regularBase(n, s);
  for (let i = 0; i < n; i++) {
    objects.push({
      type: 'point3',
      id: base[i],
      label: subLabel(base[i]),
      at: [pts[i][0], pts[i][1], 0],
    });
  }
  objects.push({
    type: 'point3',
    id: apex,
    label: subLabel(apex),
    at: [0, 0, round3(hgt)],
  });

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    objects.push({ type: 'edge3', id: `${base[i]}${base[j]}`, a: base[i], b: base[j] });
    objects.push({ type: 'edge3', id: `${apex}${base[i]}`, a: apex, b: base[i] });
  }
  const faces: string[][] = [
    [...base],
    ...Array.from({ length: n }, (_, i) => [apex, base[i], base[(i + 1) % n]]),
  ];
  for (const f of faces) {
    objects.push({ type: 'face3', id: `face${f.join('')}`, points: f, opacity: 0.45 });
  }

  constraints.push({ type: 'equal-length', a: [base[0], base[1]], b: [base[1], base[2]] });
  constraints.push({ type: 'equal-length', a: [apex, base[0]], b: [apex, base[1]] });

  return { errors: [], objects, constraints };
}

/**
 * 等腰梯形沿 BE 翻折骨架（经典「翻折题」模板）。几何条件固定为
 * 等腰梯形 ABCD：BC ∥ AD、BC = AD/2、∠A = 60°、E 为 AD 中点，
 * 将 △ABE 沿 BE 折起到 △A₁BE（默认折起角 90°，即平面 A₁BE ⊥ 平面 BCDE）。
 *
 * 模型写法：
 * {
 *   "kind": "foldTrapezoid",
 *   "size": 2,           可省，BC 长（默认 2；此时 AD=4、梯形高=√3）
 *   "deg": 90,           可省，折起角，默认 90
 *   "midpoints": true    可省，默认 true：顺带生成 O（BE 中点）、F（DE 中点）
 * }
 * 固定 id：A（隐藏的折前点）、B、C、D、E、A₁(即 "A1")、O、F。
 * 已生成棱：BC、CD、DE、EB、A1B、A1E；面：faceBCDE、faceA1BE；并自带 fold 声明。
 * 模型不要再定义这些对象，只引用它们；P 等点用 derive（section 等）补。
 */
function expandFoldTrapezoid(tpl: any): TemplateExpand3D {
  const errors: string[] = [];
  const objects: any[] = [];
  const constraints: any[] = [];

  const s = isFinite(tpl.size) && Number(tpl.size) > 0 ? Number(tpl.size) : 2;
  const dval = tpl.deg === undefined ? 90 : Number(tpl.deg);
  if (!isFinite(dval) || dval <= 0 || dval >= 180) {
    return {
      errors: ['foldTrapezoid 模板的 deg 必须是 0~180 之间的数字（度），默认 90'],
      objects,
      constraints,
    };
  }
  const withMid = tpl.midpoints !== false;
  // 梯形高 = (AD − BC)/2 × tan60° = (s/2)·√3
  const h = round3((s * Math.sqrt(3)) / 2);

  objects.push({
    type: 'point3',
    id: 'A',
    label: 'A',
    at: [round3(-s / 2), h, 0],
    hidden: true, // 折前位置不画，图上只出现折后的 A₁
  });
  objects.push({ type: 'point3', id: 'B', label: 'B', at: [0, 0, 0] });
  objects.push({ type: 'point3', id: 'C', label: 'C', at: [round3(s), 0, 0] });
  objects.push({ type: 'point3', id: 'D', label: 'D', at: [round3((3 * s) / 2), h, 0] });
  objects.push({ type: 'point3', id: 'E', label: 'E', at: [round3(s / 2), h, 0] });
  objects.push({
    type: 'point3',
    id: 'A1',
    label: 'A₁',
    derive: { kind: 'fold', of: 'A', crease: ['B', 'E'], deg: dval },
  });
  if (withMid) {
    objects.push({ type: 'point3', id: 'O', label: 'O', derive: { kind: 'midpoint', a: 'B', b: 'E' } });
    objects.push({ type: 'point3', id: 'F', label: 'F', derive: { kind: 'midpoint', a: 'D', b: 'E' } });
  }

  const edges: [string, string][] = [
    ['B', 'C'],
    ['C', 'D'],
    ['D', 'E'],
    ['E', 'B'],
    ['A1', 'B'],
    ['A1', 'E'],
  ];
  for (const [a, b] of edges) objects.push({ type: 'edge3', id: `${a}${b}`, a, b });
  objects.push({ type: 'face3', id: 'faceBCDE', points: ['B', 'C', 'D', 'E'], opacity: 0.3 });
  objects.push({ type: 'face3', id: 'faceA1BE', points: ['A1', 'B', 'E'], opacity: 0.45 });

  // 模板坐标按定义算出来，因此这些题面条件天然成立，交给体检器复核
  constraints.push({ type: 'parallel-lines', a: ['B', 'C'], b: ['A', 'D'] });
  constraints.push({ type: 'equal-length', a: ['A', 'E'], b: ['E', 'D'] });
  constraints.push({ type: 'equal-length', a: ['A', 'B'], b: ['B', 'E'] });

  const fold = { crease: ['B', 'E'], moving: ['A1', 'B', 'E'], deg: dval };
  return { errors: [], objects, constraints, fold };
}

/* ------------------------------------------------------------------ */
/* 对外入口                                                             */
/* ------------------------------------------------------------------ */

export function expandTemplate2D(tpl: any, modelObjects: any[]): TemplateExpand2D {
  const empty: TemplateExpand2D = { errors: [], objects: [], constraints: [] };
  if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) {
    return { ...empty, errors: ['template 必须是一个对象'] };
  }
  let result: TemplateExpand2D;
  if (tpl.kind === 'triangle') result = expandTriangle(tpl);
  else if (tpl.kind === 'circle') result = expandCircle(tpl);
  else {
    return {
      ...empty,
      errors: [
        `template.kind 未知 "${tpl.kind}"，2D 可选：${TEMPLATE_KINDS_2D.join(' / ')}；立体几何用 3D 模板（${TEMPLATE_KINDS_3D.join(' / ')}）`,
      ],
    };
  }
  if (result.errors.length > 0) return result;
  const hits = idCollisions(
    result.objects.map((o) => o.id),
    modelObjects,
  );
  if (hits.length > 0) {
    return {
      ...result,
      errors: [
        `模板生成的 id 与 objects 里的对象重名：${hits.join('、')}。模板已经生成这些点/线了，` +
          '你的 objects 里不要再定义同名对象；要引用它们直接写 id（如 "from": "A"）',
      ],
    };
  }
  return result;
}

export function expandTemplate3D(tpl: any, modelObjects: any[]): TemplateExpand3D {
  const empty: TemplateExpand3D = { errors: [], objects: [], constraints: [] };
  if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) {
    return { ...empty, errors: ['template 必须是一个对象'] };
  }
  let result: TemplateExpand3D;
  if (tpl.kind === 'cube') result = expandCube(tpl);
  else if (tpl.kind === 'tetrahedron') result = expandTetrahedron(tpl);
  else if (tpl.kind === 'prism') result = expandPrism(tpl);
  else if (tpl.kind === 'pyramid') result = expandPyramid(tpl);
  else if (tpl.kind === 'foldTrapezoid') result = expandFoldTrapezoid(tpl);
  else {
    return {
      ...empty,
      errors: [
        `template.kind 未知 "${tpl.kind}"，3D 可选：${TEMPLATE_KINDS_3D.join(' / ')}；平面图形用 2D 模板（triangle / circle）`,
      ],
    };
  }
  if (result.errors.length > 0) return result;
  const hits = idCollisions(
    result.objects.map((o) => o.id),
    modelObjects,
  );
  if (hits.length > 0) {
    return {
      ...result,
      errors: [
        `模板生成的 id 与 objects 里的对象重名：${hits.join('、')}。模板已经生成这些顶点/棱/面了，` +
          '你的 objects 里不要再定义同名对象；要引用它们直接写 id（如棱 "AB"、点 "A1"）',
      ],
    };
  }
  return result;
}
