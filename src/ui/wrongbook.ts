/**
 * wrongbook.ts —— 错题库（独立存储，与题本分开）
 *
 * 为什么要独立，而不是在题本上加个「错题」标记？这是用户明确选的：
 * 题本管「我存过哪些题」，错题库管「我做错过哪些题、错了几次、掌握了没」，
 * 两件事的生命周期不一样——题本可能被清空重来，错题记录不该跟着消失。
 *
 * 四条设计原则：
 *
 *   1. **存题目快照，不只存题本 id**。判错时把题面、场景 JSON、章节一起抄一份。
 *      题本里那道题被删了，错题仍然能打开重做——这是独立存储唯一的价值所在，
 *      如果只存引用，那就退化成了题本的一个视图。
 *
 *   2. **同一道题只留一条记录**（按题面文字去重）。多次判错累加 wrongCount、
 *      更新最近一次答案；判对一次就标 mastered，但记录不删——学生需要看到
 *      「这题我错过 3 次，现在会了」。
 *
 *   3. **判对不等于掌握**。这里只做「最近一次判对」这一个条件，不做连对 N 次
 *      才掌握的复杂规则——规则越复杂，学生越不信任它的结论。
 *
 *   4. **有自己的备份**。题本导出的 JSON 不含错题，错题要单独导出。
 *      两份数据两份备份，麻烦一点，但换设备时不会丢其中一半。
 */

const STORE_KEY = 'mm-wrongbook-v1';
const SCHEMA_VERSION = 1;
/** 上限：错题是「值得反复看」的，留多一点；JSON 一条几 KB，300 条约 1MB */
const MAX_ENTRIES = 300;

export type Verdict = 'right' | 'partial' | 'wrong';

export interface WrongAttempt {
  at: number;
  /** 学生提交的原始答案（保留，为了「上次写到哪」有迹可循） */
  answer: string;
  verdict: Verdict;
}

export interface WrongEntry {
  id: string;
  createdAt: number;
  updatedAt: number;
  /** —— 题目快照（与题本条目同构，便于直接喂给组卷） —— */
  title: string;
  prompt: string;
  sceneJson: string;
  chapter?: string;
  /** 来源题本 id。仅用于「回题本看看」，题本里删了也不影响本条目 */
  notebookId?: string;
  /** —— 作答记录 —— */
  attempts: WrongAttempt[];
  /** 判错/部分对的累计次数（判对不加） */
  wrongCount: number;
  lastResult: Verdict;
  /** 最近一次判对 → true；之后又判错会退回 false */
  mastered: boolean;
  v: number;
}

