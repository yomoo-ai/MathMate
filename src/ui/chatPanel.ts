/**
 * chatPanel.ts —— 右下角气泡 + 抽屉式答疑面板。
 *
 * 为什么是气泡 + 底部抽屉：答疑要"边看图边问"。抽屉升起时图仍占上半部分，
 * 学生抬眼就能看到被问的那条棱；而气泡默认不占地方，不打扰做题。
 *
 * 三条自我约束：
 *   1. 上下文**每次提问现取**（getContext），不用打开面板时的快照——
 *      学生往往先翻到第 3 步再问"这一步为什么"，用旧步号就答偏了；
 *   2. 流式阶段只用纯文本刷新（KaTeX 每次重排会把 60 帧渲染变成卡顿），
 *      收尾才做一次公式排版；
 *   3. 联动指令只在收尾时执行一次，且必须过白名单（见 actProtocol）。
 */

import { askTutor, type ChatContext } from '../llm/chatAgent';
import type { BookChatContext } from '../textbook/retrieve';
import {
  describeAction,
  sanitizeAction,
  stripActStream,
  type ChatAction,
  type ChatMessage,
} from '../llm/actProtocol';
import { renderMathText } from './mathText';

export interface ChatPanelOpts {
  /** 挂载点：画布列（面板是舞台的纵向兄弟，展开时舞台让出高度） */
  mount: HTMLElement;
  /** 气泡挂这里：画布舞台，这样收起时它贴在图的右下角 */
  bubbleHost: HTMLElement;
  /** 每次提问时现取上下文 */
  getContext: () => ChatContext;
  /** 每题现取教材依据（可选）：问题相关的教材页 + 学生正在看的页；拿不到就照常回答 */
  getBook?: (question: string, problem: string) => Promise<BookChatContext | null>;
  /** 点了回答里的教材出处 chip：打开教材对应页（书上印的页码） */
  onOpenBook?: (printedPage: number) => void;
  /** 执行联动（undo=true 表示撤销高亮） */
  onAction: (act: ChatAction, undo: boolean) => void;
  /** 面板被打开时通知外部（视频工作台借此暂停播放） */
  onOpen?: () => void;
}

export interface ChatPanelApi {
  /** 换题：清空对话与气泡状态 */
  reset(): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  /**
   * 搬到别的宿主（视频工作台）。是**同一组 DOM**在搬家，不是复制——
   * 聊天历史、正在进行的流式回答都还在，主画布和视频里看到的是同一场对话。
   */
  moveTo(mount: HTMLElement, bubbleHost: HTMLElement): void;
  /** 搬回挂载时的原位 */
  moveBack(): void;
  /** 往输入框预填一句话（「问这一页」用），并选中方便直接改 */
  prefill(text: string): void;
}

interface ChatChip {
  label: string;
  title?: string;
  /** 撤销联动的 chip：点后置灰；教材出处 chip 可反复点 */
  undo?: boolean;
  onClick?: () => void;
}

const QUICK = ['这一步为什么要这么做', '用到的定理是什么', '教材上怎么讲这一步', '还有别的解法吗'];

/** 本次上下文里允许引用的教材页（书上印的页码）：与检索结果一一对应，防模型编页码 */
function bookPagesOf(ctx: ChatContext): Set<number> {
  const set = new Set<number>();
  if (ctx.book) {
    for (const p of ctx.book.pages) set.add(p.page);
    if (ctx.book.current) set.add(ctx.book.current.page);
  }
  return set;
}

