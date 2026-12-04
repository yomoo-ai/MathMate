/**
 * selftest.ts —— 讲解页的「✎ 自测这道题」
 *
 * 为什么折叠在讲解下方而不是独立页面：学生看完讲解想立刻验证自己懂没懂，
 * 眼睛不该离开这道题。折叠起来是为了不打扰不想自测的人——不点就完全不存在。
 *
 * 有两条路可走：
 *   1. 打字答案（判题逻辑全在 llm/grader.ts）；
 *   2. 拍手写过程（识别 + 批改在 llm/handwriting.ts，分两步）。
 *
 * 本文件只负责三件事：
 *   - 收集当前题的上下文（题面 / 步骤 / 读数 / 已核验事实 / 场景快照）
 *   - 把结果翻译成人话的卡片
 *   - 把「判错了」反馈出去（写错题库）
 *
 * 一个刻意的设计：快速通道判对之后仍然给一个「让模型复核」的按钮。
 * 数值命中读数有极小的误判可能（学生答的 4 恰好等于另一条边长），
 * 给一个复核入口，学生就不会被一个不透明的结论困住。
 *
 * 手写那条路同样刻意多了一道「识别稿确认」：模型读错了字，学生改成对的再批，
 * 免得把识别错误当成自己的错误。
 */

import { gradeAnswer, type GradeResult, type ReadoutValue } from '../llm/grader';
import {
  transcribeWork,
  gradeWork,
  type WorkReview,
  type WorkSuggestion,
  type WorkTranscript,
} from '../llm/handwriting';
import { hasVisionKey } from '../llm/stub';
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

const KIND_TEXT: Record<WorkSuggestion['kind'], string> = {
  symbol: '符号',
  logic: '推理',
  layout: '卷面',
};

