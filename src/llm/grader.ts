/**
 * grader.ts —— 自测判题
 *
 * 判一道题的答案对不对，看起来是个「程序比一下数字」的活，实际上不能：
 * 学生可能写 `4`、`4 平方单位`、`S=4`、`面积是 4`、`4cm²`，
 * 也可能写过程、写分数、写近似值——纯字符串比对必然误杀。
 *
 * 所以分两条通道，按「先便宜后准确」排序：
 *
 *   1. **数值快速通道**：答案能归一化成纯数字，且与场景读数（程序算出来的
 *      真值）在容差内相等 → 直接判对，一次调用都不花，瞬间出结果。
 *      注意这条通道**只用来确认"对"**：不匹配不等于错（可能只是学生写了
 *      分数或单位），一律落到模型通道复核。这样不会出现"程序说你错了但其实
 *      你是对的"这种最伤人的误判。
 *
 *   2. **模型通道**：把题面、已核验的几何事实、完整分步讲解、场景读数、
 *      学生答案一起喂给模型，让它先自己推出标准答案再比对。
 *      判题比生成图简单一个量级——不需要算任何坐标，只需要读懂讲解。
 *
 * 模型的结论永远带 `expected`（标准答案），这样即使它判错，学生也能看到
 * 「系统认为的答案是什么」，可以自己判断是不是系统错了。
 */

import { callChat } from './stub';
import { parseJsonLoose } from '../protocol/jsonRepair';
import type { FactSheet } from './factSheet';
import type { StepDef } from '../protocol/scene';

export type Verdict = 'right' | 'partial' | 'wrong';

export interface GradeResult {
  verdict: Verdict;
  /** 标准答案（简短，带单位） */
  expected: string;
  /** 对错原因，指出具体错在哪 */
  reason: string;
  /** 一句提示，不直接给答案；答对时为空串 */
  hint: string;
  /** 走了哪条通道 */
  via: 'fast' | 'model';
  /** 快速通道命中时，命中的是哪个读数（便于界面上说"和'阴影面积'一致"） */
  matchedLabel?: string;
}

/** 读数：label 用于展示，value 是场景算出来的显示值（可能带单位，如 "60.00°"） */
export interface ReadoutValue {
  label: string;
  value: string;
}

export interface GradeInput {
  /** 题目原文 */
  prompt: string;
  /** 学生答案原文 */
  answer: string;
  /** 分步讲解（可能为空） */
  steps: StepDef[];
  /** 场景读数 */
  readouts: ReadoutValue[];
  /** 已核验的几何事实 */
  facts: FactSheet;
}

/** 全角数字/符号 → 半角，方便后面统一处理 */
function toHalfWidth(s: string): string {
  return s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/[（）]/g, (ch) => (ch === '（' ? '(' : ')'));
}

/**
 * 把学生答案归一化成一个数。
 * 返回 null 表示「这不是一个能直接比对的数字」——交给模型。
 *
 * 能处理：`4`、`-2.5`、`1/2`、`4 平方单位`、`4cm²`、`S=4`、`答：4`、`60°`、`60度`。
 * 不处理：带根号、带 π、带变量的表达式——那些形式等价判断交给模型更可靠。
 */
