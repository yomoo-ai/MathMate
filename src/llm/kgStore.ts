/**
 * kgStore.ts —— 知识点图谱的数据层
 *
 * 知识点本来只在打开抽屉时请求一次，用完就扔（缓存在内存 Map 里）。
 * 图谱要的是「跨题累积」：同一个知识点在不同题里反复出现，共现的知识点
 * 之间有语义关联——这些只能靠长期存储。
 *
 * 三条原则：
 *
 *   1. **节点按名字归一化去重**。模型会把同一个东西写成「勾股定理」
 *      「勾股定理 」「勾股定理（毕达哥拉斯定理）」，不归一化的话图谱会
 *      长出一堆孤立的重名节点，比没有图谱更误导。
 *
 *   2. **边用「同题共现」，不用模型额外判断关系**。同一道题里出现的知识点
 *      必然在解法上相关，这是零成本又不会错的信号。代价是边只能表达
 *      "相关"、表达不了"前置/因果"——但对复习图谱来说"相关"已经够用。
 *
 *   3. **计数只算一次**。同一道题反复打开知识点抽屉（有缓存，但仍可能
 *      重算）不能把计数刷上去，否则节点大小失真。所以节点和边都记着
 *      「哪些题贡献过」。
 */

const STORE_KEY = 'mm-kg-v1';
const SCHEMA_VERSION = 1;
/** 节点上限：超过就丢最久没出现、且只出现过一次的节点（长尾清理） */
const MAX_NODES = 600;
/** 边上限 */
const MAX_EDGES = 3000;
/** 每个节点记住多少道相关题（用于点击后列题） */
const MAX_PROBLEMS = 30;
/** 最多缓存多少条边的「关系说明」（用户点过才产生，按时间淘汰最久的） */
const MAX_NOTES = 300;
/** 关系说明三段各自的长度上限（与 llm/kgRelation.ts 保持一致，这里是兜底防线） */
const NOTE_LINK_MAX = 60;
const NOTE_USE_MAX = 90;
const NOTE_MISUSE_MAX = 60;

export interface KgProblemRef {
  /** 题面去重键（题面文字 hash 后的短串） */
  key: string;
  title: string;
  at: number;
  /** 对应题本条目 id（题没存进题本时为空，此时详情里不给跳转） */
  entryId?: string;
}

export interface KgNode {
  /** 归一化后的唯一键 */
  key: string;
  /** 展示名（用第一次出现的写法） */
  name: string;
  formula: string;
  use: string;
  pitfall: string;
  chapter: string;
  /** 出现在多少道题里 */
  count: number;
  lastAt: number;
  problems: KgProblemRef[];
}

/**
 * 边上的关系说明：用户点开连线时由模型生成，缓存在这里避免每次点都花钱。
 *
 * count 记的是「生成时这条边共现了多少道题」。之后有新题让 count 变大，
 * 旧说明可能已经没覆盖新题——UI 据此提示「有新题加入，可刷新」，但不自动重算。
 */
export interface KgEdgeNote {
  /** 通用衔接：这两点通常怎么接力 */
  link: string;
  /** 结合共现题的具体配合（可能为空） */
  use: string;
  /** 常见误用 / 易混点 */
  misuse: string;
  at: number;
  count: number;
}

export interface KgEdge {
  /** 两端节点 key，字典序小的在前——保证 a|b 唯一 */
  a: string;
  b: string;
  /** 共现题数 */
  count: number;
  /** 贡献过这条边的题（判重 + 列题） */
  problems: KgProblemRef[];
  /** 关系说明（模型按需生成，缓存） */
  note?: KgEdgeNote;
}

export interface KgData {
  v: number;
  nodes: KgNode[];
  edges: KgEdge[];
}

function emptyData(): KgData {
  return { v: SCHEMA_VERSION, nodes: [], edges: [] };
}

/**
 * 知识点名归一化：全角转半角、去空白、去"的地得"、去首尾标点与括号内容。
 *
 * 括号内容尤其要处理：模型爱写「勾股定理（毕达哥拉斯定理）」，同一题里
 * 另一处又写「勾股定理」，不剥括号就是两个节点。
 */
export function kgKey(name: string): string {
  let s = name
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s的地得]/g, '')
    .replace(/^[、，,。.；;：:·\-—]+|[、，,。.；;：:·\-—]+$/g, '');
  s = s.trim();
  // 归一化后太短的（比如只剩一个标点）没有区分度，直接返回原名防止撞成同一个
  return s.length >= 2 ? s : name.trim();
}