/** 手写照片压缩：笔画比印刷体细，留 1500px 比题目转录的 1200px 高一档 */
function readImageFile(file: File, maxEdge = 1500): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片读取失败，换一张试试。'));
    };
    img.src = url;
  });
}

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

  // 手写这条路的独立状态
  let photos: string[] = [];
  let transcript: WorkTranscript | null = null;
  let photoBusy = false;

  const body = root.querySelector<HTMLElement>('#st-body')!;
  const toggle = root.querySelector<HTMLButtonElement>('#st-toggle')!;
  const input = root.querySelector<HTMLInputElement>('#st-answer')!;
  const submit = root.querySelector<HTMLButtonElement>('#st-submit')!;
  const resultEl = root.querySelector<HTMLElement>('#st-result')!;
  const recheck = root.querySelector<HTMLButtonElement>('#st-recheck')!;
  const keyNote = root.querySelector<HTMLElement>('#st-keynote')!;

  const photoBtn = root.querySelector<HTMLButtonElement>('#st-photo-btn')!;
  const photoFile = root.querySelector<HTMLInputElement>('#st-photo-file')!;
  const photosEl = root.querySelector<HTMLElement>('#st-photos')!;
  const stageEl = root.querySelector<HTMLElement>('#st-stage')!;
  const stageTitle = root.querySelector<HTMLElement>('#st-stage-title')!;
  const stageClose = root.querySelector<HTMLButtonElement>('#st-stage-close')!;
  const tipEl = root.querySelector<HTMLElement>('#st-tip')!;
  const transcriptEl = root.querySelector<HTMLTextAreaElement>('#st-transcript')!;
  const unsureEl = root.querySelector<HTMLElement>('#st-unsure')!;
  const confirmBtn = root.querySelector<HTMLButtonElement>('#st-confirm')!;
  const retakeBtn = root.querySelector<HTMLButtonElement>('#st-retake')!;
  const workResultEl = root.querySelector<HTMLElement>('#st-work-result')!;

  function setBusy(v: boolean, text = ''): void {
    busy = v;
    submit.disabled = v;
    submit.textContent = v ? text || '判题中…' : '提交';
    input.disabled = v;
  }

  function setPhotoBusy(v: boolean): void {
    photoBusy = v;
    photoBtn.disabled = v || !ctx;
    confirmBtn.disabled = v;
    retakeBtn.disabled = v;
    transcriptEl.disabled = v;
  }

  function note(text: string): void {
    keyNote.textContent = text;
    keyNote.hidden = !text;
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

  // -------------------------------------------------------------
  // 手写过程：选图 → 识别 → 核对/修改 → 批改
  // -------------------------------------------------------------

  function renderPhotos(): void {
    photosEl.hidden = photos.length === 0;
    if (photos.length === 0) {
      photosEl.innerHTML = '';
      return;
    }
    const thumbs = photos
      .map(
        (src, i) =>
          `<div class="st-thumb"><img src="${src}" alt="手写照片 ${i + 1}" />` +
          `<button class="st-thumb-x" type="button" data-i="${i}" title="移除这张">×</button></div>`,
      )
      .join('');
    const add =
      photos.length < 2
        ? '<button class="st-thumb-add" id="st-thumb-add" type="button">＋ 再加一张</button>'
        : '';
    photosEl.innerHTML = thumbs + add;
  }

  function selectLine(n: number): void {
    const lines = transcriptEl.value.split('\n');
    let start = 0;
    for (let i = 0; i < n - 1 && i < lines.length; i++) start += lines[i].length + 1;
    const end = start + (lines[n - 1]?.length ?? 0);
    transcriptEl.focus();
    transcriptEl.setSelectionRange(start, end);
    const lh = parseFloat(getComputedStyle(transcriptEl).lineHeight) || 18;
    transcriptEl.scrollTop = Math.max(0, (n - 3) * lh);
  }

  function renderUnsure(t: WorkTranscript): void {
    if (t.unsureLines.length === 0) {
      unsureEl.hidden = true;
      unsureEl.innerHTML = '';
      return;
    }
    unsureEl.hidden = false;
    unsureEl.innerHTML =
      `<div class="st-unsure-head">这 ${t.unsureLines.length} 处模型没把握，重点核对（点一下跳到那一行）：</div>` +
      t.unsureLines
        .map((n) => {
          const line = t.lines[n - 1];
          const detail = line.note ? `${line.text} —— ${line.note}` : line.text;
          return `<button class="st-unsure-item" type="button" data-line="${n}">第 ${n} 行 · ${renderMathText(
            detail.slice(0, 90),
          )}</button>`;
        })
        .join('');
  }

  function renderWorkResult(r: WorkReview): void {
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
    if (r.lineComments.length > 0) {
      const rows = r.lineComments
        .map(
          (c) =>
            `<div class="st-line"><b>${c.line ? `第 ${c.line} 行` : '整体'}</b><span>${renderMathText(
              c.comment,
            )}</span></div>`,
        )
        .join('');
      parts.push(`<div class="st-sec">逐行点评</div>${rows}`);
    }
    if (r.suggestions.length > 0) {
      const rows = r.suggestions
        .map(
          (s) =>
            `<div class="st-sugg kind-${s.kind}">` +
            `<span class="st-kind">${KIND_TEXT[s.kind]}</span>` +
            `<b>${s.line ? `第 ${s.line} 行` : '整体'}</b>` +
            (s.issue ? `<div class="st-issue">${renderMathText(s.issue)}</div>` : '') +
            (s.fix ? `<div class="st-fix">→ ${renderMathText(s.fix)}</div>` : '') +
            '</div>',
        )
        .join('');
      parts.push(`<div class="st-sec">书写建议</div>${rows}`);
    }
    if (r.hint) {
      parts.push(
        `<div class="st-row st-hint-row"><span class="st-k">提示</span><span class="st-v">${renderMathText(
          r.hint,
        )}</span></div>`,
      );
    }
    parts.push(
      `<div class="st-src">按你确认的识别稿批改 · 共 ${transcriptEl.value.split('\n').filter((s) => s.trim()).length} 行` +
        (r.firstErrorLine ? ` · 第一处问题在第 ${r.firstErrorLine} 行` : '') +
        '</div>',
    );
    workResultEl.innerHTML = parts.join('');
    workResultEl.hidden = false;
    confirmBtn.textContent = '改完再批一次';
  }

  async function runTranscribe(): Promise<void> {
    if (!ctx || photoBusy || photos.length === 0) return;
    workResultEl.hidden = true;
    stageEl.hidden = false;
    stageTitle.textContent = '正在识别手写内容…';
    tipEl.textContent = '模型在逐行读你写的字，只负责转录、不判断对错。';
    transcriptEl.value = '';
    unsureEl.hidden = true;
    unsureEl.innerHTML = '';
    confirmBtn.textContent = '确认无误，开始批改';
    setPhotoBusy(true);
    try {
      const t = await transcribeWork(photos, (m) => {
        tipEl.textContent = m;
      });
      transcript = t;
      transcriptEl.value = t.text;
      stageTitle.textContent = `识别完成 · 共 ${t.lines.length} 行`;
      tipEl.textContent =
        '请核对识别稿：读错的地方直接改，行数对不上也要留意（少了说明漏读）。算式是普通写法，如 (1/2)*BC*AD。';
      renderUnsure(t);
      confirmBtn.focus();
    } catch (err) {
      transcript = null;
      stageTitle.textContent = '识别没成功';
      tipEl.textContent = (err as Error).message || '识别失败';
      // 失败时把稿子留空、确认按钮禁用，只能换照片重来
      confirmBtn.textContent = '确认无误，开始批改';
      confirmBtn.disabled = true;
    } finally {
      setPhotoBusy(false);
      // 失败分支里 confirmBtn 刚被禁用，这里补回正确状态
      if (!transcript) confirmBtn.disabled = true;
    }
  }

  /** 用「界面上这一版」识别稿批改——用户可能改过，行号必须与所见一致 */
  function editedTranscript(): WorkTranscript {
    const lines = transcriptEl.value
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    return {
      lines: lines.map((text) => ({ text, unsure: false })),
      text: lines.join('\n'),
      unsureLines: [],
      unreadable: transcript?.unreadable ?? 0,
    };
  }

  async function runGrade(): Promise<void> {
    if (!ctx || photoBusy) return;
    const t = editedTranscript();
    if (t.lines.length === 0) {
      transcriptEl.focus();
      transcriptEl.classList.add('shake');
      setTimeout(() => transcriptEl.classList.remove('shake'), 400);
      return;
    }
    setPhotoBusy(true);
    workResultEl.hidden = true;
    stageTitle.textContent = '正在批改…';
    tipEl.textContent = '按你确认过的识别稿批改，几秒就好。';
    try {
      const r = await gradeWork({
        prompt: ctx.prompt,
        facts: ctx.facts,
        steps: ctx.steps,
        readouts: ctx.readouts,
        transcript: t,
      });
      stageTitle.textContent = '批改完成';
      tipEl.textContent = '如果觉得哪句判得不对，改上面的识别稿再批一次。';
      renderWorkResult(r);
      handlers.onGraded(ctx, t.text, r);
    } catch (err) {
      stageTitle.textContent = '批改没成功';
      tipEl.textContent = (err as Error).message || '批改失败';
    } finally {
      setPhotoBusy(false);
    }
  }

  photoBtn.addEventListener('click', () => {
    if (!ctx) return;
    if (!hasVisionKey()) {
      note('拍照批改需要能识图的 Key：在左侧「DeepSeek API Key」或「视觉模型 Key」里填一个（填一次就会记住）。');
      return;
    }
    note('');
    photoFile.click();
  });

  photoFile.addEventListener('change', () => {
    const files = Array.from(photoFile.files ?? []);
    photoFile.value = ''; // 允许重复选同一张
    if (files.length === 0) return;
    const room = 2 - photos.length;
    const take = files.slice(0, Math.max(0, room));
    if (files.length > room) {
      note('一次最多两张：多出来的没有加。两页够用了，页数多建议分两次批。');
    }
    void (async () => {
      for (const f of take) {
        try {
          photos.push(await readImageFile(f));
        } catch (err) {
          note((err as Error).message);
        }
      }
      renderPhotos();
      if (photos.length > 0) void runTranscribe();
    })();
  });

  photosEl.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    if (target.id === 'st-thumb-add') {
      photoFile.click();
      return;
    }
    const idx = target.dataset.i;
    if (idx === undefined) return;
    const i = Number(idx);
    if (!isFinite(i)) return;
    photos.splice(i, 1);
    renderPhotos();
    if (photos.length === 0) {
      transcript = null;
      stageEl.hidden = true;
    } else {
      void runTranscribe();
    }
  });

  unsureEl.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLElement>('.st-unsure-item');
    if (!btn) return;
    const n = Number(btn.dataset.line);
    if (isFinite(n) && n > 0) selectLine(n);
  });

  confirmBtn.addEventListener('click', () => void runGrade());

  retakeBtn.addEventListener('click', () => {
    photos = [];
    transcript = null;
    renderPhotos();
    stageEl.hidden = true;
    workResultEl.hidden = true;
    workResultEl.innerHTML = '';
    photoFile.click();
  });

  stageClose.addEventListener('click', () => {
    stageEl.hidden = true;
  });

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

      // 手写这条路的现场也要清掉：换题了还留着上一题的稿子会让人误批
      photos = [];
      transcript = null;
      transcriptEl.value = '';
      unsureEl.hidden = true;
      unsureEl.innerHTML = '';
      workResultEl.hidden = true;
      workResultEl.innerHTML = '';
      stageEl.hidden = true;
      confirmBtn.textContent = '确认无误，开始批改';
      renderPhotos();

      const disabled = !next;
      submit.disabled = disabled;
      input.disabled = disabled;
      photoBtn.disabled = disabled;
      // 无讲解的题也能判，但只靠读数 + 事实，准确率有限——先讲清楚
      note(
        next && next.steps.length === 0
          ? '这道题还没有分步讲解，判题只能依据题目条件和图中读数，准确率有限。'
          : '',
      );
      if (next && !hasKey) {
        // 没 Key 时快速通道仍可用（纯数字答案）
        note('没填 API Key：只有纯数字答案能自动核对，其它答案无法批改。');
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
