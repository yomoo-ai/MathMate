/**
 * handwriting.ts —— 手写解答过程的「识别 → 批改」两步流程
 *
 * 为什么分两步而不是一步（这是本模块最重要的设计决定）：
 *   一步走完（模型看图直接给结论）省一次调用，但出错时**分不清是读错了还是判错了**。
 *   学生收到"你把 2 写成了 3"这种批评，其实是识别错，比不批改更伤人。
 *   拆开之后，中间那一步「识别稿」摊给学生看，读错了当场就能改，
 *   改完再批 —— 错误被挡在批改之前，而不是混进结论里。
 *
 * 两步的代价与盲区（诚实记录）：
 *   第二步看不到原图，只能依据识别稿。所以如果第一步**漏掉整行**（不是读错），
 *   第二步无从发现。对策是转录指令里强制"逐行、不许合并、空白也要说明"，
 *   并在界面上显示识别到的行数 —— 学生自己数一遍就知道有没有少。
 */

import type { StepDef } from '../protocol/scene';
import type { FactSheet } from './factSheet';
import type { GradeResult, ReadoutValue, Verdict } from './grader';
import { callChat, visionChat, type ProgressFn } from './stub';
import { parseJsonLoose } from '../protocol/jsonRepair';

// ---------------------------------------------------------------
// 第一步：转录
// ---------------------------------------------------------------

/**
 * 转录指令。
 *
 * 「不纠正、不补全、不评价」这三条是铁律：模型的默认倾向是"帮学生改对"，
 * 一旦它顺手把错的地方写对，第二步就永远查不出这个错——等于把学生的真实
 * 错误抹掉，这是这个功能最容易犯又最难发现的错误。
 */
const WORK_TRANSCRIBE_PROMPT = `你是数学作业的忠实转录员。图片是学生手写的解题过程（可能 1~2 页）。

任务：把学生写的每一行原样转成文字，一行一行列出。

硬性要求：
1. **只转录，不纠正、不补全、不评价对错**。学生写错了就照着错的原样抄下来——
   批改是下一步的事，你替它改对了，这一步就白做了。
2. **逐行输出**：学生在纸上换一行，你就出一条 line，绝不把多行合并成一条。
3. 数学式子用**普通文本**写，不要用 LaTeX——学生要能看懂、能直接改：
   分式写 (a)/(b)，乘号写 *，平方写 ^2，根号写 sqrt(3)，角写 ∠ABC，
   三角形写 △ABC，度数写 60°，下标写 a1。文字说明（"因为""所以""得"）照抄中文。
4. 看不清、有涂改、被裁掉、有歧义的地方，写成 ⟦看不清⟧，并把 confidence 标成 "low"。
   **绝对不要猜一个看起来合理的值**——猜错的代价比承认看不清大得多。
5. 一个位置有多个可能读法时，写在 note 里（如"也可能读作 a1"），不要二选一。
6. 姓名、学号、日期、页码等与解题无关的内容不要转录。
7. 空白区域不要编造内容；如果整页都没有可读内容，lines 返回空数组。
8. 按纸面从上到下的顺序输出；两页时先第一页再第二页。

只输出 JSON：
{"lines":[{"text":"这一行的内容","confidence":"high","note":""}],"unreadable":0}`;

/** 识别稿的一行 */
export interface WorkLine {
  text: string;
  /** 模型自己觉得没把握（⛳ 界面会标黄，提示学生重点核对） */
  unsure: boolean;
  note?: string;
}

export interface WorkTranscript {
  lines: WorkLine[];
  /** 拼好的纯文本，供批改与存库 */
  text: string;
  /** 没把握的行号（从 1 开始），界面用来做"点一下跳过去" */
  unsureLines: number[];
  /** 模型自报看不清的处数 */
  unreadable: number;
}

const UNSURE_MARK = /⟦|看不清|不确定|无法辨认|涂改/;

function lineTextOf(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    for (const k of ['text', 'content', 'line', 'latex', 'value']) {
      if (typeof o[k] === 'string') return (o[k] as string).trim();
    }
  }
  return '';
}

/**
 * 把模型输出洗成识别稿。任何形状都得能兜住——
 * 模型可能给 {lines:[{text}]}、{lines:["..."]}、裸数组，甚至直接给一段纯文本。
 */
