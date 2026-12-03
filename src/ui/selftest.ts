/**
 * selftest.ts —— 讲解页的「✎ 自测这道题」
 *
 * 为什么折叠在讲解下方而不是独立页面：学生看完讲解想立刻验证自己懂没懂，
 * 眼睛不该离开这道题。折叠起来是为了不打扰不想自测的人——不点就完全不存在。
 *
 * 判题逻辑全在 llm/grader.ts，这里只负责三件事：
 *   1. 收集当前题的上下文（题面 / 步骤 / 读数 / 已核验事实 / 场景快照）
 *   2. 把判题结果翻译成人话的卡片
 *   3. 把「判错了」反馈出去（写错题库）
 *
 * 一个刻意的设计：快速通道判对之后仍然给一个「让模型复核」的按钮。
 * 数值命中读数有极小的误判可能（学生答的 4 恰好等于另一条边长），
 * 给一个复核入口，学生就不会被一个不透明的结论困住。
 */

import { gradeAnswer, type GradeResult, type ReadoutValue } from '../llm/grader';
import type { FactSheet } from '../llm/factSheet';
import type { StepDef } from '../protocol/scene';
import { renderMathText, escapeHtml } from './mathText';

export interface SelfTestContext {
  title: string;
  prompt: string;
  steps: StepDef[];
  readouts: ReadoutValue[];
  facts: FactSheet;
  /** 场景 JSON 原文——判错写错题库时要存快照 */
  sceneJson: string;
  chapter?: string;
  notebookId?: string;
}

export interface SelfTestController {
  /** 切换题目时调用。传 null 表示当前没有可自测的题 */
  setContext(ctx: SelfTestContext | null): void;
  /** 有 Key 才能走模型通道；无 Key 时只做数值快速通道 */
  setHasKey(has: boolean): void;
  /** 收起并清空（切题、进视频时用） */
  reset(): void;
}

const VERDICT_TEXT: Record<GradeResult['verdict'], string> = {
  right: '✓ 答对了',
  partial: '△ 思路对，但还没到位',
  wrong: '✗ 答案不对',
};