function newId(): string {
  return `w${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isVerdict(v: unknown): v is Verdict {
  return v === 'right' || v === 'partial' || v === 'wrong';
}

/** 读全部错题。坏档一律当空——错题库坏了不能连累页面 */
export function loadWrong(): WrongEntry[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (e): e is WrongEntry =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as WrongEntry).id === 'string' &&
        typeof (e as WrongEntry).prompt === 'string' &&
        typeof (e as WrongEntry).sceneJson === 'string',
    );
  } catch {
    return [];
  }
}

function persist(entries: WrongEntry[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
  } catch (e) {
    console.warn('[错题库] 写入失败，可能是浏览器存储已满：', e);
  }
}

export interface RecordInput {
  title: string;
  prompt: string;
  sceneJson: string;
  chapter?: string;
  notebookId?: string;
  answer: string;
  verdict: Verdict;
}

/**
 * 记一次作答。
 *
 * 判对（right）时也记录——第一次就做对的题本来不该进错题库，
 * 但如果它已经在库里（之前错过的），这次判对要更新 mastered。
 * 全新的题判对则直接忽略，不建条目（错题库只收错过的题）。
 */
/**
 * 作答记录的体积上限。
 *
 * 手写批改会把整份手写稿当"答案"传进来，动辄上千字；错题本又是 20 次 × N 道，
 * 全量存下来会悄悄吃掉 localStorage 的 5MB 份额——那个池子是题本、错题库、
 * 知识图谱共用的，撑满了是三个功能一起写不进去。
 * 界面上只显示前 40 字，所以存 500 字足够回溯"当时写了什么"。
 */
const MAX_ANSWER_CHARS = 500;

function capAnswer(s: string): string {
  return s.length > MAX_ANSWER_CHARS ? `${s.slice(0, MAX_ANSWER_CHARS)}…` : s;
}

export function recordAttempt(input: RecordInput): WrongEntry[] {
  const entries = loadWrong();
  const key = input.prompt.trim();
  const idx = entries.findIndex((e) => e.prompt.trim() === key);
  const now = Date.now();
  const answer = capAnswer(input.answer);

  // 新题 + 一次就做对 → 不入库
  if (idx < 0 && input.verdict === 'right') return entries;

  if (idx >= 0) {
    const e = entries[idx];
    e.updatedAt = now;
    e.attempts.push({ at: now, answer, verdict: input.verdict });
    // 只留最近 20 次，几百次记录没意义还占地方
    if (e.attempts.length > 20) e.attempts = e.attempts.slice(-20);
    e.lastResult = input.verdict;
    if (input.verdict === 'right') {
      e.mastered = true;
    } else {
      e.mastered = false;
      e.wrongCount += 1;
    }
    // 题目快照用最新的：题面/场景可能被重新生成过，跟着更新
    e.title = input.title || e.title;
    e.sceneJson = input.sceneJson || e.sceneJson;
    if (input.chapter) e.chapter = input.chapter;
    if (input.notebookId) e.notebookId = input.notebookId;
    entries.splice(idx, 1);
    entries.unshift(e);
    persist(entries);
    return entries;
  }

  const entry: WrongEntry = {
    id: newId(),
    createdAt: now,
    updatedAt: now,
    title: input.title,
    prompt: input.prompt,
    sceneJson: input.sceneJson,
    chapter: input.chapter,
    notebookId: input.notebookId,
    attempts: [{ at: now, answer, verdict: input.verdict }],
    wrongCount: input.verdict === 'right' ? 0 : 1,
    lastResult: input.verdict,
    mastered: input.verdict === 'right',
    v: SCHEMA_VERSION,
  };
  entries.unshift(entry);
  persist(entries);
  return entries;
}

export function setMastered(id: string, mastered: boolean): WrongEntry[] {
  const entries = loadWrong();
  const e = entries.find((x) => x.id === id);
  if (e) {
    e.mastered = mastered;
    e.updatedAt = Date.now();
    persist(entries);
  }
  return entries;
}

export function removeWrong(id: string): WrongEntry[] {
  const next = loadWrong().filter((e) => e.id !== id);
  persist(next);
  return next;
}

export function clearWrong(): WrongEntry[] {
  persist([]);
  return [];
}

// ---------------------------------------------------------------
// 备份
// ---------------------------------------------------------------

export function exportWrongBackup(): string | null {
  const entries = loadWrong();
  if (entries.length === 0) return null;
  const payload = {
    kind: 'mathmate-wrongbook-backup',
    v: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    count: entries.length,
    entries,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  a.href = url;
  a.download = `mathmate-错题-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return a.download;
}

/** 导入备份：按题面去重，重复的合并作答记录（错次数取大、掌握取宽） */
export function importWrongBackup(raw: unknown): {
  added: number;
  merged: number;
  invalid: number;
} {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
      ? ((raw as { entries: unknown[] }).entries)
      : null;
  if (!arr) throw new Error('备份文件格式不对：需要 mathmate-wrongbook-backup 或条目数组。');

  const entries = loadWrong();
  let added = 0;
  let merged = 0;
  let invalid = 0;

  for (const item of arr) {
    if (!item || typeof item !== 'object') {
      invalid += 1;
      continue;
    }
    const it = item as Partial<WrongEntry>;
    if (
      typeof it.prompt !== 'string' ||
      typeof it.sceneJson !== 'string' ||
      !it.prompt.trim()
    ) {
      invalid += 1;
      continue;
    }
    const key = it.prompt.trim();
    const idx = entries.findIndex((e) => e.prompt.trim() === key);
    const attempts = Array.isArray(it.attempts)
      ? it.attempts.filter(
          (a): a is WrongAttempt =>
            !!a && typeof a === 'object' && typeof a.answer === 'string' && isVerdict(a.verdict),
        )
      : [];

    if (idx >= 0) {
      const e = entries[idx];
      e.wrongCount = Math.max(e.wrongCount, Number(it.wrongCount) || 0);
      e.mastered = e.mastered || !!it.mastered;
      // 只会把最近时间往前推，不会把新记录冲成旧的
      if ((Number(it.updatedAt) || 0) > e.updatedAt) {
        e.updatedAt = Number(it.updatedAt);
        e.lastResult = isVerdict(it.lastResult) ? it.lastResult : e.lastResult;
      }
      const seen = new Set(e.attempts.map((a) => `${a.at}|${a.answer}`));
      for (const a of attempts) {
        const sig = `${a.at}|${a.answer}`;
        if (!seen.has(sig)) {
          e.attempts.push(a);
          seen.add(sig);
        }
      }
      merged += 1;
      continue;
    }

    entries.push({
      id: typeof it.id === 'string' && it.id ? it.id : newId(),
      createdAt: Number(it.createdAt) || Date.now(),
      updatedAt: Number(it.updatedAt) || Date.now(),
      title: typeof it.title === 'string' ? it.title : '（无标题）',
      prompt: it.prompt,
      sceneJson: it.sceneJson,
      chapter: typeof it.chapter === 'string' ? it.chapter : undefined,
      notebookId: typeof it.notebookId === 'string' ? it.notebookId : undefined,
      attempts,
      wrongCount: Math.max(0, Number(it.wrongCount) || 0),
      lastResult: isVerdict(it.lastResult) ? it.lastResult : 'wrong',
      mastered: !!it.mastered,
      v: SCHEMA_VERSION,
    });
    added += 1;
  }

  // 最近的排前面，和 recordAttempt 的顺序保持一致
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  persist(entries);
  return { added, merged, invalid };
}