export function normalizeTranscript(raw: unknown, imageCount = 1): WorkTranscript {
  let obj: unknown = raw;
  if (typeof obj === 'string') {
    try {
      obj = parseJsonLoose(obj);
    } catch {
      obj = null;
    }
  }

  let items: unknown[] = [];
  let unreadable = 0;
  if (Array.isArray(obj)) {
    items = obj;
  } else if (obj && typeof obj === 'object') {
    const o = obj as Record<string, unknown>;
    if (Array.isArray(o.lines)) items = o.lines;
    else if (typeof o.lines === 'string') items = o.lines.split('\n');
    else if (typeof o.text === 'string') items = o.text.split('\n');
    const u = Number(o.unreadable);
    if (isFinite(u) && u > 0) unreadable = Math.min(99, Math.round(u));
  } else if (typeof raw === 'string') {
    // 完全没给 JSON：整段当文本，按行切
    items = raw.split('\n');
  }

  const lines: WorkLine[] = [];
  for (const it of items) {
    const text = lineTextOf(it);
    if (!text) continue;
    const meta = (it && typeof it === 'object' ? it : {}) as Record<string, unknown>;
    const conf = String(meta.confidence ?? meta.certainty ?? '').toLowerCase();
    const note = typeof meta.note === 'string' ? meta.note.trim().slice(0, 80) : '';
    const unsure =
      conf === 'low' || conf === 'medium' || conf === 'lowish' || UNSURE_MARK.test(text) || note !== '';
    lines.push({ text: text.slice(0, 300), unsure, note: note || undefined });
  }

  // 行数上限：一页手写最多几十行，模型抽风刷出几百行就是它跑偏了
  const capped = lines.slice(0, 60);
  const text = capped.map((l) => l.text).join('\n');
  const unsureLines = capped.map((l, i) => (l.unsure ? i + 1 : 0)).filter((n) => n > 0);

  if (capped.length === 0) {
    throw new Error(
      `没有从照片里读出内容（${imageCount} 张）。可能是照片太暗、太糊、拍的不是解题过程，` +
        '或者手写太潦草。换一张光线足、正着拍的照片再试。',
    );
  }

  return { lines: capped, text, unsureLines, unreadable };
}

/** 第一步入口：照片 → 识别稿（只转录，不判对错） */
export async function transcribeWork(
  images: string[],
  onProgress?: ProgressFn,
  signal?: AbortSignal,
): Promise<WorkTranscript> {
  if (images.length === 0) throw new Error('还没有选照片。');
  if (images.length > 2) throw new Error('一次最多两张照片——多了模型更容易看串行。');
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError');

  // 沿用「拍照输入」面板里选定的视觉模型：同一个用户偏好，两处不必各记一份
  const preferred = localStorage.getItem('mm-vl-model') ?? 'glm-4.6v-flash';
  const raw = await visionChat(images, WORK_TRANSCRIBE_PROMPT, onProgress, preferred);
  return normalizeTranscript(raw, images.length);
}

// ---------------------------------------------------------------
// 第二步：批改
// ---------------------------------------------------------------

export type SuggestionKind = 'symbol' | 'logic' | 'layout';

export interface WorkSuggestion {
  kind: SuggestionKind;
  /** 针对第几行（从 1 开始；0 表示整体） */
  line: number;
  /** 问题是什么 */
  issue: string;
  /** 怎么写更好（符号类给 LaTeX） */
  fix: string;
}

export interface WorkLineComment {
  line: number;
  comment: string;
}

/** 手写批改的结论：在普通判题结果上多了逐行点评和书写建议 */
export interface WorkReview extends GradeResult {
  /** 第一处出错的转录行号；0 表示没找到明显错误 */
  firstErrorLine: number;
  lineComments: WorkLineComment[];
  suggestions: WorkSuggestion[];
}

export interface WorkGradeInput {
  prompt: string;
  facts: FactSheet;
  steps: StepDef[];
  readouts: ReadoutValue[];
  transcript: WorkTranscript;
}

const MAX_STEPS_CHARS = 2500;

function stepsText(steps: StepDef[]): string {
  if (steps.length === 0) return '（本题暂无分步讲解，请主要依据题目条件和已核验事实判断）';
  const full = steps.map((s, i) => `${i + 1}. ${s.title}：${s.text}`).join('\n');
  return full.length > MAX_STEPS_CHARS ? `${full.slice(0, MAX_STEPS_CHARS)}…（后略）` : full;
}

/**
 * 批改指令。
 *
 * 书写建议那部分刻意写得很克制：只允许三类、必须带行号和正确写法。
 * 不写这几条限制，模型会输出"字迹偏潦草，建议多加练习"这种谁都能说、
 * 学生也没法照着改的空话。
 */
function gradeSystemPrompt(): string {
  return `你是批改学生手写解答过程的中学数学老师。给你的是【逐行转录稿】，不是最终答案。

第一步先按标准解法核对过程，再输出结论。判题原则：
1. **过程对、答案对** → right；**思路对但某步算错/漏情况** → partial；**方向就错** → wrong。
2. 写法与标准解法不同但数学上等价，算对。
3. 证明题看逻辑是否成立，不看结论措辞。
4. expected 写标准答案，简短、带单位，不超过 30 字。
5. reason 一两句话，指出关键问题；判对就说对在哪。
6. hint 只在没判对时给：一句启发，**不要直接给答案**；判对留空。
7. firstErrorLine 填**第一处**出错的转录行号（从 1 开始）；没有明显错误填 0。

【逐行点评】
只对"确实有问题"的行给点评，最多 6 条；没问题的行不要列，不要整篇复述。

【书写建议】只允许下面三类，最多 5 条：
- symbol（符号规范）：易混写法（l 与 1、7 与 1、a 与 ∂）、漏写单位或角度符号、
  根号范围不清、分数线太短导致结构歧义、上下标写不清
- logic（推理规范）：跳步（缺"因为…所以…"）、用了定理却不说依据、直接抛结论
- layout（卷面组织）：一行写了多个等式、涂改覆盖到无法辨认、上下行不对齐、过程挤在角落

每条建议必须：指出第几行 + 问题是什么 + **正确写法**（符号类用 LaTeX，行内公式必须用 $...$ 包起来，
否则界面上会原样显示成一串反斜杠）。
禁止评价字迹美丑、书写速度、学习态度、性格——这些不是数学教学。
学生写得没问题就不要硬凑，suggestions 可以是空数组。

【铁律】
- 只依据转录稿判断，不要假设学生写了稿子上没有的步骤。
- 稿子里标了"看不清"的地方，如果它恰好是关键步骤，verdict 用 partial 并在 reason 里说明"第 N 行看不清，无法确认"，不要猜。
- 你的复算只能用题面给的条件和已证明的结论，不能因为"看起来像直角"就当直角。

只输出 JSON：
{"verdict":"right|partial|wrong","expected":"","reason":"","hint":"","firstErrorLine":0,
 "lineComments":[{"line":1,"comment":""}],
 "suggestions":[{"kind":"symbol","line":1,"issue":"","fix":""}]}`;
}