export function mountSelfTest(
  root: HTMLElement,
  handlers: {
    /** 判完（含快速通道）后回调，调用方负责写错题库 */
    onGraded(ctx: SelfTestContext, answer: string, result: GradeResult): void;
  },
): SelfTestController {
  let ctx: SelfTestContext | null = null;
  let hasKey = true;
  let busy = false;
  /** 上一轮是不是快速通道判的——决定是否显示「让模型复核」 */
  let lastWasFast = false;
  let lastAnswer = '';

  const body = root.querySelector<HTMLElement>('#st-body')!;
  const toggle = root.querySelector<HTMLButtonElement>('#st-toggle')!;
  const input = root.querySelector<HTMLInputElement>('#st-answer')!;
  const submit = root.querySelector<HTMLButtonElement>('#st-submit')!;
  const resultEl = root.querySelector<HTMLElement>('#st-result')!;
  const recheck = root.querySelector<HTMLButtonElement>('#st-recheck')!;
  const keyNote = root.querySelector<HTMLElement>('#st-keynote')!;

  function setBusy(v: boolean, text = ''): void {
    busy = v;
    submit.disabled = v;
    submit.textContent = v ? text || '判题中…' : '提交';
    input.disabled = v;
  }

  function renderResult(r: GradeResult, answer: string): void {
    const parts: string[] = [
      `<div class="st-verdict ${r.verdict}">${VERDICT_TEXT[r.verdict]}</div>`,
      `<div class="st-row"><span class="st-k">标准答案</span><span class="st-v">${renderMathText(
        r.expected,
      )}</span></div>`,
    ];
    if (r.reason) {
      parts.push(
        `<div class="st-row"><span class="st-k">${r.verdict === 'right' ? '为什么对' : '错在哪'}</span><span class="st-v">${renderMathText(
          r.reason,
        )}</span></div>`,
      );
    }
    if (r.hint) {
      parts.push(
        `<div class="st-row st-hint-row"><span class="st-k">提示</span><span class="st-v">${renderMathText(
          r.hint,
        )}</span></div>`,
      );
    }
    parts.push(
      `<div class="st-src">${
        r.via === 'fast' ? '已与图中实时读数核对' : '由模型批改'
      }${answer.trim() ? ` · 你的答案：${escapeHtml(answer.trim().slice(0, 60))}` : ''}</div>`,
    );
    resultEl.innerHTML = parts.join('');
    resultEl.hidden = false;
    // 快速通道判对给复核入口；模型判的就不用了
    lastWasFast = r.via === 'fast';
    recheck.hidden = !lastWasFast;
  }

  async function run(): Promise<void> {
    if (!ctx || busy) return;
    const answer = input.value.trim();
    if (!answer) {
      input.focus();
      input.classList.add('shake');
      setTimeout(() => input.classList.remove('shake'), 400);
      return;
    }
    lastAnswer = answer;
    resultEl.hidden = true;
    recheck.hidden = true;
    setBusy(true);
    try {
      const r = await gradeAnswer({
        prompt: ctx.prompt,
        answer,
        steps: ctx.steps,
        readouts: ctx.readouts,
        facts: ctx.facts,
      });
      renderResult(r, answer);
      handlers.onGraded(ctx, answer, r);
    } catch (err) {
      const msg = (err as Error).message || '判题失败';
      resultEl.innerHTML = `<div class="st-verdict wrong">判题没成功</div>
        <div class="st-row"><span class="st-v">${escapeHtml(msg)}</span></div>`;
      resultEl.hidden = false;
    } finally {
      setBusy(false);
    }
  }

  /** 快速通道判对后的复核：绕过 gradeFast，直接走模型 */
  async function recheckByModel(): Promise<void> {
    if (!ctx || busy) return;
    setBusy(true, '复核中…');
    try {
      const r = await gradeAnswer(
        {
          prompt: ctx.prompt,
          answer: lastAnswer,
          steps: ctx.steps,
          readouts: ctx.readouts,
          facts: ctx.facts,
        },
        { skipFast: true },
      );
      renderResult(r, lastAnswer);
      handlers.onGraded(ctx, lastAnswer, r);
    } catch (err) {
      resultEl.innerHTML = `<div class="st-verdict wrong">复核没成功</div>
        <div class="st-row"><span class="st-v">${escapeHtml((err as Error).message)}</span></div>`;
      resultEl.hidden = false;
    } finally {
      setBusy(false);
    }
  }

  toggle.addEventListener('click', () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    root.classList.toggle('open', open);
    if (open) setTimeout(() => input.focus(), 30);
  });

  submit.addEventListener('click', () => void run());
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void run();
    }
  });
  recheck.addEventListener('click', () => void recheckByModel());

  const api: SelfTestController = {
    setContext(next) {
      ctx = next;
      input.value = '';
      resultEl.hidden = true;
      resultEl.innerHTML = '';
      recheck.hidden = true;
      lastWasFast = false;
      lastAnswer = '';
      const disabled = !next;
      submit.disabled = disabled;
      input.disabled = disabled;
      // 无讲解的题也能判，但只靠读数 + 事实，准确率有限——先讲清楚
      keyNote.textContent = next && next.steps.length === 0
        ? '这道题还没有分步讲解，判题只能依据题目条件和图中读数，准确率有限。'
        : '';
      keyNote.hidden = !keyNote.textContent;
      if (next && !hasKey) {
        // 没 Key 时快速通道仍可用（纯数字答案）
        keyNote.textContent = '没填 API Key：只有纯数字答案能自动核对，其它答案无法批改。';
        keyNote.hidden = false;
      }
    },
    setHasKey(v) {
      hasKey = v;
    },
    reset() {
      body.hidden = true;
      root.classList.remove('open');
      api.setContext(null);
    },
  };

  api.setContext(null);
  return api;
}