export function parseNumericAnswer(raw: string): number | null {
  let s = toHalfWidth(raw).trim();
  if (!s) return null;

  // 去掉「答案是 / 答： / S = 」这类前缀。只在开头一小段里找，
  // 避免把 "x=4" 这种本该交给模型的整式误当成数字
  s = s.replace(/^(?:答案|答|结果|所以|因此)?\s*(?:是|为|:|：)?\s*/i, '');
  s = s.replace(/^[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*/, ''); // 单个变量名 + 等号

  // 去掉常见单位（长的先去掉，避免 "平方单位" 被 "单位" 截断）
  s = s.replace(
    /(平方厘米|平方分米|平方米|平方单位|立方厘米|立方分米|立方米|立方单位|厘米|分米|毫米|米|度|单位|cm2|cm3|cm²|cm³|cm|dm|mm|m|°|℃)$/i,
    '',
  );
  s = s.trim();

  // 千分位与多余空格
  s = s.replace(/,/g, '').replace(/\s+/g, '');

  // 分数：1/2、-3/4
  const frac = s.match(/^([+-]?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  if (frac) {
    const a = Number(frac[1]);
    const b = Number(frac[2]);
    if (isFinite(a) && isFinite(b) && b !== 0) return a / b;
    return null;
  }

  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return null;
  const v = Number(s);
  return isFinite(v) ? v : null;
}

/** 从读数显示值里抠出数字：`4.00` / `60.00°` / `3.5 cm` */
export function parseReadoutNumber(display: string): number | null {
  const m = toHalfWidth(display).match(/[-+]?(?:\d+(?:\.\d*)?|\.\d+)/);
  if (!m) return null;
  const v = Number(m[0]);
  return isFinite(v) ? v : null;
}

/** 相对容差 0.5% + 绝对容差 1e-6：够宽容差掉四舍五入，又不会把 4.1 当成 4 */
function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(Math.abs(b) * 0.005, 1e-6);
}

/**
 * 快速通道：答案数值与某个读数匹配 → right；否则 null（交给模型）。
 *
 * 只在读数存在时生效。读数本身就是程序按当前参数算出来的真值，
 * 学生答对时大概率能在这里命中——这是白捡的一次零成本判题。
 */
export function gradeFast(input: GradeInput): GradeResult | null {
  const ans = parseNumericAnswer(input.answer);
  if (ans === null) return null;
  if (input.readouts.length === 0) return null;

  for (const r of input.readouts) {
    const v = parseReadoutNumber(r.value);
    if (v === null) continue;
    if (nearlyEqual(ans, v)) {
      return {
        verdict: 'right',
        expected: `${r.label} = ${r.value}`,
        reason: `和图中「${r.label}」的实时读数一致。`,
        hint: '',
        via: 'fast',
        matchedLabel: r.label,
      };
    }
  }
  // 不匹配 ≠ 错：学生可能写了分数/根号/过程，交模型判断
  return null;
}

/** 讲解全文可能很长，判题只需要结论，截断到 2500 字足够 */
const MAX_STEPS_CHARS = 2500;

function stepsText(steps: StepDef[]): string {
  if (steps.length === 0) return '（本题暂无分步讲解，请主要依据题目条件和已核验事实判断）';
  const full = steps.map((s, i) => `${i + 1}. ${s.title}：${s.text}`).join('\n');
  return full.length > MAX_STEPS_CHARS ? `${full.slice(0, MAX_STEPS_CHARS)}…（后略）` : full;
}

function systemPrompt(): string {
  return `你是一位严谨的中学数学老师，正在批改学生的一道解答题。

你的任务：先自己从题目和标准解法里推出**标准答案**，再判断学生答案与它是否等价。

判题原则：
1. **语义等价即算对**：学生写 "4"、"4 平方单位"、"S=4"、"面积是 4" 都一样；写近似值（如 3.14 对 π）也算对，除非题目明确要求精确值。
2. **只看最终答案**：过程写法不同不影响判定；但如果题目问的是"证明/说明"，则看逻辑是否成立。
3. 三档结论：
   - right：答案正确（含形式不同但等价）
   - partial：思路方向对，但答案错、漏情况、或关键一步推错
   - wrong：答案错误或答非所问
4. expected 写标准答案，简短、带单位，不超过 30 字。
5. reason 用一两句话说明对错原因，**指出具体错在哪一步**；判对就说明对在哪。
6. hint 只在没判对时给：一句启发式提示，**不要直接给出答案**；判对时写空字符串。
7. 如果题目本身信息不足或你的推导没有把握，verdict 选 partial，并在 reason 里说明"无法确定"，不要硬判。

只输出 JSON：
{"verdict":"right|partial|wrong","expected":"","reason":"","hint":""}`;
}

function userPrompt(input: GradeInput): string {
  const parts: string[] = [`【题目】${input.prompt || '（无题面，只有图形）'}`, input.facts.text];
  const ro = input.readouts.filter((r) => r.value && r.value !== '—');
  if (ro.length) {
    parts.push(`【场景实时读数（程序按图中参数算出，可作为核对依据）】`);
    parts.push(ro.map((r) => `${r.label} = ${r.value}`).join('；'));
  }
  parts.push(`【标准解法（分步讲解）】\n${stepsText(input.steps)}`);
  parts.push(`【学生答案】${input.answer.trim()}`);
  parts.push('请批改，只输出 JSON。');
  return parts.filter(Boolean).join('\n\n');
}

/** 从模型输出里抠出结论。任何一项缺失都有兜底，不让界面出现 undefined */
function normalizeGrade(raw: unknown): GradeResult {
  let obj: unknown = raw;
  if (typeof obj === 'string') {
    try {
      obj = parseJsonLoose(obj);
    } catch {
      obj = null;
    }
  }
  const o = (obj && typeof obj === 'object' ? obj : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number): string =>
    typeof v === 'string' ? v.trim().slice(0, max) : '';
  const vRaw = String(o.verdict ?? o.result ?? '').toLowerCase();
  const verdict: Verdict =
    vRaw === 'right' || vRaw === 'correct' || vRaw === '对'
      ? 'right'
      : vRaw === 'partial' || vRaw === '部分对'
        ? 'partial'
        : 'wrong';
  return {
    verdict,
    expected: str(o.expected ?? o.answer ?? o.standard, 60) || '（模型未给出）',
    reason: str(o.reason ?? o.explain ?? o.comment, 200) || '（模型未说明理由）',
    hint: verdict === 'right' ? '' : str(o.hint ?? o.tip, 120),
    via: 'model',
  };
}

/**
 * 判题入口：先快速通道，不行再调模型。
 * 快速通道只判"对"，所以它是纯赚的——命中就省一次调用，不命中也没损失。
 *
 * `skipFast` 给「判错了？让模型复核」用：快速通道可能撞上一条恰好相等的
 * 其它读数（比如学生答的 4 正好是某条边长），复核就必须绕过它。
 */
export async function gradeAnswer(
  input: GradeInput,
  opts?: { signal?: AbortSignal; skipFast?: boolean },
): Promise<GradeResult> {
  if (!opts?.skipFast) {
    const fast = gradeFast(input);
    if (fast) return fast;
  }

  const raw = await callChat(
    [
      { role: 'system', content: systemPrompt() },
      { role: 'user', content: userPrompt(input) },
    ],
    undefined,
    opts?.signal,
  );
  return normalizeGrade(raw);
}