/** 题面去重键：FNV-1a 后接长度，够散够短，不把整段题面存进每条题目引用里 */
export function problemKey(prompt: string): string {
  const s = prompt.trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(36)}-${s.length.toString(36)}`;
}

export function loadKg(): KgData {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return emptyData();
    const obj: unknown = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return emptyData();
    const d = obj as Partial<KgData>;
    if (!Array.isArray(d.nodes) || !Array.isArray(d.edges)) return emptyData();
    // 逐条校验：坏一条只丢一条，别整份数据作废
    const nodes = d.nodes.filter(
      (n): n is KgNode =>
        !!n && typeof n === 'object' && typeof n.key === 'string' && typeof n.name === 'string',
    );
    const edges = d.edges.filter(
      (e): e is KgEdge =>
        !!e && typeof e === 'object' && typeof e.a === 'string' && typeof e.b === 'string',
    );
    // 老数据可能缺字段，补齐后再用
    for (const n of nodes) {
      n.count = Number(n.count) || 0;
      n.lastAt = Number(n.lastAt) || 0;
      n.chapter = typeof n.chapter === 'string' ? n.chapter : '';
      n.formula = typeof n.formula === 'string' ? n.formula : '';
      n.use = typeof n.use === 'string' ? n.use : '';
      n.pitfall = typeof n.pitfall === 'string' ? n.pitfall : '';
      n.problems = Array.isArray(n.problems) ? n.problems : [];
    }
    for (const e of edges) {
      e.count = Number(e.count) || 0;
      e.problems = Array.isArray(e.problems) ? e.problems : [];
      // note 是后加字段：老数据没有；坏掉的 note 只丢 note 不丢边
      const nt = e.note as unknown;
      if (nt && typeof nt === 'object') {
        const o = nt as Record<string, unknown>;
        const link = typeof o.link === 'string' ? o.link.slice(0, NOTE_LINK_MAX) : '';
        const use = typeof o.use === 'string' ? o.use.slice(0, NOTE_USE_MAX) : '';
        const misuse = typeof o.misuse === 'string' ? o.misuse.slice(0, NOTE_MISUSE_MAX) : '';
        if (link || use || misuse) {
          e.note = {
            link,
            use,
            misuse,
            at: Number(o.at) || 0,
            count: Number(o.count) || 0,
          };
        } else {
          delete e.note;
        }
      } else {
        delete e.note;
      }
    }
    return { v: SCHEMA_VERSION, nodes, edges };
  } catch {
    return emptyData();
  }
}

function persist(data: KgData): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(data));
  } catch (e) {
    console.warn('[知识图谱] 写入失败，可能是浏览器存储已满：', e);
  }
}

/** 长尾清理：节点超限时，先丢「只出现过一次且最久没出现」的，再丢边 */
function prune(data: KgData): void {
  if (data.nodes.length > MAX_NODES) {
    const sorted = [...data.nodes].sort((x, y) => {
      if (x.count !== y.count) return x.count - y.count;
      return x.lastAt - y.lastAt;
    });
    const drop = new Set(sorted.slice(0, data.nodes.length - MAX_NODES).map((n) => n.key));
    data.nodes = data.nodes.filter((n) => !drop.has(n.key));
    data.edges = data.edges.filter((e) => !drop.has(e.a) && !drop.has(e.b));
  }
  if (data.edges.length > MAX_EDGES) {
    data.edges.sort((x, y) => y.count - x.count);
    data.edges = data.edges.slice(0, MAX_EDGES);
  }
}

export interface RecordKnowledgeInput {
  points: Array<{ name: string; formula?: string; use?: string; pitfall?: string }>;
  chapter?: string;
  /** 题面原文，用来生成去重键 */
  prompt: string;
  title: string;
  /** 题本条目 id（有就存，点图谱里的题能直接跳回题本） */
  entryId?: string;
}

/**
 * 记一道题的知识点。
 *
 * 返回值：本次是否有新增内容（false = 这道题之前已记过，什么都没变）。
 * 调用方可以据此决定要不要重绘图谱。
 */
export function recordKnowledge(input: RecordKnowledgeInput): { data: KgData; changed: boolean } {
  const data = loadKg();
  const pKey = problemKey(input.prompt);
  const now = Date.now();
  const ref: KgProblemRef = {
    key: pKey,
    title: input.title.slice(0, 40),
    at: now,
    entryId: input.entryId,
  };

  // 本题的节点 key 集合（去重后，供两两连边）
  const keys: string[] = [];
  let changed = false;

  for (const pt of input.points) {
    const name = (pt.name ?? '').trim();
    if (!name) continue;
    const key = kgKey(name);
    if (!key) continue;

    let node = data.nodes.find((n) => n.key === key);
    if (!node) {
      node = {
        key,
        name: name.slice(0, 20),
        formula: (pt.formula ?? '').slice(0, 120),
        use: (pt.use ?? '').slice(0, 160),
        pitfall: (pt.pitfall ?? '').slice(0, 120),
        chapter: input.chapter ?? '',
        count: 0,
        lastAt: now,
        problems: [],
      };
      data.nodes.push(node);
      changed = true;
    }

    // 同一道题只算一次：靠 problems 里的题面键判重
    const already = node.problems.some((p) => p.key === pKey);
    if (!already) {
      node.count += 1;
      node.problems.push(ref);
      if (node.problems.length > MAX_PROBLEMS) node.problems = node.problems.slice(-MAX_PROBLEMS);
      changed = true;
    }
    // 描述用最新的（模型换一次说辞可能更准），但不覆盖成空
    if (pt.formula) node.formula = pt.formula.slice(0, 120);
    if (pt.use) node.use = pt.use.slice(0, 160);
    if (pt.pitfall) node.pitfall = pt.pitfall.slice(0, 120);
    if (input.chapter && !node.chapter) node.chapter = input.chapter;
    node.lastAt = now;

    if (!keys.includes(key)) keys.push(key);
  }

  // 同题共现：两两连边
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const [a, b] = keys[i] < keys[j] ? [keys[i], keys[j]] : [keys[j], keys[i]];
      let edge = data.edges.find((e) => e.a === a && e.b === b);
      if (!edge) {
        edge = { a, b, count: 0, problems: [] };
        data.edges.push(edge);
        changed = true;
      }
      if (!edge.problems.some((p) => p.key === pKey)) {
        edge.count += 1;
        edge.problems.push(ref);
        if (edge.problems.length > MAX_PROBLEMS) edge.problems = edge.problems.slice(-MAX_PROBLEMS);
        changed = true;
      }
    }
  }

  prune(data);
  persist(data);
  return { data, changed };
}

/** 按两端 key 找边（顺序无关：传 A,B 或 B,A 都行） */
export function getEdge(data: KgData, a: string, b: string): KgEdge | undefined {
  const [x, y] = a < b ? [a, b] : [b, a];
  return data.edges.find((e) => e.a === x && e.b === y);
}

/**
 * 写入一条边的关系说明（缓存）。
 * 边不存在、或者三段全空时不写；超过 MAX_NOTES 条时淘汰最久没生成的那条。
 */
export function setEdgeNote(
  a: string,
  b: string,
  rel: { link?: string; use?: string; misuse?: string; count?: number; at?: number },
): KgData {
  const data = loadKg();
  const [x, y] = a < b ? [a, b] : [b, a];
  const edge = data.edges.find((e) => e.a === x && e.b === y);
  if (!edge) return data;
  const link = (rel.link ?? '').trim().slice(0, NOTE_LINK_MAX);
  const use = (rel.use ?? '').trim().slice(0, NOTE_USE_MAX);
  const misuse = (rel.misuse ?? '').trim().slice(0, NOTE_MISUSE_MAX);
  if (!link && !use && !misuse) return data;
  edge.note = {
    link,
    use,
    misuse,
    at: Number(rel.at) || Date.now(),
    count: Math.max(0, Number(rel.count) || 0),
  };
  trimNotes(data);
  persist(data);
  return data;
}

/** 说明条数超限时丢最旧的（按生成时间） */
function trimNotes(data: KgData): void {
  const withNote = data.edges.filter((e) => e.note);
  if (withNote.length <= MAX_NOTES) return;
  withNote.sort((p, q) => (p.note!.at || 0) - (q.note!.at || 0));
  for (const e of withNote.slice(0, withNote.length - MAX_NOTES)) delete e.note;
}

/** 删一个节点（连带它的边）。图谱里偶尔会混进模型编出来的假知识点 */
export function removeKgNode(key: string): KgData {
  const data = loadKg();
  data.nodes = data.nodes.filter((n) => n.key !== key);
  data.edges = data.edges.filter((e) => e.a !== key && e.b !== key);
  persist(data);
  return data;
}

export function clearKg(): KgData {
  const d = emptyData();
  persist(d);
  return d;
}

/** 统计：给面板标题用 */
export function kgStats(data: KgData): { nodes: number; edges: number; heavy: number } {
  return {
    nodes: data.nodes.length,
    edges: data.edges.length,
    heavy: data.nodes.filter((n) => n.count >= 3).length,
  };
}