export function mountChatPanel(opts: ChatPanelOpts): ChatPanelApi {
  const history: ChatMessage[] = [];
  let turns = 0;
  let busy = false;
  let abort: AbortController | null = null;
  /** 原始宿主：moveBack 要回这里 */
  const homeMount = opts.mount;
  const homeBubbleHost = opts.bubbleHost;

  // ---------------- DOM ----------------
  const bubble = document.createElement('button');
  bubble.type = 'button';
  bubble.className = 'chat-bubble';
  bubble.title = '就这道题提问';
  bubble.innerHTML = '<span class="chat-bubble-dot"></span>问一问';

  const panel = document.createElement('div');
  panel.className = 'chat-panel';
  panel.dataset.open = 'false';
  /** 内容层：面板高度在动画，内容层保持固定最小高度，被裁切而不是被压扁 */
  const inner = document.createElement('div');
  inner.className = 'chat-inner';

  const grip = document.createElement('div');
  grip.className = 'chat-grip';
  grip.title = '拖动改高度';

  const head = document.createElement('div');
  head.className = 'chat-head';
  const hTitle = document.createElement('span');
  hTitle.className = 'chat-title';
  hTitle.textContent = '问一问';
  const hSub = document.createElement('span');
  hSub.className = 'chat-sub';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'chat-link';
  clearBtn.textContent = '清空';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'kp-icon';
  closeBtn.title = '收起';
  closeBtn.textContent = '×';
  head.append(hTitle, hSub, clearBtn, closeBtn);

  const list = document.createElement('div');
  list.className = 'chat-list';

  const quick = document.createElement('div');
  quick.className = 'chat-quick';

  const inputRow = document.createElement('div');
  inputRow.className = 'chat-input-row';
  const input = document.createElement('textarea');
  input.className = 'chat-input';
  input.rows = 1;
  input.placeholder = '接着问点什么…（Enter 发送，Shift+Enter 换行）';
  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'btn primary chat-send';
  sendBtn.textContent = '发送';
  inputRow.append(input, sendBtn);

  inner.append(grip, head, list, quick, inputRow);
  panel.append(inner);
  opts.mount.append(panel);
  opts.bubbleHost.append(bubble);

  // ---------------- 开合 ----------------
  function setOpen(on: boolean) {
    panel.dataset.open = on ? 'true' : 'false';
    bubble.hidden = on;
    // 拖动改过高度会留下内联 height，它会盖住"收起时高度 0"的类规则，
    // 所以收起时清掉内联值，让抽屉真的能缩回去
    if (!on) panel.style.height = '';
    if (on) {
      opts.onOpen?.();
      // 打开时滚到最新，并把焦点给输入框（但手机上别弹键盘，用 media query 判断成本高，先只 focus 桌面）
      list.scrollTop = list.scrollHeight;
      if (window.matchMedia('(min-width: 900px)').matches) input.focus();
    }
  }

  bubble.addEventListener('click', () => setOpen(true));
  closeBtn.addEventListener('click', () => setOpen(false));

  // 拖动改高度：从 32% 到 72%，太矮看不下回答，太高把图挤没
  let dragging = false;
  let dragStartY = 0;
  let dragStartH = 0;
  grip.addEventListener('pointerdown', (e) => {
    dragging = true;
    dragStartY = e.clientY;
    dragStartH = panel.getBoundingClientRect().height;
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const host = opts.mount.getBoundingClientRect().height || 600;
    const next = Math.min(host * 0.72, Math.max(host * 0.32, dragStartH + (dragStartY - e.clientY)));
    panel.style.height = `${Math.round(next)}px`;
  });
  grip.addEventListener('pointerup', () => {
    dragging = false;
  });

  // ---------------- 消息渲染 ----------------
  function clearList() {
    list.innerHTML = '';
  }

  function addUser(text: string) {
    const row = document.createElement('div');
    row.className = 'chat-row user';
    const b = document.createElement('div');
    b.className = 'chat-msg user';
    b.textContent = text;
    row.appendChild(b);
    list.appendChild(row);
  }

  function addAssistant(): {
    el: HTMLElement;
    setStream: (text: string) => void;
    finish: (text: string, chips: ChatChip[]) => void;
    fail: (msg: string) => void;
  } {
    const row = document.createElement('div');
    row.className = 'chat-row';
    const avatar = document.createElement('span');
    avatar.className = 'chat-avatar';
    avatar.textContent = '师';
    const wrap = document.createElement('div');
    wrap.className = 'chat-wrap';
    const b = document.createElement('div');
    b.className = 'chat-msg bot';
    const acts = document.createElement('div');
    acts.className = 'chat-acts';
    wrap.append(b, acts);
    row.append(avatar, wrap);
    list.appendChild(row);
    list.scrollTop = list.scrollHeight;

    let pending = '';
    let raf = 0;
    /**
     * 一旦收尾或报错就锁住流式通道。
     * 不加这个闸门会出一个很别扭的 bug：错误信息刚写进气泡，紧接着
     * 上一帧排好的 rAF 又把"正在想…"盖回去，用户看到的是粉底色的"正在想…"。
     */
    let closed = false;
    const stopStream = () => {
      closed = true;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    return {
      el: b,
      setStream(text: string) {
        if (closed) return;
        pending = text;
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (closed) return;
          b.textContent = pending;
          list.scrollTop = list.scrollHeight;
        });
      },
      finish(text: string, chips: ChatChip[]) {
        stopStream();
        b.innerHTML = renderMathText(text);
        for (const c of chips) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = c.undo ? 'chat-act-chip' : 'chat-act-chip book';
          chip.textContent = c.label;
          if (c.title) chip.title = c.title;
          if (c.onClick) {
            chip.addEventListener('click', () => {
              c.onClick?.();
              // 撤销联动是一次性的；教材出处可以反复打开
              if (c.undo) {
                chip.disabled = true;
                chip.classList.add('done');
              }
            });
          } else {
            chip.disabled = true;
          }
          acts.appendChild(chip);
        }
        list.scrollTop = list.scrollHeight;
      },
      fail(msg: string) {
        stopStream();
        b.classList.add('error');
        b.textContent = msg;
        list.scrollTop = list.scrollHeight;
      },
    };
  }

  function renderQuick() {
    quick.innerHTML = '';
    for (const q of QUICK) {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'chat-quick-chip';
      c.textContent = q;
      c.addEventListener('click', () => void send(q));
      quick.appendChild(c);
    }
  }

  function refreshHead() {
    hSub.textContent = turns > 0 ? `已问 ${turns} 轮` : '';
  }

  // ---------------- 发送 ----------------
  async function send(textRaw?: string): Promise<void> {
    const question = (textRaw ?? input.value).trim();
    if (!question || busy) return;
    if (!textRaw) input.value = '';
    busy = true;
    sendBtn.disabled = true;
    bubble.dataset.busy = 'true';

    addUser(question);
    const bot = addAssistant();
    bot.setStream('正在想…');

    let ctx: ChatContext;
    try {
      ctx = opts.getContext();
    } catch {
      busy = false;
      sendBtn.disabled = false;
      bubble.dataset.busy = 'false';
      bot.fail('拿不到当前题目信息，先重新生成一次场景再问。');
      return;
    }

    // 教材依据：本地检索（不调模型、不额外花钱）；资源缺失或检索失败都不拦答疑
    if (opts.getBook) {
      try {
        const book = await opts.getBook(question, ctx.problem);
        if (book && (book.current || book.pages.length > 0)) ctx = { ...ctx, book };
      } catch {
        /* 教材资源没部署时照常回答 */
      }
    }

    abort = new AbortController();
    let acc = '';
    try {
      const res = await askTutor(
        ctx,
        history,
        question,
        (delta) => {
          acc += delta;
          bot.setStream(stripActStream(acc).text || '正在想…');
        },
        abort.signal,
      );
      const clean = res.text || acc.replace(/<<[\s\S]*$/, '').trim();
      if (!clean) throw new Error('模型这次没有给出内容，再问一次试试。');

      // 白名单过滤：越界/不存在的 id、没喂给模型的教材页码一律丢弃
      const act = sanitizeAction(res.action, ctx.steps.length, ctx.ids, bookPagesOf(ctx));
      const chips: ChatChip[] = [];
      if (act?.book !== undefined) {
        const page = act.book;
        const meta = [...(ctx.book?.pages ?? []), ...(ctx.book?.current ? [ctx.book.current] : [])].find(
          (p) => p.page === page,
        );
        const sec = meta?.sectionTitle ? ` · ${[meta.sectionId, meta.sectionTitle].filter(Boolean).join(' ')}` : '';
        chips.push({
          label: `📖 教材 p.${page}${sec}`,
          title: '打开教材这一页',
          onClick: () => opts.onOpenBook?.(page),
        });
      }
      if (act) {
        for (const label of describeAction(act, act.jump ? ctx.steps[act.jump - 1]?.title : undefined)) {
          chips.push({ label, title: '点一下撤销这次联动', undo: true, onClick: () => opts.onAction(act, true) });
        }
      }
      bot.finish(clean, chips);
      if (act) opts.onAction(act, false);

      history.push({ role: 'user', content: question });
      history.push({ role: 'assistant', content: clean });
      turns += 1;
      refreshHead();
    } catch (err) {
      const msg = (err as Error).message || '请求失败';
      bot.fail(msg);
    } finally {
      abort = null;
      busy = false;
      sendBtn.disabled = false;
      bubble.dataset.busy = 'false';
    }
  }

  sendBtn.addEventListener('click', () => void send());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
  });
  clearBtn.addEventListener('click', () => {
    abort?.abort();
    history.length = 0;
    turns = 0;
    clearList();
    refreshHead();
    renderQuick();
    list.appendChild(emptyHint());
  });

  function emptyHint(): HTMLElement {
    const h = document.createElement('p');
    h.className = 'chat-hint';
    h.textContent = '就这道题随便问：某一步为什么这么做、某个结论怎么来的、教材上怎么讲、还有没有别的解法。';
    return h;
  }

  clearList();
  list.appendChild(emptyHint());
  renderQuick();
  refreshHead();

  return {
    reset() {
      abort?.abort();
      history.length = 0;
      turns = 0;
      busy = false;
      sendBtn.disabled = false;
      clearList();
      list.appendChild(emptyHint());
      refreshHead();
      renderQuick();
      setOpen(false);
    },
    open: () => setOpen(true),
    close: () => setOpen(false),
    isOpen: () => panel.dataset.open === 'true',
    prefill(text: string) {
      input.value = text;
      if (window.matchMedia('(min-width: 900px)').matches) {
        input.focus();
        input.select();
      }
    },
    moveTo(mount, bubbleHost) {
      panel.classList.add('in-video');
      bubble.classList.add('in-video');
      mount.append(panel);
      bubbleHost.append(bubble);
      // opts 里的宿主也要换：拖动改高度、开关面板都用它
      opts.mount = mount;
      opts.bubbleHost = bubbleHost;
    },
    moveBack() {
      panel.classList.remove('in-video');
      bubble.classList.remove('in-video');
      // 视频里可能拖过高度，内联 px 搬回主画布会按旧像素卡住
      panel.style.height = '';
      homeMount.append(panel);
      homeBubbleHost.append(bubble);
      opts.mount = homeMount;
      opts.bubbleHost = homeBubbleHost;
    },
  };
}