function transcriptForPrompt(t: WorkTranscript): string {
  return t.lines
    .map((l, i) => `${i + 1}| ${l.text}${l.unsure ? '（此处理解不确定）' : ''}`)
    .join('\n');
}

function userPrompt(input: WorkGradeInput): string {
  const parts: string[] = [`【题目】${input.prompt || '（无题面，只有图形）'}`, input.facts.text];
  const ro = input.readouts.filter((r) => r.value && r.value !== '—');
  if (ro.length) {
    parts.push('【场景实时读数（程序按图中参数算出，可作为核对依据）】');
    parts.push(ro.map((r) => `${r.label} = ${r.value}`).join('；'));
  }
  parts.push(`【标准解法（分步讲解）】\n${stepsText(input.steps)}`);
  parts.push(
    `【学生手写过程的转录稿（行号 | 内容，行号请直接引用）】\n${transcriptForPrompt(input.transcript)}`,
  );
  parts.push('请批改，只输出 JSON。');
  return parts.filter(Boolean).join('\n\n');
}

const KINDS: SuggestionKind[] = ['symbol', 'logic', 'layout'];

function clampLine(v: unknown, max: number): number {
  const n = Math.round(Number(v));
  if (!isFinite(n) || n <= 0) return 0;
  return Math.min(n, max);
}

/**
 * 把模型输出洗成结构。缺什么补什么，绝不让界面出现 undefined。
 * 行号一律夹到 [0, 行数]，免得模型给出第 47 行而稿子只有 12 行。
 */
export function normalizeWorkReview(
  raw: unknown,
  lineCount: number,
  fallbackExpected = '',
): WorkReview {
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

  const comments: WorkLineComment[] = [];
  const rawComments = Array.isArray(o.lineComments) ? o.lineComments : [];
  for (const c of rawComments) {
    const co = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
    const line = clampLine(co.line ?? co.n ?? co.index, lineCount);
    const comment = str(co.comment ?? co.text ?? co.note, 160);
    if (!comment) continue;
    comments.push({ line, comment });
    if (comments.length >= 6) break;
  }

  const suggestions: WorkSuggestion[] = [];
  const rawSugg = Array.isArray(o.suggestions) ? o.suggestions : [];
  for (const s of rawSugg) {
    const so = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
    const kindRaw = String(so.kind ?? so.type ?? '').toLowerCase();
    const kind = KINDS.find((k) => k === kindRaw);
    if (!kind) continue; // 白名单之外的一律丢——防止跑出"态度""字迹"这类评价
    const issue = str(so.issue ?? so.problem ?? so.comment, 140);
    const fix = str(so.fix ?? so.advice ?? so.suggestion, 140);
    if (!issue && !fix) continue;
    suggestions.push({
      kind,
      line: clampLine(so.line ?? so.n, lineCount),
      issue,
      fix,
    });
    if (suggestions.length >= 5) break;
  }

  return {
    verdict,
    expected: str(o.expected ?? o.answer ?? o.standard, 60) || fallbackExpected || '（模型未给出）',
    reason: str(o.reason ?? o.explain ?? o.comment, 200) || '（模型未说明理由）',
    hint: verdict === 'right' ? '' : str(o.hint ?? o.tip, 120),
    via: 'model',
    firstErrorLine: clampLine(o.firstErrorLine ?? o.firstError, lineCount),
    lineComments: comments,
    suggestions,
  };
}

/** 第二步入口：已确认的识别稿 → 批改结论（含逐行点评与书写建议） */
export async function gradeWork(
  input: WorkGradeInput,
  signal?: AbortSignal,
): Promise<WorkReview> {
  if (input.transcript.lines.length === 0) {
    throw new Error('识别稿是空的，没法批改。');
  }
  const raw = await callChat(
    [
      { role: 'system', content: gradeSystemPrompt() },
      { role: 'user', content: userPrompt(input) },
    ],
    undefined,
    signal,
  );
  return normalizeWorkReview(raw, input.transcript.lines.length);
}
