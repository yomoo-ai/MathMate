/**
 * kgRelation.ts —— 知识图谱「边」的关系说明（点开连线时现算，结果缓存回边）
 *
 * 为什么单独一个模块：
 *   图谱的边是「同题共现」——只说明这两个知识点在同一道题里出现过，
 *   并不表达它们怎么配合。要让边能读出「应用」，只能让模型来补这段说明。
 *   放在单独文件里，图谱 UI 只管展示与缓存，提示词与清洗规则集中一处。
 *
 * 三条约束（都来自真实场景，不是洁癖）：
 *   1. **只依据给的材料**。只给两个知识点名字，模型会编出「用勾股定理证明相似」
 *      这种正确但空泛的套话。所以把两点的公式/用法/易错点 + 共现题的题面节选
 *      和步骤标题一起喂给它，并明确要求「看不出来就留空，别硬编」。
 *   2. **不写成因果**。共现 ≠ 因果，措辞限定为解题顺序（先用/再用/由…求…）。
 *   3. **三段封顶**。link（通用衔接）/ use（结合共现题的具体配合）/ misuse（常见误用）
 *      各有限长，存进 localStorage 不会把 5MB 配额吃光。
 */

import { callChat } from './stub';

export interface EdgeRelationInput {
  a: { name: string; formula?: string; use?: string; pitfall?: string };
  b: { name: string; formula?: string; use?: string; pitfall?: string };
  /** 共现题数 */
  count: number;
  /** 共现题（最多取 2 道，按新到旧） */
  problems: Array<{ title: string; prompt?: string; steps?: string[] }>;
}

export interface EdgeRelation {
  /** 通用衔接：这两点通常怎么接力，≤ 60 字 */
  link: string;
  /** 结合共现题的具体配合，可空，≤ 90 字 */
  use: string;
  /** 常见误用 / 易混点，≤ 60 字 */
  misuse: string;
}

const LINK_MAX = 60;
const USE_MAX = 90;
const MISUSE_MAX = 60;
/** 喂给模型的题面节选长度上限（太长既费 token 又冲淡重点） */
const PROMPT_MAX = 220;
const STEP_MAX = 6;

function text(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * 清洗模型输出：可能给对象、JSON 字符串、或者套了一层壳。
 * 字段名用别名兜底——不同模型对「衔接/误用」的英文键不稳定。
 */
export function normalizeRelation(raw: unknown): EdgeRelation {
  let obj: unknown = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return { link: '', use: '', misuse: '' };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { link: '', use: '', misuse: '' };
  }
  let o = obj as Record<string, unknown>;
  // 模型偶尔包一层：{relation:{...}} / {edge:{...}}
  for (const k of ['relation', 'edge', 'data', 'result']) {
    if (o[k] && typeof o[k] === 'object' && !Array.isArray(o[k])) {
      o = o[k] as Record<string, unknown>;
      break;
    }
  }
  return {
    link: text(o.link ?? o.relation ?? o.connection ?? o.conn, LINK_MAX),
    use: text(o.use ?? o.apply ?? o.application ?? o.usage, USE_MAX),
    misuse: text(o.misuse ?? o.pitfall ?? o.wrong ?? o.trap ?? o.warning, MISUSE_MAX),
  };
}

function systemPrompt(): string {
  return `你是一位中学数学老师，正在梳理两个知识点之间的关系，供学生在知识图谱里点开某条连线时阅读。

材料会给你：知识点 A、B 各自的名称、公式、用法、易错点；以及它们共同出现过的题（题面节选 + 步骤标题）和共现题数。

请只依据这些材料作答：
- 不要编造材料里没有的定理、数值或点；
- 材料里看不出直接关系时，use 写空字符串，不要硬编；
- 不要用「因为 A 所以 B」这种因果口吻——共现不等于因果；用解题顺序口吻（先用…再用…、由…求出…）。

输出三项：
- link：这两个知识点通常怎么衔接，一句话，不超过 50 字。
- use：结合给出的题，具体说它们在这道题里怎么配合，点名对象或步骤，不超过 80 字；看不出就写空字符串。
- misuse：学生把这两个知识点混用时的常见误用或易混点，一句话，不超过 50 字。

公式一律用 $...$ 包起来。只输出 JSON：{"link":"","use":"","misuse":""}`;
}

/** 拼用户消息（导出是为了回归能直接断言题面被截断、步骤被限制条数） */
export function buildRelationUserPrompt(input: EdgeRelationInput): string {
  const block = (tag: string, p: EdgeRelationInput['a']): string =>
    [
      `【知识点 ${tag}】${p.name || '（未命名）'}`,
      p.formula ? `公式：${p.formula}` : '',
      p.use ? `用法：${p.use}` : '',
      p.pitfall ? `易错：${p.pitfall}` : '',
    ]
      .filter(Boolean)
      .join('\n');

  const probs = input.problems.slice(0, 2).map((p, i) => {
    const lines = [`【题目 ${i + 1}】${p.title || '（无标题）'}`];
    if (p.prompt) lines.push(`题面：${p.prompt.slice(0, PROMPT_MAX)}`);
    if (p.steps?.length) {
      lines.push(`步骤：\n${p.steps.slice(0, STEP_MAX).map((s, j) => `${j + 1}. ${s}`).join('\n')}`);
    }
    return lines.join('\n');
  });

  return [
    block('A', input.a),
    block('B', input.b),
    `【共现】共 ${Math.max(0, input.count)} 道题同时用到这两个知识点`,
    ...probs,
    '请给出这两个知识点的关系说明。',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 拉取一条边的说明。失败抛错，由 UI 决定显示重试还是保留事实层。
 */
export async function requestEdgeRelation(input: EdgeRelationInput): Promise<EdgeRelation> {
  const raw = await callChat([
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: buildRelationUserPrompt(input) },
  ]);
  const rel = normalizeRelation(raw);
  if (!rel.link && !rel.use && !rel.misuse) {
    throw new Error('模型没有给出可用的关系说明');
  }
  return rel;
}