// ---------------------------------------------------------------
// 面板
// ---------------------------------------------------------------

export interface WrongbookController {
  refresh(entries: WrongEntry[]): void;
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  /** 面板挂到别的容器（视频全屏时用，和题本同一套搬家逻辑） */
  moveTo(host: HTMLElement): void;
  moveBack(): void;
}

export function mountWrongbook(
  root: HTMLElement,
  handlers: {
    /** 点「重做」：把快照的场景重新加载到画布 */
    onOpen(entry: WrongEntry): void;
    onDelete(id: string): void;
    onClear(): void;
    /** 手动改「掌握」状态 */
    onMastered(id: string, mastered: boolean): void;
    /** 勾选后「生成错题卷」 */
    onMakePaper(entries: WrongEntry[]): void;
    onSelectionChange(count: number): void;
  },
): WrongbookController {
  let current: WrongEntry[] = [];
  /** '' = 全部未掌握优先；'open' = 未掌握；'done' = 已掌握 */
  let filter: '' | 'open' | 'done' = 'open';
  const selected = new Set<string>();
  const home = root.parentElement;

  const visible = (): WrongEntry[] => {
    if (filter === 'open') return current.filter((e) => !e.mastered);
    if (filter === 'done') return current.filter((e) => e.mastered);
    return current;
  };

  function syncSelectBar(): void {
    const bar = root.querySelector<HTMLElement>('#wb-select-bar');
    if (!bar) return;
    const n = current.filter((e) => selected.has(e.id)).length;
    bar.hidden = n === 0;
    const label = bar.querySelector<HTMLElement>('#wb-select-count');
    if (label) label.textContent = `已选 ${n} 题`;
    handlers.onSelectionChange(n);
  }

  function itemHtml(e: WrongEntry): string {
    const badge =
      e.lastResult === 'right'
        ? '<span class="wb-badge ok">最近答对</span>'
        : e.lastResult === 'partial'
          ? '<span class="wb-badge part">部分对</span>'
          : '<span class="wb-badge bad">最近答错</span>';
    const last = e.attempts[e.attempts.length - 1];
    const ans = last ? last.answer.slice(0, 40) : '';
    return `<div class="nb-item wb-item" data-id="${e.id}"${e.mastered ? ' data-mastered="1"' : ''}>
      <label class="nb-check"><input type="checkbox" data-check${selected.has(e.id) ? ' checked' : ''} /></label>
      <div class="nb-main">
        <div class="nb-title">${escapeHtml(e.title)}</div>
        <div class="nb-meta">
          ${badge}
          <span class="wb-times">累计错 ${e.wrongCount} 次</span>
          ${e.chapter ? `<span class="nb-chapter">${escapeHtml(e.chapter)}</span>` : ''}
          <span>${fmtTime(e.updatedAt)}</span>
        </div>
        ${ans ? `<div class="wb-last">上次答：${escapeHtml(ans)}</div>` : ''}
      </div>
      <div class="nb-ops">
        <button class="nb-op" data-action="open" title="重新打开这道题">重做</button>
        <button class="nb-op" data-action="master" title="${e.mastered ? '标记为未掌握' : '标记为已掌握'}">${e.mastered ? '退掌握' : '标掌握'}</button>
        <button class="nb-op danger" data-action="del">删</button>
      </div>
    </div>`;
  }

  function refreshImpl(entries: WrongEntry[]): void {
    current = entries;
    const list = visible();
    const open = current.filter((e) => !e.mastered).length;
    const done = current.length - open;

    root.querySelector<HTMLElement>('#wb-count')!.textContent = `${current.length} 道`;
    root.querySelector<HTMLElement>('#wb-filter')!.innerHTML = [
      `<button class="nb-chip${filter === 'open' ? ' active' : ''}" data-filter="open">未掌握 ${open}</button>`,
      `<button class="nb-chip${filter === 'done' ? ' active' : ''}" data-filter="done">已掌握 ${done}</button>`,
      `<button class="nb-chip${filter === '' ? ' active' : ''}" data-filter="">全部 ${current.length}</button>`,
    ].join('');

    root.querySelector<HTMLElement>('#wb-list')!.innerHTML =
      list.length === 0
        ? `<p class="msg nb-empty">${
            current.length === 0
              ? '错题库还是空的。在讲解页做「✎ 自测」，答错会自动记到这里。'
              : filter === 'open'
                ? '没有未掌握的错题——都攻下来了。'
                : '这里还没有题。'
          }</p>`
        : list.map(itemHtml).join('');

    syncSelectBar();
  }

  root.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const chip = t.closest<HTMLElement>('[data-filter]');
    if (chip) {
      const f = chip.dataset.filter;
      filter = f === 'open' || f === 'done' ? f : '';
      refreshImpl(current);
      return;
    }
    const btn = t.closest<HTMLElement>('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.closest<HTMLElement>('[data-id]')?.dataset.id ?? '';
    const entry = current.find((e) => e.id === id);

    if (action === 'close') {
      root.hidden = true;
      return;
    }
    if (action === 'export') {
      if (!exportWrongBackup()) alert('错题库是空的，没什么可备份。');
      return;
    }
    if (action === 'import') {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.onchange = async () => {
        const f = input.files?.[0];
        if (!f) return;
        try {
          const raw: unknown = JSON.parse(await f.text());
          const r = importWrongBackup(raw);
          refreshImpl(loadWrong());
          alert(
            `导入完成：新增 ${r.added} 条${r.merged ? `，合并 ${r.merged} 条` : ''}${
              r.invalid ? `，${r.invalid} 条格式不对已跳过` : ''
            }。`,
          );
        } catch (err) {
          alert((err as Error).message);
        }
      };
      input.click();
      return;
    }
    if (action === 'clear') {
      if (current.length === 0) return;
      if (confirm(`确定清空错题库全部 ${current.length} 条记录？`)) {
        selected.clear();
        handlers.onClear();
      }
      return;
    }
    if (action === 'paper') {
      const items = current.filter((e) => selected.has(e.id));
      if (items.length) handlers.onMakePaper(items);
      return;
    }
    if (action === 'deselect') {
      selected.clear();
      refreshImpl(current);
      return;
    }
    if (!entry) return;
    if (action === 'open') handlers.onOpen(entry);
    if (action === 'master') handlers.onMastered(entry.id, !entry.mastered);
    if (action === 'del') {
      if (confirm(`从错题库删除「${entry.title}」？`)) {
        selected.delete(entry.id);
        handlers.onDelete(entry.id);
      }
    }
  });

  root.addEventListener('change', (ev) => {
    const t = ev.target as HTMLElement;
    const check = t.closest<HTMLInputElement>('input[data-check]');
    if (!check) return;
    const id = check.closest<HTMLElement>('[data-id]')?.dataset.id ?? '';
    if (check.checked) selected.add(id);
    else selected.delete(id);
    syncSelectBar();
  });

  refreshImpl(loadWrong());

  return {
    refresh: refreshImpl,
    open() {
      root.hidden = false;
      refreshImpl(loadWrong());
    },
    close() {
      root.hidden = true;
    },
    toggle() {
      if (root.hidden) this.open();
      else this.close();
    },
    isOpen() {
      return !root.hidden;
    },
    moveTo(host: HTMLElement) {
      if (root.parentElement !== host) host.appendChild(root);
    },
    moveBack() {
      if (home && root.parentElement !== home) home.appendChild(root);
    },
  };
}
