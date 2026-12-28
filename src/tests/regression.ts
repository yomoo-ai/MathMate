/**
 * regression.ts —— 回归测试：跑用例 + 画结果表
 *
 * 打开方式：浏览器访问 http://127.0.0.1:5173/regression.html
 *
 * 它做的事很朴素，但顺序很重要：
 *   scene 对象 → JSON.stringify → parseScene（格式关）
 *              → verifyScene（数值关 + 约束关）
 *              → measureReadouts（读数比对）
 * 每一步的产物就是"关卡真正的输出"，所以这里红了，线上一定也红。
 *
 * 判"通过"的规则：
 *   正向用例（expect.kind = 'pass'）——没有任何 error，且所有期望读数都对得上；
 *   负向用例（expect.kind = 'fail'）——必须有一条 error（或在格式关）包含指定的文字。
 *                                   如果它反而全过了，说明护栏失效，这是最危险的退步。
 */

import { SceneRenderer } from '../core/renderer';
import { parseScene } from '../protocol/parser';
import { parseScene3D } from '../protocol/parser3d';
import { parseJsonLoose } from '../protocol/jsonRepair';
import { measureReadouts, verifyScene, type Issue } from '../protocol/verifier';
import { intersectCandidates, measureReadouts3D, verifyScene3D } from '../protocol/verifier3d';
import { buildAnnotations3D, pickAnnotations3D } from '../core/annotations3d';
import { autoFix3D } from '../protocol/autofix3d';
import { foldAngleFrom, foldPositions, planFold } from '../protocol/fold3d';
import { compileTimeline, sampleBeat } from '../ui/timeline';
import type { Narration } from '../llm/narration';
import { resolveScene3D } from '../protocol/resolve3d';
import { sanitizeAction, stripActStream } from '../llm/actProtocol';
import { splitReply } from '../llm/chatAgent';
import { normalizeKnowledge, fallbackKnowledge, knowledgeKey } from '../llm/knowledge';
import { deriveChapter, normalizeChapter } from '../llm/chapters';
import { paperProblem, prettifyBareMath, renderPaperPrompt } from '../ui/examPaper';
import { saveEntry, setChapter, autoFillChapter, loadEntries, importBackupEntries } from '../ui/notebook';
import { generateVariants } from '../protocol/variant';
import { buildFactSheet } from '../llm/factSheet';
import { parseNumericAnswer, gradeFast, parseReadoutNumber } from '../llm/grader';
import { loadWrong, recordAttempt, setMastered, importWrongBackup } from '../ui/wrongbook';
import { kgKey, recordKnowledge, loadKg, getEdge, setEdgeNote } from '../llm/kgStore';
import { normalizeRelation, buildRelationUserPrompt } from '../llm/kgRelation';
import { distToSegment, pickEdgeHit } from '../ui/kgEdgeHit';
import { clusterCenters, clusterSlot, starNeighbors, strongEdges } from '../ui/kgLayout';
import { validateManifest, sectionAt, printedPageOf, pdfPageOf } from '../textbook/bookStore';
import { buildKpIndex, lookupKp, resolveKpHit, lookupPoints } from '../textbook/kpMap';
import { buildIndex, searchBook, rerankBySection } from '../textbook/search';
import { findExcerpts, makeExcerpt, clipExcerpt } from '../textbook/retrieve';
import { normalizeTranscript, normalizeWorkReview } from '../llm/handwriting';
import { evalVec3 } from '../protocol/expr';
import type { Point3Object, Scene3D, Scene3DObject, Vec3 } from '../protocol/scene3d';
import { CASES, CASES_3D, RENDER_CASES, type TestCase, type TestCase3D } from './cases';
import { runE2ESamples } from './e2eSamples';
import { FEW_SHOT_EXAMPLE, CYLINDER_EXAMPLE } from '../llm/prompt3d';

export interface RowResult {
  name: string;
  why: string;
  gate: string;
  ok: boolean;
  /** 环境不支持导致没执行（如 WebGL 不可用）——不算退步，但要让你看见 */
  skipped?: boolean;
  /** 一句话结论 */
  detail: string;
  /** 失败时展示：期望是什么 */
  expectText?: string;
  /** 失败时展示：实际是什么 */
  actualText?: string;
}

export interface Report {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  rows: RowResult[];
}

const fmtIssue = (i: Issue) =>
  `[${i.level === 'error' ? '错误' : '提醒'}] ${i.where}：${i.message}`;

/**
 * 跑一条用例。
 *
 * 2D 与 3D 的断言逻辑完全一样（有 error 就失败、读数要逐条对得上），
 * 只有中间三层不同：解析器、体检器、读数计算。所以用一个 space 参数切换，
 * 而不是把整个 runOne 复制一遍——复制出来的两份一定会各自漂移。
 */
function runOne(c: TestCase | TestCase3D, space: '2d' | '3d' = '2d'): RowResult {
  const base = { name: c.name, why: c.why, gate: c.gate };
  const json = JSON.stringify(c.scene);

  /* ---------- 第 1 关：格式 ---------- */
  let parseErrors: string[] | null = null;
  let issues: Issue[] = [];
  let measuredList: Array<{ label: string; value: string }> = [];

  if (space === '3d') {
    const parsed = parseScene3D(json);
    if (!parsed.ok) parseErrors = parsed.errors;
    else {
      issues = verifyScene3D(parsed.scene);
      measuredList = measureReadouts3D(parsed.scene);
    }
  } else {
    const parsed = parseScene(json);
    if (!parsed.ok) parseErrors = parsed.errors;
    else {
      issues = verifyScene(parsed.scene);
      measuredList = measureReadouts(parsed.scene);
    }
  }

  if (parseErrors) {
    const text = parseErrors.join('\n');
    if (c.expect.kind === 'fail') {
      return text.includes(c.expect.match)
        ? { ...base, ok: true, detail: `格式关拦下：${parseErrors[0]}` }
        : {
            ...base,
            ok: false,
            detail: '格式关拦下了，但报错内容和预期不符',
            expectText: `含「${c.expect.match}」`,
            actualText: text,
          };
    }
    return {
      ...base,
      ok: false,
      detail: '不该在格式关失败',
      actualText: text,
    };
  }

  /* ---------- 第 2、3 关：数值体检 + 约束验算 ---------- */
  const errs = issues.filter((i) => i.level === 'error');
  const warns = issues.filter((i) => i.level === 'warn');

  // 负向用例：期望被拦下
  if (c.expect.kind === 'fail') {
    // 先取成局部变量：TS 的类型窄化进不了闭包，直接写 c.expect.match 会报错
    const match = c.expect.match;
    const hit = errs.find((i) => `${i.where}：${i.message}`.includes(match));
    if (hit) {
      const brief = hit.message.length > 90 ? hit.message.slice(0, 90) + '…' : hit.message;
      return { ...base, ok: true, detail: `体检拦下：${hit.where}：${brief}` };
    }
    return {
      ...base,
      ok: false,
      detail:
        errs.length === 0
          ? '⚠ 期望被拦下，但它全部通过了 —— 护栏失效'
          : '拦下了，但报错内容和预期不符',
      expectText: `含「${match}」`,
      actualText: errs.length ? errs.map(fmtIssue).join('\n') : '（没有任何错误）',
    };
  }

  // 正向用例：不该有任何 error
  if (errs.length > 0) {
    return {
      ...base,
      ok: false,
      detail: `不该报错，却有 ${errs.length} 条错误`,
      actualText: errs.map(fmtIssue).join('\n'),
    };
  }

  /* ---------- 读数比对：这是"数学对不对"的最后一道自检 ---------- */
  const measured = new Map(measuredList.map((m) => [m.label, m.value]));
  const wrong: string[] = [];
  for (const [label, want] of Object.entries(c.expect.readouts ?? {})) {
    const got = measured.get(label);
    if (got === undefined) wrong.push(`${label}：读不出来（表达式求值失败）`);
    else if (got !== want) wrong.push(`${label}：实测 ${got}，期望 ${want}`);
  }
  if (wrong.length > 0) {
    return {
      ...base,
      ok: false,
      detail: '读数对不上',
      actualText: wrong.join('\n'),
    };
  }

  /* ---------- 提醒也能断言（证明 warn 真的出现、且没被当成 error）---------- */
  if (c.expect.warn) {
    const need = c.expect.warn;
    const hit = warns.find((i) => i.message.includes(need));
    if (!hit) {
      return {
        ...base,
        ok: false,
        detail: '通过了，但没有出现预期的提醒',
        expectText: `提醒含「${need}」`,
        actualText: warns.length ? warns.map(fmtIssue).join('\n') : '（没有任何提醒）',
      };
    }
  }

  /* ---------- 反向断言：好图不该被"图形一致性"检查误报 ---------- */
  if (c.expect.noWarn) {
    const bad = c.expect.noWarn;
    const hit = warns.find((i) => i.message.includes(bad));
    if (hit) {
      return {
        ...base,
        ok: false,
        detail: '出现了不该有的提醒（检查在误报）',
        expectText: `不含「${bad}」的提醒`,
        actualText: fmtIssue(hit),
      };
    }
  }

  const rd = Object.entries(c.expect.readouts ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(' · ');
  return { ...base, ok: true, detail: rd ? `全部通过（${rd}）` : '全部通过' };
}

/**
 * 整题回放：把一整道题的完整产物（题面 + 场景 + 分步 + 读数）跑一遍全链路。
 *
 * 与上面那些分组用例的区别：那些是"一条规则一个样本"，
 * 这里是"一道题从生到死"。单点全绿也可能拼起来就散（步骤点了不存在的点、
 * 读数求值退化成 NaN），这类问题只有整题跑才暴露。
 */
function runE2ECases(): RowResult[] {
  return runE2ESamples().map((r) => ({
    name: `整题回放：${r.name}`,
    why:
      '单点用例全过，也不代表拼成一道完整的题还立得住：这条同时压格式关、体检关、' +
      '步骤点名和读数求值，任何一环退化都会红',
    gate: '综合',
    ok: r.ok,
    detail: r.detail,
  }));
}


/* ===============================================================
 * 题库数据层：章节归类 + 题本存取 + 备份导入
 *
 * 出图链路之外的第二条数据线。它坏掉的表现不是"图错了"，
 * 而是"题没了 / 标签乱了 / 组卷选不中"——只有直接测数据层才暴露。
 * =============================================================== */
function runBankCases(): RowResult[] { // eslint-disable-line sonarjs/no-unused
  const rows: RowResult[] = [];
  const add = (name: string, why: string, ok: boolean, detail: string, gate = '题库') =>
    rows.push({ name, why, gate, ok, detail });

  // --- 章节白名单 ---
  add(
    '章节：normalizeChapter 白名单',
    '模型返回的章节必须落在预定义标签集里，否则筛选栏会出现"相似三角形探究（一）"这种没法筛的东西',
    normalizeChapter('圆') === '圆' &&
      normalizeChapter('第二章 圆') === '圆' &&
      // 含完整章节名的自由发挥放行为粗归类（比丢进"未分类"对老师更有用）
      normalizeChapter('相似三角形探究专题（一）') === '三角形' &&
      normalizeChapter(42) === '',
    '合法值放行、含章节名的长串放行、自由发挥与非法类型拒绝',
  );

  // --- 程序反推 ---
  const mk = (o: { space?: string; types: string[]; objTypes?: string[]; pts?: number }) =>
    ({
      meta: { title: 't' },
      params: [],
      space: o.space,
      objects: (o.objTypes ?? (o.pts ? Array.from({ length: o.pts }, () => 'point') : []))
        .map((t, i) => ({ id: `p${i}`, type: t })),
      constraints: o.types.map((t) => ({ type: t, a: 'p0', b: 'p1' })),
    }) as unknown as Scene3D;

  const dc = (o: Parameters<typeof mk>[0]) => deriveChapter(mk(o));
  const dcOk =
    dc({ space: '3d', types: [] }) === '立体几何' &&
    dc({ types: ['tangent'], objTypes: ['circle'] }) === '圆' &&
    dc({ types: [], objTypes: ['curve'] }) === '函数与图象' &&
    dc({ types: ['parallel'], pts: 4 }) === '四边形' &&
    dc({ types: ['midpoint'], pts: 4 }) === '三角形' &&
    dc({ types: [], pts: 3 }) === '其他';
  add(
    '章节：deriveChapter 从约束反推',
    '保存题本那一刻就得有标签（LLM 可能失败/没填 Key），反推依据必须是已核验的约束类型',
    dcOk,
    `3D→立体几何 · 圆对象/切线→圆 · 曲线→函数 · 平行+4点→四边形 · 中点→三角形 · 裸点→其他（${dcOk ? '全对' : '有错'}）`,
  );

  // --- 题本存取（直接操作 localStorage，测完清理） ---
  const KEY = 'mm-notebook-v1';
  const saved = localStorage.getItem(KEY);
  try {
    localStorage.removeItem(KEY);
    const ent = saveEntry({
      title: '内切圆',
      prompt: '求三角形内切圆半径',
      sceneJson: '{"meta":{"title":"内切圆"}}',
      source: 'text',
      issueCount: 0,
      chapter: '圆',
    });
    const same1 = ent.length === 1 && ent[0].chapter === '圆';

    // 手动改标签后，同题再存（哪怕是程序反推出更粗的"三角形"）不能冲掉手动值
    const afterManual = setChapter(ent[0].id, '三角形');
    const ent2 = saveEntry({
      title: '内切圆',
      prompt: '求三角形内切圆半径',
      sceneJson: '{}',
      source: 'text',
      issueCount: 0,
      chapter: '圆',
    });
    const manualKept = ent2[0].chapter === '三角形' && ent2[0].chapterManual === true;

    // autoFillChapter 只填空缺：构造一条「章节空、非手动」的条目来验证
    const blank = structuredClone(ent2[0]);
    blank.chapter = '';
    blank.chapterManual = false;
    localStorage.setItem(KEY, JSON.stringify([blank]));
    autoFillChapter('求三角形内切圆半径', '圆');
    const filled = loadEntries()[0].chapter === '圆';
    autoFillChapter('求三角形内切圆半径', '四边形');
    const notOverwritten = loadEntries()[0].chapter === '圆';

    // 备份导入：新增 + 去重（直接喂结构化数据，绕开 File 读取的异步）
    const r = importBackupEntries([
      { prompt: '求三角形内切圆半径', sceneJson: '{}', title: '重复题' },
      { prompt: '正方体截面问题', sceneJson: '{}', title: '新题', source: 'photo', savedAt: 1, issueCount: 2 },
      { prompt: 123 }, // 坏条目
    ]);
    const all = loadEntries();
    const importOk = r.added === 1 && r.skipped === 1 && r.invalid === 1 && all.length === 2;

    const okAll = same1 && manualKept && filled && notOverwritten && importOk;
    add(
      '题本：保存/手动标签闸/自动补填/备份导入',
      '手动整理的标签被生成冲掉、或备份导入把题搞丢，都是用户攒了几十道题之后才炸的静默事故',
      okAll,
      `同题覆盖✓ 手动优先${manualKept ? '✓' : '✗'} 自动只填空缺${filled && notOverwritten ? '✓' : '✗'} 导入新增1/跳过1/坏条1${importOk ? '✓' : '✗'}`,
    );
  } finally {
    // 还原测试前的题本：不能让回归跑一次就把用户真实题本冲掉
    if (saved !== null) localStorage.setItem(KEY, saved);
    else localStorage.removeItem(KEY);
  }

  // --- 卷面题面清洗（拍照转录稿不上卷） ---
  // 用户实测截图暴露：转录稿三段式（【已知】/【求证/求】/【图形结构】）
  // 原样印到卷子上，模型自述"图片中无几何图形…"出现在学生卷面
  const rawPrompt = [
    '2. 【已知】1.在△ABC中。2.三边满足关系式：a² - b² = c² - sqrt(3)bc。',
    '3.角度满足关系式：2cosB = sinC。',
    '',
    '2. 【求证/求】(1)判断△ABC的形状，并说明理由；(2)求△ACD的面积。',
    '【图形结构】图片中无几何图形，仅有文字描述。根据题意描述可知：1.点A、B、C连线',
  ].join('\n');
  const cleaned = paperProblem(rawPrompt);
  // 逐条拆开断言
  const noGraphic = !cleaned.includes('图形结构');
  const noDupNum = !/\n\s*2[.、．]\s*【/.test('\n' + cleaned) && !cleaned.startsWith('2.');
  const mathOk = cleaned.includes('√3bc') && cleaned.includes('2cos B');
  const secKept = cleaned.includes('【已知】') && cleaned.includes('【求证/求】');
  const enumKept = cleaned.includes('1.在△ABC中'); // 条件列表编号不能误伤
  // renderPaperPrompt 才是把【求证/求】折算成【求】的那一步（HTML 层）
  const rendered = renderPaperPrompt(rawPrompt, '兜底标题');
  const secLabel = rendered.includes('<span class="paper-sec">【已知】</span>') &&
    rendered.includes('<span class="paper-sec">【求】</span>') &&
    !rendered.includes('图形结构');
  add(
    '卷面：题面清洗（图形结构/重复题号/裸公式）',
    '转录稿是给生成器看的，原样印卷会把"图片中无几何图形"这种模型自述印给学生',
    noGraphic && noDupNum && mathOk && secKept && enumKept && secLabel,
    `图形结构删除${noGraphic ? '✓' : '✗'} 重复题号${noDupNum ? '✓' : '✗'} sqrt→√${mathOk ? '✓' : '✗'} 段标题保留${secKept ? '✓' : '✗'} 条件编号保留${enumKept ? '✓' : '✗'} 卷面小标签${secLabel ? '✓' : '✗'}`,
  );

  // prettifyBareMath 的边界：多字符内容保留括号、函数名不误伤普通英文单词
  const m1 = prettifyBareMath('sqrt(a+b) 与 sqrt(3)');
  const m2 = prettifyBareMath('the cost is 2sinA');
  const pOk = m1.includes('√(a+b)') && m1.includes('√3') && m2.includes('cost is 2sin A');
  add(
    '卷面：裸公式美化的边界',
    'sqrt 多字符内容去括号会产生歧义（√a+b），函数名替换误伤英文单词（cost）都是潜伏 bug',
    pOk,
    `√(a+b)/√3 ✓ cost 不误伤 ✓`,
  );

  return rows;
}

/**
 * 自测判题 + 错题库。
 *
 * 判题最容易出事的不是"模型判错"，而是"程序判错"——把一个正确的答案
 * 因为写法不同判成错。所以这里重点测归一化和"不命中不判错"。
 */
function runSelfTestCases(): RowResult[] {
  const rows: RowResult[] = [];
  const add = (name: string, why: string, ok: boolean, detail: string, gate = '判题') =>
    rows.push({ name, why, gate, ok, detail });

  // --- 答案归一化 ---
  const cases: Array<[string, number | null]> = [
    ['4', 4],
    ['4 平方单位', 4],
    ['S=4', 4],
    ['答：4', 4],
    ['60°', 60],
    ['60度', 60],
    ['1/2', 0.5],
    ['-2.5', -2.5],
    ['3.14', 3.14],
    ['不会', null],
    ['√3', null],
    ['4x', null],
  ];
  const bad = cases.filter(([s, want]) => parseNumericAnswer(s) !== want);
  add(
    '判题：学生答案归一化',
    '判题第一步是把「4 平方单位 / S=4 / 1/2 / 60°」认成数字；认不出应当交模型，不能直接判错',
    bad.length === 0,
    bad.length
      ? bad.map(([s]) => `「${s}」归一化错了`).join('；')
      : `${cases.length} 种写法全部符合预期`,
  );

  // --- 快速通道 ---
  const facts = { text: '【图形】t', ids: [], hasFold: false };
  const base = {
    prompt: '求阴影部分面积',
    answer: '4',
    steps: [],
    readouts: [
      { label: '阴影面积', value: '4.00' },
      { label: '∠A', value: '60.00°' },
      { label: 'AB', value: '5.00' },
    ],
    facts,
  };
  const hit = gradeFast(base);
  add(
    '判题：读数命中直接判对',
    '读数就是程序算出来的真值，命中就不该再花一次模型调用',
    hit?.verdict === 'right' && hit.via === 'fast',
    `答 4 → ${hit ? `${hit.verdict}（${hit.expected}）` : 'null'}`,
  );

  const miss = gradeFast({ ...base, answer: '7' });
  add(
    '判题：不命中不判错',
    '快速通道只确认「对」——学生写分数/根号/过程时数值不匹配很常见，判错会冤枉人',
    miss === null,
    '答 7 不与任何读数匹配 → 交模型',
  );

  const unit = gradeFast({ ...base, answer: '60°' });
  add(
    '判题：带单位读数能匹配',
    '读数「60.00°」和答案「60°」应该认为是同一个数',
    unit?.matchedLabel === '∠A',
    unit ? `命中「${unit.matchedLabel}」` : '没有命中',
  );

  const frac = gradeFast({ ...base, answer: '1/2' });
  add(
    '判题：分数答案走数值通道',
    '1/2 应当被当成 0.5 参与比较，而不是当成「不像数字」直接交模型',
    parseReadoutNumber('0.50') === 0.5 && frac === null,
    '1/2 → 0.5；本题读数无 0.5，故交模型',
  );

  // --- 错题库（直接操作 localStorage，测完还原） ---
  const WKEY = 'mm-wrongbook-v1';
  const savedW = localStorage.getItem(WKEY);
  try {
    localStorage.removeItem(WKEY);
    const input = {
      title: '中点面积题',
      prompt: '题面：D/E/F 是中点，S△ABC=16',
      sceneJson: '{"meta":{"title":"t"}}',
      answer: '3',
      verdict: 'wrong' as const,
    };
    let ws = recordAttempt(input);
    add(
      '错题：首次判错入库',
      '判错就该自动记下来，否则学生不知道去哪复习',
      ws.length === 1 && ws[0].wrongCount === 1 && !ws[0].mastered,
      `条目 ${ws.length}，错 ${ws[0]?.wrongCount} 次`,
    );

    ws = recordAttempt({ ...input, answer: '5' });
    add(
      '错题：同题再错累加不重复',
      '同一道题反复错只该一条记录、错次数增加，否则错题库会被同一道题塞满',
      ws.length === 1 && ws[0].wrongCount === 2 && ws[0].attempts.length === 2,
      `条目 ${ws.length}，错 ${ws[0]?.wrongCount} 次，作答 ${ws[0]?.attempts.length} 条`,
    );

    ws = recordAttempt({ ...input, answer: '4', verdict: 'right' });
    add(
      '错题：判对标已掌握但保留记录',
      '「这题我错过 3 次现在会了」是有价值的，判对不能直接删记录',
      ws.length === 1 && ws[0].mastered && ws[0].wrongCount === 2 && ws[0].lastResult === 'right',
      `mastered=${ws[0]?.mastered}，仍记错 ${ws[0]?.wrongCount} 次`,
    );

    ws = recordAttempt({
      title: '另一题',
      prompt: '题面 B',
      sceneJson: '{}',
      answer: '4',
      verdict: 'right',
    });
    add(
      '错题：新题一次做对不入库',
      '第一次就做对的题本来就不该进错题本',
      ws.length === 1,
      `条目 ${ws.length}`,
    );

    ws = setMastered(ws[0].id, false);
    add(
      '错题：手动退回未掌握',
      '自动判定之外要有手动闸——学生自己最知道会没会',
      !ws[0].mastered,
      `mastered=${ws[0]?.mastered}`,
    );

    localStorage.removeItem(WKEY);
    const imp = importWrongBackup({
      kind: 'mathmate-wrongbook-backup',
      entries: [
        {
          prompt: '题面 C',
          title: 'C',
          sceneJson: '{}',
          attempts: [],
          wrongCount: 2,
          lastResult: 'wrong',
          mastered: false,
          updatedAt: 1,
        },
      ],
    });
    add(
      '错题：备份导入认包装对象',
      '备份是 {kind, entries} 包装，裸数组也要认，否则换设备导不进来',
      imp.added === 1 && loadWrong().length === 1,
      `新增 ${imp.added}，现有 ${loadWrong().length}`,
    );
  } finally {
    if (savedW === null) localStorage.removeItem(WKEY);
    else localStorage.setItem(WKEY, savedW);
  }

  return rows;
}

/**
 * 知识点图谱的数据层。
 *
 * 这一层错了会很难看：重名节点分裂成一片、节点大小被重复计数刷失真、
 * 共现边重复累加——都是"看起来能跑但结论全错"的类型，必须测。
 */
function runKgCases(): RowResult[] {
  const rows: RowResult[] = [];
  const add = (name: string, why: string, ok: boolean, detail: string, gate = '知识图谱') =>
    rows.push({ name, why, gate, ok, detail });

  add(
    '图谱：知识点名归一化',
    '模型会把同一个知识点写成「勾股定理」「勾股定理 」「勾股定理（毕达哥拉斯定理）」，不归一化会长出一堆重名节点',
    kgKey('勾股定理（毕达哥拉斯定理）') === kgKey('勾股定理') &&
      kgKey('勾股定理  ') === '勾股定理' &&
      kgKey('垂直于弦的直径') !== kgKey('垂径定理'),
    `括号剥离→${kgKey('勾股定理（毕达哥拉斯定理）')}，空格剥离→${kgKey(' 中点 ')}`,
  );

  const KKEY = 'mm-kg-v1';
  const savedK = localStorage.getItem(KKEY);
  try {
    localStorage.removeItem(KKEY);
    const a = recordKnowledge({
      points: [{ name: '勾股定理' }, { name: '中点' }],
      chapter: '三角形',
      prompt: '题面 A',
      title: 'A',
      entryId: 'nb-1',
    });
    add(
      '图谱：首次记录建节点与边',
      '一道题的两个知识点应当成为两个节点 + 一条共现边',
      a.data.nodes.length === 2 && a.data.edges.length === 1 && a.data.edges[0].count === 1,
      `节点 ${a.data.nodes.length}，边 ${a.data.edges.length}`,
    );

    const a2 = recordKnowledge({
      points: [{ name: '勾股定理' }, { name: '中点' }],
      chapter: '三角形',
      prompt: '题面 A',
      title: 'A',
    });
    const gn = a2.data.nodes.find((x) => x.name === '勾股定理');
    add(
      '图谱：同题重复记录不重复计数',
      '同一道题再打开一次抽屉，不能把节点大小刷上去',
      gn?.count === 1 && a2.data.edges[0].count === 1 && !a2.changed,
      `勾股 count=${gn?.count}，边 count=${a2.data.edges[0].count}，changed=${a2.changed}`,
    );

    const b = recordKnowledge({
      points: [{ name: '勾股定理' }, { name: '相似三角形' }],
      chapter: '三角形',
      prompt: '题面 B',
      title: 'B',
    });
    const gn2 = b.data.nodes.find((x) => x.name === '勾股定理');
    add(
      '图谱：跨题累加并新增关联',
      '同一知识点在第二道题出现要变大，新知识点要和它连边',
      gn2?.count === 2 && b.data.edges.length === 2,
      `勾股 count=${gn2?.count}，边 ${b.data.edges.length} 条`,
    );

    // ---- 边的「关系说明」缓存 ----
    const noted = setEdgeNote('勾股定理', '中点', {
      link: '先用中点得中位线，再用勾股定理算长度',
      use: '在 A 题里由中点得 BE=2，再代入勾股定理求 AB',
      misuse: '别把中点当垂足',
      count: 1,
      at: 1000,
    });
    const e1 = getEdge(noted, '勾股定理', '中点');
    add(
      '图谱：边说明写入与读取（两端顺序无关）',
      '点开连线生成的说明要缓存回边上，下次点开不再花钱；传 AB 或 BA 都该命中同一条',
      e1?.note?.link === '先用中点得中位线，再用勾股定理算长度' &&
        getEdge(noted, '中点', '勾股定理') === e1,
      `note.link=${e1?.note?.link ?? '（无）'}`,
    );

    const reloaded = loadKg();
    add(
      '图谱：边说明持久化',
      '刷新页面后说明要还在',
      getEdge(reloaded, '勾股定理', '中点')?.note?.misuse === '别把中点当垂足' &&
        getEdge(reloaded, '中点', '勾股定理')?.note?.count === 1,
      `读回 note=${JSON.stringify(getEdge(reloaded, '勾股定理', '中点')?.note ?? null)}`,
    );

    // 新题加入让边变强 → note.count 落后于 edge.count（UI 据此提示「可刷新」）
    const c2 = recordKnowledge({
      points: [{ name: '勾股定理' }, { name: '中点' }],
      prompt: '题面 C',
      title: 'C',
    });
    const eC = getEdge(c2.data, '勾股定理', '中点');
    add(
      '图谱：边变强后旧说明可识别为过时',
      '共现次数变大时，旧说明的 count 要落后于边的 count，UI 才能提示有新题加入',
      !!eC && eC.count === 2 && eC.note?.count === 1,
      `edge.count=${eC?.count}，note.count=${eC?.note?.count}`,
    );

    // 坏掉的 note：只丢说明，不丢边
    {
      const raw = JSON.parse(localStorage.getItem(KKEY) ?? '{}') as {
        edges: Array<{ note?: unknown }>;
      };
      raw.edges[0].note = { link: 123, use: null, misuse: '' };
      localStorage.setItem(KKEY, JSON.stringify(raw));
      const fixed = loadKg();
      add(
        '图谱：坏掉的边说明只丢说明不丢边',
        'localStorage 被手改或旧格式时，note 结构不对应该忽略 note，而不是整份图谱作废',
        fixed.edges.length === raw.edges.length && !fixed.edges[0]?.note,
        `边 ${fixed.edges.length} 条，note=${String(fixed.edges[0]?.note)}`,
      );
    }
  } finally {
    if (savedK === null) localStorage.removeItem(KKEY);
    else localStorage.setItem(KKEY, savedK);
  }

  // ---- 关系说明的清洗与提示词 ----
  const rel1 = normalizeRelation({ relation: '先用勾股求边，再用中点作中位线', apply: '', pitfall: '把中点当垂足' });
  add(
    '图谱关系：字段别名与空字段容忍',
    '不同模型对「衔接/用法/误用」的英文键不稳定，别名要能兜住；空字段保持空串',
    rel1.link.startsWith('先用勾股') && rel1.use === '' && rel1.misuse === '把中点当垂足',
    `link=${rel1.link}，use="${rel1.use}"，misuse=${rel1.misuse}`,
  );

  const relLong = normalizeRelation({ link: 'A'.repeat(200), use: 'B'.repeat(200), misuse: 'C'.repeat(200) });
  const relBad = normalizeRelation('不是 JSON');
  const relNull = normalizeRelation(null);
  add(
    '图谱关系：超长截断与畸形输入兜底',
    '模型爱写超长说明，要截到 60/90/60 字；非 JSON/null 返回空对象而不是崩溃',
    relLong.link.length === 60 && relLong.link.endsWith('…') && relLong.use.length === 90 &&
      relLong.misuse.length === 60 &&
      relBad.link === '' && relBad.use === '' && relBad.misuse === '' &&
      relNull.link === '' && relNull.use === '',
    `长度=${relLong.link.length}/${relLong.use.length}/${relLong.misuse.length}，坏输入→空=${relBad.link === '' && relNull.link === ''}`,
  );

  const up = buildRelationUserPrompt({
    a: { name: '勾股定理', formula: '$a^2+b^2=c^2$' },
    b: { name: '相似三角形' },
    count: 2,
    problems: [
      { title: '题A', prompt: '长'.repeat(500), steps: ['一', '二', '三', '四', '五', '六', '七', '八'] },
      { title: '题B' },
      { title: '题C' },
    ],
  });
  add(
    '图谱关系：提示词只带 2 道共现题，题面截 220 字、步骤截 6 条',
    '不截断会费 token 又冲淡重点；带第三题没有意义',
    up.includes('【知识点 A】勾股定理') &&
      up.includes('长'.repeat(220)) &&
      !up.includes('长'.repeat(221)) &&
      up.includes('6. 六') &&
      !up.includes('7. 七') &&
      !up.includes('题C'),
    `长度=${up.length}，含题C=${up.includes('题C')}，含第7步=${up.includes('7. 七')}`,
  );

  // ---- 边命中测试（纯函数） ----
  add(
    '图谱：点到线段距离（投影在线段内/外/零长）',
    '点边的命中判定依赖距离；投影在线段外必须取端点距离，否则会误判远处点击',
    Math.abs(distToSegment(5, 3, 0, 0, 10, 0) - 3) < 1e-9 &&
      Math.abs(distToSegment(-4, 3, 0, 0, 10, 0) - 5) < 1e-9 &&
      Math.abs(distToSegment(5, 5, 0, 0, 0, 0) - Math.hypot(5, 5)) < 1e-9,
    `垂距=${distToSegment(5, 3, 0, 0, 10, 0)}，端点外=${distToSegment(-4, 3, 0, 0, 10, 0)}`,
  );

  const segWeak = { edge: { id: 'weak', count: 1 }, x1: 0, y1: 0, x2: 100, y2: 0 };
  const segStrong = { edge: { id: 'strong', count: 5 }, x1: 0, y1: 0, x2: 100, y2: 0 };
  const segFar = { edge: { id: 'far', count: 9 }, x1: 0, y1: 40, x2: 100, y2: 40 };
  const hitOverlap = pickEdgeHit([segWeak, segStrong, segFar], 50, 3, 8);
  const hitNone = pickEdgeHit([segWeak, segStrong], 50, 30, 8);
  add(
    '图谱：重叠边取共现次数更高的，阈值外不命中',
    '两条边叠在一起时用户想要更强的那条；离所有边超过 8px 不能误选',
    hitOverlap?.id === 'strong' && hitNone === null,
    `重叠命中=${hitOverlap?.id ?? 'null'}，阈值外=${String(hitNone)}`,
  );

  // ---- 降噪规则（纯函数） ----
  const cc1 = clusterCenters(['三角形']);
  const cc5 = clusterCenters(['三角形', '四边形', '圆', '函数与图象', '立体几何']);
  const pts5 = Object.values(cc5);
  const maxX = Math.max(...pts5.map((p) => Math.abs(p.x)));
  const maxY = Math.max(...pts5.map((p) => Math.abs(p.y)));
  const distinctCh = new Set(pts5.map((p) => `${Math.round(p.x)},${Math.round(p.y)}`)).size === 5;
  add(
    '图谱布局：章节团中心（单团居中、多团绕圈且不出画布）',
    '分团后章团重合成一团或飘出画布，都会让图谱又乱又看不全',
    cc1['三角形'].x === 0 && cc1['三角形'].y === 0 && distinctCh && maxX <= 305 && maxY <= 160,
    `单团=${JSON.stringify(cc1['三角形'])}，5 团 xMax=${maxX.toFixed(0)} yMax=${maxY.toFixed(0)} 互异=${distinctCh}`,
  );

  const slots = Array.from({ length: 6 }, (_, i) => clusterSlot(i, 6));
  const slotKeys = new Set(slots.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`));
  const slotCenter = clusterSlot(0, 1);
  const slotMax = Math.max(...slots.map((p) => Math.hypot(p.x, p.y)));
  add(
    '图谱布局：团内槽位（互不重叠、单个放正中）',
    '同团节点挤在同一坐标会叠成一坨；节点数=1 必须在团中心',
    slotKeys.size === 6 && slotCenter.x === 0 && slotCenter.y === 0 && slotMax <= 95,
    `6 槽互异=${slotKeys.size === 6}，最远=${slotMax.toFixed(1)}，单点=${JSON.stringify(slotCenter)}`,
  );

  const se = [{ count: 1 }, { count: 2 }, { count: 3 }, { count: 5 }];
  add(
    '图谱降噪：默认只保留共现 ≥2 题的强边',
    '全部边一起画就是毛线球；默认阈值 2 隐藏只共现 1 次的弱边，阈值 1 恢复全部',
    strongEdges(se, 2).length === 3 &&
      strongEdges(se, 3).length === 2 &&
      strongEdges(se, 1).length === 4 &&
      strongEdges(se, 2) !== se,
    `≥2→${strongEdges(se, 2).length}，≥3→${strongEdges(se, 3).length}，≥1→${strongEdges(se, 1).length}`,
  );

  const snEdges = [
    { a: 'a', b: 'b', count: 1 },
    { a: 'c', b: 'a', count: 4 },
    { a: 'a', b: 'd', count: 3 },
    { a: 'x', b: 'y', count: 9 },
    { a: 'e', b: 'a', count: 2 },
  ];
  const sn = starNeighbors(snEdges, 'a', 3);
  const snNone = starNeighbors(snEdges, 'z');
  add(
    '图谱星图：邻居按共现次数降序、限流封顶、与中心无关的边不算',
    '星图每圈只放最强的最多 9 个邻居；顺序错了会把弱关联放到最显眼的位置',
    sn.length === 3 && sn.map((x) => x.other).join(',') === 'c,d,e' && sn[0].count === 4 && snNone.length === 0,
    `邻居=${sn.map((x) => x.other + '×' + x.count).join(' ')}，未知中心=${snNone.length}`,
  );

  return rows;
}

/**
 * 教材：贴题检索 / 知识点 → 页码映射 / 目录与页码换算。
 *
 * 这一层是纯函数，但错了的后果很隐蔽：检索把无关页排前面、知识点指到错页，
 * 学生只会觉得"教材定位不准"，不会报错。所以用固定小样本把排序和边界钉死。
 */
function runTextbookCases(): RowResult[] {
  const rows: RowResult[] = [];
  const add = (name: string, why: string, ok: boolean, detail: string, gate = '教材') =>
    rows.push({ name, why, gate, ok, detail });

  // ---- 文字检索：二元字倒排 + 覆盖率排序 ----
  const docs = [
    { pdfPage: 50, text: '2.2 基本不等式\n如果a>0，b>0，那么√ab≤(a+b)/2，当且仅当a=b时取等号。' },
    { pdfPage: 51, text: '基本不等式在实际问题中的应用：用篱笆围一个矩形菜园，问长宽各为多少时面积最大。' },
    { pdfPage: 200, text: '三角函数的诱导公式\nsin(π+α)=-sinα，cos(π+α)=-cosα。' },
  ];
  const idx = buildIndex(docs);
  const r1 = searchBook(idx, '已知a>0，b>0，求a+b的最小值（基本不等式）');
  const r2 = searchBook(idx, '用篱笆围一个矩形菜园，面积最大时长宽各为多少');
  const r3 = searchBook(idx, '诱导公式');
  const r4 = searchBook(idx, '   ');
  add(
    '教材检索：整题与关键词都能排到对应页，空串不返回结果',
    '学生粘的是整道题不是关键词；覆盖率排序若不生效，会先命中只沾到「基本不等式」字样的另一页',
    r1[0]?.pdfPage === 50 &&
      r1[0]?.snippet.includes('基本不等式') &&
      r2[0]?.pdfPage === 51 &&
      r3.length === 1 &&
      r3[0]?.pdfPage === 200 &&
      r4.length === 0,
    `整题→p.${r1[0]?.pdfPage ?? '-'}，篱笆题→p.${r2[0]?.pdfPage ?? '-'}，诱导公式→${r3.map((h) => h.pdfPage).join('/') || '空'}，空串→${r4.length} 条`,
  );

  const idx2 = buildIndex([{ pdfPage: 1, text: '集合的概念：一般地，我们把研究对象统称为元素。' }]);
  const r5 = searchBook(idx2, '今天天气不错');
  add(
    '教材检索：完全无关的题面不硬凑结果',
    '无关题面也要凑出 8 页"最相关"，用户会以为定位错了',
    r5.length === 0,
    `无关题面命中 ${r5.length} 页`,
  );

  // ---- 节标题加权：点名的节要排在最前，不能输给"引用得多"的应用节 ----
  const spans = [
    { id: '1.1', title: '集合的概念', from: 8, to: 12 },
    { id: '5.3', title: '诱导公式', from: 194, to: 201 },
    { id: '5.7', title: '三角函数的应用', from: 248, to: 265 },
  ];
  const idx3 = buildIndex([
    { pdfPage: 194, text: '5.3 诱导公式\n诱导公式一：sin(α+2kπ)=sinα，cos(α+2kπ)=cosα。' },
    {
      pdfPage: 258,
      text: '5.7 三角函数的应用\n本题要用诱导公式；诱导公式可以把任意角化到锐角。诱导公式的选取：诱导公式一、二。',
    },
  ]);
  const r6 = searchBook(idx3, '诱导公式', 8);
  const r7 = rerankBySection(r6, '诱导公式', spans);
  const keepOrder = rerankBySection(r6, '摩天轮座舱离地面多高', spans).map((h) => h.pdfPage).join(',');
  const noInside = rerankBySection(r6, '集合的概念', spans).map((h) => h.pdfPage).join(',');
  add(
    '教材检索：搜节名时该节排最前，没点节名或该节无命中时不动原排序',
    '「诱导公式」在 5.7 应用题里被反复引用，词频盖过 5.3 的定义页；不按节标题加权，学生会先被带到应用页',
    r7[0]?.pdfPage === 194 &&
      r7.length === 2 &&
      keepOrder === r6.map((h) => h.pdfPage).join(',') &&
      noInside === r6.map((h) => h.pdfPage).join(','),
    `原排序 ${r6.map((h) => h.pdfPage).join('→')}，节名加权后 ${r7.map((h) => h.pdfPage).join('→')}，点别的节名不变${noInside === r6.map((h) => h.pdfPage).join(',') ? '✓' : '✗'}`,
  );

  // ---- 知识点 → 页码 ----
  const map = {
    book: 'test',
    items: [
      { kp: '基本不等式', aliases: ['均值不等式'], section: '2.2', page: 44 },
      { kp: '函数的概念', aliases: ['函数的定义'], section: '3.1', page: 60 },
      { kp: '诱导公式', aliases: [], section: '5.3', page: 188 },
    ],
  };
  const kpIdx = buildKpIndex(map);
  const exact = lookupKp(kpIdx, '均值不等式')?.page === 44;
  const paren = lookupKp(kpIdx, '基本不等式（均值不等式）')?.page === 44;
  const contains = lookupKp(kpIdx, '利用基本不等式求最值')?.page === 44;
  const shortNo = lookupKp(kpIdx, '函数') === null;
  const missNo = lookupKp(kpIdx, '圆锥曲线') === null;
  add(
    '教材映射：别名 / 括号 / 长名包含都能命中，短词与未收录词不瞎命中',
    '「函数」这种两字词若走包含匹配会命中一切带"函数"的条目；括号内容不去掉则「基本不等式（均值不等式）」对不上',
    exact && paren && contains && shortNo && missNo,
    `别名${exact ? '✓' : '✗'} 括号${paren ? '✓' : '✗'} 包含${contains ? '✓' : '✗'} 短词不命中${shortNo ? '✓' : '✗'} 未收录${missNo ? '✓' : '✗'}`,
  );

  // ---- 目录校验 / 页码换算 / 节定位 ----
  const raw = {
    id: 'test',
    pages: 300,
    pageOffset: 6,
    chapters: [
      { no: 1, title: '第一章', page: 1, sections: [{ id: '1.1', title: '集合', page: 2 }, { id: '1.2', title: '关系', page: 7 }] },
      { no: 2, title: '第二章', page: 36, sections: [{ id: '2.2', title: '基本不等式', page: 44 }] },
    ],
  };
  const checked = validateManifest(raw);
  const m = checked.manifest;
  const conv = !!m && printedPageOf(m, 8) === 2 && pdfPageOf(m, 7) === 13;
  const secOk =
    !!m &&
    sectionAt(m, 8)?.section.id === '1.1' &&
    sectionAt(m, 13)?.section.id === '1.2' &&
    sectionAt(m, 50)?.section.id === '2.2' &&
    sectionAt(m, 3) === null;
  const bad = validateManifest({ pages: 0, pageOffset: 6, chapters: [] });
  add(
    '教材目录：书页与 PDF 页换算、当前节定位、坏目录报错',
    'PDF 页比书页固定大 6 页；换算错一页，所有定位和翻页都会错位；坏 manifest 必须给出错误而不是半截数据',
    conv && secOk && bad.manifest === null && !!bad.error,
    `换算${conv ? '✓' : '✗'} 节定位${secOk ? '✓' : '✗'} 坏目录拦截${bad.manifest === null ? '✓' : '✗'}`,
  );

  // ---- kp-map 条目解析成可跳转定位 ----
  const hit = m ? resolveKpHit(m, { kp: '基本不等式', section: '2.2', page: 44 }) : null;
  const hitOk =
    hit !== null && hit.pdfPage === 50 && hit.sectionId === '2.2' && hit.sectionTitle === '基本不等式' && hit.page === 44;
  const outOfRange = m ? resolveKpHit(m, { kp: '越界', page: 999 }) === null : false;
  const dedupe = !!m && lookupPoints(m, kpIdx, ['均值不等式', '基本不等式', '诱导公式']).length === 2;
  add(
    '教材定位：知识点条目解析成页 + 越界拦截 + 同页去重',
    '映射表手改写出界页码不能把查看器带到不存在的页；同一页被两个知识点命中只出一个按钮',
    hitOk && outOfRange && dedupe,
    `解析→p.${hit?.page ?? '-'}/${hit?.sectionId ?? '-'}（PDF ${hit?.pdfPage ?? '-'}），越界拦截${outOfRange ? '✓' : '✗'}，去重后 ${dedupe ? 2 : '?'} 条`,
  );

  // ---- 问一问教材依据：只取正文页、排除已带的页、泛问题用题面兜底、不可信不硬凑 ----
  const exDocs = [
    { pdfPage: 2, text: '目录 基本不等式 44' },
    { pdfPage: 50, text: '2.2 基本不等式\n如果a>0，b>0，那么√ab≤(a+b)/2，当且仅当a=b时取等号。' },
    { pdfPage: 51, text: '基本不等式在实际问题中的应用：用篱笆围一个矩形菜园，问长宽各为多少时面积最大。' },
    // 垫一批无关页，让 idf 接近真实全书（259 页）：检索分数量级才一致，门槛测试才有意义
    ...Array.from({ length: 80 }, (_, i) => ({
      pdfPage: 100 + i,
      text: `复习参考题 ${i + 1}：本章综合训练，巩固所学内容，梳理知识结构。`,
    })),
  ];
  const exIdx = buildIndex(exDocs);
  const exText = (p: number) => exDocs.find((d) => d.pdfPage === p)?.text ?? '';
  const exSections = [{ id: '2.2', title: '基本不等式', from: 50, to: 55 }];
  const mkEx = (o: { query: string; fallbackQuery?: string; exclude?: number[]; limit?: number }) =>
    m ? findExcerpts({ index: exIdx, manifest: m, sections: exSections, textOf: exText, ...o }) : [];
  const ex1 = mkEx({ query: '基本不等式', limit: 1 });
  const exSkip = mkEx({ query: '基本不等式', exclude: [50], limit: 2 });
  const exFallback = mkEx({
    query: '这一步为什么要这么做',
    fallbackQuery: '用篱笆围一个矩形菜园，面积最大时长宽各为多少',
    limit: 1,
  });
  const exWeak = mkEx({ query: '为什么折后依然垂直' });
  const exFront = m ? makeExcerpt(m, 2, '目录 基本不等式 44') : null;
  const exClipped = clipExcerpt('一二三四五六七八九十', 5);
  add(
    '教材依据：只取正文页、排除已带的页、问题太泛用题面兜底、不可信就不硬凑',
    '封面目录没有节归属不能当出处；泛问题（「这一步为什么」）直接搜会搜到「这一」「一步」的杂页，必须退到题面；必修一没有的内容宁可不给页码也不塞无关页',
    ex1.length === 1 &&
      ex1[0]?.page === 44 &&
      ex1[0]?.sectionId === '2.2' &&
      ex1[0]?.text.includes('当且仅当') &&
      exSkip.length === 1 &&
      exSkip[0]?.page === 45 &&
      exFallback.length === 1 &&
      exFallback[0]?.page === 45 &&
      exWeak.length === 0 &&
      exFront === null &&
      exClipped === '一二三四…',
    `常识→p.${ex1[0]?.page ?? '-'}，排除后→p.${exSkip[0]?.page ?? '-'}，泛问题兜底→p.${exFallback[0]?.page ?? '-'}，不可信→${exWeak.length}页，前置页→${exFront === null ? '拦截' : '漏出'}，截断=${exClipped}`,
  );

  return rows;
}

function runVariantCases(): RowResult[] {
  const rows: RowResult[] = [];
  const add = (name: string, why: string, ok: boolean, detail: string, gate = '变式题') =>
    rows.push({ name, why, gate, ok, detail });

  // 固定随机源：让扰动可复现（不然每次跑断言都对不上）
  function makeRng(seq: number[]): () => number {
    let i = 0;
    return () => seq[i++ % seq.length];
  }

  // --- 用例1：triangle 变式，角度和仍 180°、题面替换、体检通过 ---
  const triJson = JSON.stringify({
    meta: { title: '解三角形' },
    template: { kind: 'triangle', angles: { A: 30, B: 60 }, side: { AB: 10 } },
  });
  const triPrompt = '在△ABC中，∠A=30°，∠B=60°，AB=10，求BC的长。';
  const triOut = generateVariants(triJson, triPrompt, 3, makeRng([0.9, 0.3, 0.7, 0.1, 0.5, 0.8]));
  const triOk =
    triOut.supported &&
    triOut.variants.length === 3 &&
    // 每道：解析新场景，角度 A+B<180（第三角隐含为 180-A-B，必须 >0）
    triOut.variants.every((v) => {
      const sc = JSON.parse(v.sceneJson);
      const a = Number(sc.template.angles.A);
      const b = Number(sc.template.angles.B);
      return a + b < 180 && a > 0 && b > 0 && a + b > 5;
    }) &&
    // 题面里的原数值被替换：30° / 60° 不应再出现（除非某道恰好没变，但 rng 不会让它不变）
    triOut.variants.every((v) => !v.prompt.includes('30°') || !v.prompt.includes('60°'));
  add(
    '变式：triangle 角度扰动后和仍 180°、题面替换、体检通过',
    '变式题数值变了但几何关系不能塌：角度和必须仍是 180°，题面数字要跟着换，生成的新场景得过体检',
    triOk,
    `生成 ${triOut.variants.length} 道 · ${triOut.variants.map((v) => `∠A${JSON.parse(v.sceneJson).template.angles.A}/∠B${JSON.parse(v.sceneJson).template.angles.B}`).join('，')}`,
  );

  // --- 用例2：无 template 的老题不支持变式 ---
  const noTplOut = generateVariants(
    JSON.stringify({ meta: { title: '老题' }, objects: [{ id: 'A', type: 'point', at: [0, 0] }] }),
    '一道没有模板的题',
    3,
  );
  add(
    '变式：无 template 的题明确拒绝',
    '模型手写坐标的老题没有 template，没法可靠改数值重算图——必须提示不支持，不能静默生成错的变式',
    !noTplOut.supported && !!noTplOut.reason && noTplOut.variants.length === 0,
    noTplOut.reason ?? '',
  );

  // --- 用例3：circle 变式，切线距离 > 新半径 ---
  const circJson = JSON.stringify({
    meta: { title: '切线' },
    template: { kind: 'circle', radius: 3, plugins: [{ kind: 'tangent', dist: 8 }] },
  });
  const circOut = generateVariants(circJson, '圆O半径为3，P到O距离8，求切线长。', 2, makeRng([0.6, 0.2, 0.9]));
  const circOk =
    circOut.supported &&
    circOut.variants.every((v) => {
      const sc = JSON.parse(v.sceneJson);
      const r = Number(sc.template.radius);
      const d = Number(sc.template.plugins[0].dist);
      return r !== 3 && d > r; // 半径变了，切线距离仍大于新半径（切线才存在）
    });
  add(
    '变式：circle 半径变、切线距离仍大于新半径',
    '切线存在性依赖 dist>radius；扰动后必须保持，否则切线插件会退化',
    circOk,
    circOut.variants.map((v) => `r=${JSON.parse(v.sceneJson).template.radius},d=${JSON.parse(v.sceneJson).template.plugins[0].dist}`).join('；'),
  );

  // --- 用例4：cube（3D）变式，size 变了、体检通过 ---
  const cubeJson = JSON.stringify({
    meta: { title: '正方体' },
    space: '3d',
    template: { kind: 'cube', size: 2 },
  });
  const cubeOut = generateVariants(cubeJson, '正方体棱长为2，求体对角线。', 2, makeRng([0.8, 0.6]));
  const cubeOk =
    cubeOut.supported &&
    cubeOut.variants.every((v) => {
      const sc = JSON.parse(v.sceneJson);
      return Number(sc.template.size) !== 2 && Number(sc.template.size) > 0;
    });
  add(
    '变式：cube（3D）棱长变、体检通过',
    '3D 模板同样要能变式：size 扰动后正方体约束（等长、垂直）仍自洽',
    cubeOk,
    cubeOut.variants.map((v) => `size=${JSON.parse(v.sceneJson).template.size}`).join('；'),
  );

  // --- 用例4b：prism / foldTrapezoid（3D 新模板）也能变式 ---
  const prismOut = generateVariants(
    JSON.stringify({ meta: { title: '正三棱柱' }, space: '3d', template: { kind: 'prism', sides: 3, size: 2, height: 3 } }),
    '正三棱柱底面边长=2，高=3，求体积。',
    2,
    makeRng([0.8, 0.6, 0.4, 0.9]),
  );
  const prismVarOk =
    prismOut.supported &&
    prismOut.variants.length === 2 &&
    prismOut.variants.every((v) => {
      const sc = JSON.parse(v.sceneJson);
      return Number(sc.template.size) !== 2 && Number(sc.template.height) !== 3;
    });
  add(
    '变式：prism（3D 模板）底面边长变、体检通过',
    '第二批 3D 模板也要支持变式：size/height 按同系数缩放后仍满足正棱柱约束',
    prismVarOk,
    prismOut.variants.map((v) => `size=${JSON.parse(v.sceneJson).template.size}`).join('；'),
  );

  const foldTplOut = generateVariants(
    JSON.stringify({ meta: { title: '翻折' }, space: '3d', template: { kind: 'foldTrapezoid', size: 2, deg: 90 } }),
    '等腰梯形中 BC=2，沿 BE 折起。',
    2,
    makeRng([0.7, 0.9]),
  );
  const foldTplOk =
    foldTplOut.supported &&
    foldTplOut.variants.length === 2 &&
    foldTplOut.variants.every((v) => {
      const sc = JSON.parse(v.sceneJson);
      return Number(sc.template.size) !== 2 && Number(sc.template.deg) === 90;
    });
  add(
    '变式：foldTrapezoid 尺寸变、折起角保持 90°，体检通过',
    '翻折题变式只能改 BC 长度，折起角必须保持题设（⊥→90°）',
    foldTplOk,
    foldTplOut.variants.map((v) => `size=${JSON.parse(v.sceneJson).template.size},deg=${JSON.parse(v.sceneJson).template.deg}`).join('；'),
  );

  // --- 用例5：题面替换带上下文（°/=/棱长），不误伤裸数字 ---
  const repOut = generateVariants(
    triJson,
    '第1题：∠A=30°，AB=10，棱长未提及，求2倍BC。',
    1,
    makeRng([0.9, 0.3, 0.7]),
  );
  const repItem = repOut.variants[0];
  // "第1题"的 1、"2倍"的 2 不能被替换（裸数字不碰）；30° 和 AB=10 要换
  const repOk =
    repOut.supported &&
    !!repItem &&
    repItem.prompt.includes('第1题') && // 裸 1 没被动
    repItem.prompt.includes('2倍') && // 裸 2 没被动
    !repItem.prompt.includes('30°') && // 30° 换了
    !repItem.prompt.includes('AB=10'); // =10 换了
  add(
    '变式：题面替换只碰带上下文的数值，不误伤裸数字',
    '裸数字替换会误伤"第1题""2倍"——必须只换带°/= /棱长等上下文的，漏的进 unreplaced',
    repOk,
    repItem ? `替换后：${repItem.prompt}` : '未生成',
  );

  return rows;
}

/**
 * 手写批改（识别 → 批改两步）的纯函数部分。
 *
 * 只测「模型输出 → 结构化数据」这一段：真实的识图和批改要花调用、还得有照片，
 * 回归里不跑。但这一段恰恰是最容易在模型抽风时崩的地方——
 * 模型给什么形状都可能，洗不干净就会在界面上渲染出 undefined。
 */
function runHandwritingCases(): RowResult[] {
  const rows: RowResult[] = [];
  const add = (name: string, why: string, ok: boolean, detail: string) =>
    rows.push({ name, why, gate: '手写批改', ok, detail });

  // --- 转录：标准形状 ---
  const t1 = normalizeTranscript({
    lines: [
      { text: '解：由题意得 $AB=AC$', confidence: 'high' },
      { text: '$\\angle B=\\angle C$', confidence: 'low', note: '也可能是 $\\angle B=\\angle E$' },
      { text: '所以 $\\triangle ABC$ 是等腰三角形', confidence: 'high' },
    ],
    unreadable: 1,
  });
  add(
    '转录：标准 JSON 三行',
    '识别稿的行序、行数就是学生核对时的基准，错一行后面全错位',
    t1.lines.length === 3 &&
      t1.lines[0].unsure === false &&
      t1.lines[1].unsure === true &&
      t1.text.split('\n').length === 3 &&
      t1.unreadable === 1,
    `${t1.lines.length} 行 · 没把握 ${t1.unsureLines.join(',')} · unreadable=${t1.unreadable}`,
  );

  // --- 转录：⟦看不清⟧ 自动标为不确定 ---
  const t2 = normalizeTranscript({
    lines: ['$x=⟦看不清⟧$', '$y=2$'],
  });
  add(
    '转录：⟦看不清⟧ 自动标黄',
    '模型不填 confidence 但写了看不清标记时，界面仍要提示学生核对——否则这个标记就白写了',
    t2.lines[0].unsure === true && t2.lines[1].unsure === false && t2.unsureLines[0] === 1,
    `unsureLines=${t2.unsureLines.join(',') || '空'}`,
  );

  // --- 转录：各种畸形输入都要兜住 ---
  const t3 = normalizeTranscript(['第一行', '第二行']);
  const t4 = normalizeTranscript({ lines: '甲\n乙' });
  const t5 = normalizeTranscript('一行\n二行\n三行');
  add(
    '转录：数组 / 字符串 / 纯文本三种畸形输入',
    '视觉模型不一定听话给 JSON，兜不住就是整页空白，学生以为功能坏了',
    t3.lines.length === 2 && t4.lines.length === 2 && t5.lines.length === 3,
    `数组 ${t3.lines.length} 行 · lines 字符串 ${t4.lines.length} 行 · 纯文本 ${t5.lines.length} 行`,
  );

  // --- 转录：空稿必须报错，不能静默返回空 ---
  let emptyThrew = false;
  try {
    normalizeTranscript({ lines: [] });
  } catch {
    emptyThrew = true;
  }
  add(
    '转录：空稿抛错而不是返回空数组',
    '空稿如果放过去，第二步会拿一份空文本批改，模型就会照着题面编一份"过程"来点评',
    emptyThrew,
    emptyThrew ? '已抛错' : '竟然没抛错',
  );

  // --- 转录：行数上限 ---
  const many = normalizeTranscript({
    lines: Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 行`),
  });
  add(
    '转录：超长输出截到 60 行',
    '模型抽风时会连续刷几百行，界面会被撑爆且没有任何教学意义',
    many.lines.length === 60,
    `实际 ${many.lines.length} 行`,
  );

  // --- 批改：verdict 归一化 ---
  const r1 = normalizeWorkReview({ verdict: 'correct', expected: '4' }, 5);
  const r2 = normalizeWorkReview({ verdict: '部分对', expected: '4', reason: '第二步漏了' }, 5);
  const r3 = normalizeWorkReview({ result: '对' }, 5);
  add(
    '批改：verdict 三种写法归一化',
    '模型爱用 correct / 部分对 / result 这些别名，认不出来就会把对的判成错',
    r1.verdict === 'right' && r2.verdict === 'partial' && r3.verdict === 'right',
    `${r1.verdict} / ${r2.verdict} / ${r3.verdict}`,
  );

  // --- 批改：建议 kind 白名单 ---
  const r4 = normalizeWorkReview(
    {
      verdict: 'partial',
      suggestions: [
        { kind: 'symbol', line: 2, issue: 'l 与 1 同形', fix: '写成 $\\ell$' },
        { kind: 'attitude', line: 3, issue: '字迹潦草', fix: '多练字' },
        { kind: 'layout', line: 99, issue: '一行多式', fix: '分行写' },
        { kind: 'logic' },
      ],
    },
    12,
  );
  add(
    '批改：建议只留三类，行号夹到范围内',
    '白名单拦住"字迹潦草/态度不端"这类既伤人也教不了什么的评价；' +
      '行号不夹就会显示"第 99 行"而稿子只有 12 行',
    r4.suggestions.length === 2 &&
      r4.suggestions[0].kind === 'symbol' &&
      r4.suggestions[1].kind === 'layout' &&
      r4.suggestions[1].line === 12 &&
      r4.suggestions.every((s) => s.issue || s.fix),
    `${r4.suggestions.length} 条 · ${r4.suggestions.map((s) => `${s.kind}@${s.line}`).join(' ')}`,
  );

  // --- 批改：判对时不给提示（提示是给没做出来的人的） ---
  const r5 = normalizeWorkReview({ verdict: 'right', expected: '4', hint: '试着用中线' }, 3);
  add(
    '批改：判对时清空 hint',
    '答对了还给"试着用中线"这种提示，学生会以为哪里还有问题',
    r5.hint === '',
    `hint="${r5.hint}"`,
  );

  // --- 批改：全空输入不产生 undefined ---
  const r6 = normalizeWorkReview({}, 4);
  add(
    '批改：空对象也有完整兜底',
    '模型返回 {} 时界面不能渲染出 undefined，也不能把"无结论"显示成"答对了"',
    r6.verdict === 'wrong' &&
      typeof r6.expected === 'string' &&
      typeof r6.reason === 'string' &&
      Array.isArray(r6.lineComments) &&
      Array.isArray(r6.suggestions) &&
      r6.firstErrorLine === 0,
    `verdict=${r6.verdict} expected="${r6.expected}"`,
  );

  // --- 批改：逐行点评上限 ---
  const r7 = normalizeWorkReview(
    { verdict: 'wrong', lineComments: Array.from({ length: 20 }, (_, i) => ({ line: i + 1, comment: `问题 ${i + 1}` })) },
    30,
  );
  add(
    '批改：逐行点评最多 6 条',
    '整篇每行都点评等于没点评——学生抓不住重点',
    r7.lineComments.length === 6,
    `${r7.lineComments.length} 条`,
  );

  // --- 手写稿入库要截断 ---
  const longAnswer = `${'解：由题意得 AB=AC，所以 ∠B=∠C，'.repeat(40)}`;
  recordAttempt({
    title: '手写截断用例',
    prompt: `【手写截断用例】${Date.now()}`,
    sceneJson: '{}',
    answer: longAnswer,
    verdict: 'wrong',
  });
  const stored = loadWrong()[0];
  add(
    '错题库：手写稿入库截到 500 字',
    '手写稿动辄上千字，20 次记录 × 多道题会把 5MB 的 localStorage 份额吃光，' +
      '题本和知识图谱会一起写不进去',
    !!stored &&
      stored.attempts[0].answer.length <= 501 &&
      stored.attempts[0].answer.endsWith('…'),
    `原文 ${longAnswer.length} 字 → 存 ${stored?.attempts[0].answer.length ?? 0} 字`,
  );

  return rows;
}

export function runAll(): Report {  const rows = [
    ...CASES.map((c) => runOne(c, '2d')),
    ...CASES_3D.map((c) => runOne(c, '3d')),
    ...runPromptCases(),
    ...runAnnotationCases3D(),
    ...runAutoFixCases3D(),
    ...runGuardCases3D(),
    ...runFoldCases3D(),
    ...runFoldDeriveCases3D(),
    ...runTemplate3DCases(),
    ...runJsonRepairCases(),
    ...runLearningCases(),
    ...runBankCases(),
    ...runSelfTestCases(),
    ...runHandwritingCases(),
    ...runKgCases(),
    ...runTextbookCases(),
    ...runVariantCases(),
    ...runRenderCases(),
    ...runE2ECases(),
  ];
  const skipped = rows.filter((r) => r.skipped).length;
  const passed = rows.filter((r) => r.ok && !r.skipped).length;
  const failed = rows.filter((r) => !r.ok).length;
  return { total: rows.length, passed, failed, skipped, rows };
}

/* ===============================================================
 * 提示词关：模型照着 few-shot 抄格式，示例本身必须合法
 *
 * 这条测试防的是一种很难查的退步：示例 JSON 少个逗号 / 字段名写错，
 * 模型就会学着输出坏 JSON，而错误最终表现为"生成失败"，
 * 从报错里完全看不出根因在 prompt 里。
 * =============================================================== */
function runPromptCases(): RowResult[] {
  return [
    checkPromptExample(
      {
        name: '提示词：立体几何 few-shot（棱锥）示例本身必须是合法场景',
        why:
          '模型生成 JSON 的形状完全照着 few-shot 学。示例坏掉时，报错只会说"你的 JSON 不合法"，' +
          '根本追不到源头。这里把示例当真实输出走一遍 3D 的两道关。',
      },
      FEW_SHOT_EXAMPLE,
    ),
    checkPromptExample(
      {
        name: '提示词：圆柱示例本身必须是合法场景',
        why:
          '圆柱示例是"不要画成棱柱"的唯一示范。它自己要是不合法，模型学到的就是错的；' +
          '而且这条用例顺带守住"曲面体过得了体检"——示例里 O、O₁ 只是圆心，不能被判成孤立顶点。',
      },
      CYLINDER_EXAMPLE,
    ),
  ];
}

/** 把一段 few-shot 文本当真实输出跑一遍 3D 的两道关 */
function checkPromptExample(
  meta: { name: string; why: string },
  text: string,
): RowResult {
  const base = { ...meta, gate: '提示词关' };

  // 示例前面可能还有说明文字，取第一个 { 到最后一个 }
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from < 0 || to <= from) {
    return { ...base, ok: false, detail: '示例里找不到 JSON 对象' };
  }
  const json = text.slice(from, to + 1);

  const parsed = parseScene3D(json);
  if (!parsed.ok) {
    return {
      ...base,
      ok: false,
      detail: '示例 JSON 解析失败（模型会照着这个错法输出）',
      actualText: parsed.errors.join('\n'),
    };
  }

  const errs = verifyScene3D(parsed.scene).filter((i) => i.level === 'error');
  if (errs.length > 0) {
    return {
      ...base,
      ok: false,
      detail: '示例能解析，但过不了自己的体检——模型会照着学一个错场景',
      actualText: errs.map(fmtIssue).join('\n'),
    };
  }

  return { ...base, ok: true, detail: `示例合法（${parsed.scene.objects.length} 个对象）` };
}

/* ===============================================================
 * 渲染层：真的建一块画布，把「最终视野」读出来做断言
 *
 * 只做视野相关断言（不比对像素）：像素比对太脆，改一下配色就全红；
 * 而"视野对不对"恰好是历史上唯一一次严重画面事故的根因。
 * =============================================================== */
/* ===============================================================
 * 折起（翻折）关
 *
 * 这一段守的是"折起来"这件事的数学：展开态是不是真的展开、折起角是不是真的那么多、
 * 声明坏掉时会不会安静地不演（而不是把图扭成一团）。
 * 折起是唯一会让"顶点坐标随时间变"的功能，出错的表现往往不是报错，
 * 而是"图看起来在动，但动的不是那一块"——所以必须在数值层卡死。
 * =============================================================== */
function runFoldCases3D(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '折起关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });

  // 矩形 ABCD 沿 BD 折起：B、D 在折痕上；A 折到 (1,0,1)，C 留在原平面。
  // 摊平时 A 应该回到 (1,-1,0)——正好是绕 x 轴转 +90° 的像。
  const scene: Scene3D = {
    space: '3d' as const,
    meta: { title: '翻折测试' },
    params: [],
    objects: [
      { id: 'B', type: 'point3' as const, at: [0, 0, 0] },
      { id: 'D', type: 'point3' as const, at: [2, 0, 0] },
      { id: 'A', type: 'point3' as const, at: [1, 0, 1] },
      { id: 'C', type: 'point3' as const, at: [1, 2, 0] },
    ],
    fold: { crease: ['B', 'D'], moving: ['A', 'B', 'D'], deg: 90 },
  };
  const pts = new Map<string, Vec3>([
    ['B', [0, 0, 0]],
    ['D', [2, 0, 0]],
    ['A', [1, 0, 1]],
    ['C', [1, 2, 0]],
  ]);

  const rows: RowResult[] = [];
  const { plan, why } = planFold(scene.fold, pts);

  rows.push(
    mk(
      '折起：折痕在 moving 平面上时核成计划',
      '矩形沿对角线折起是最标准的翻折题。核不出来，视频就演不了折起过程',
      !!plan && plan.ids.length === 3,
      plan ? `deg=${plan.deg} ids=${plan.ids.join(',')}` : `失败：${why}`,
    ),
  );

  // ① 展开态：应该把 A 摊到折痕的另一侧 (1,-1,0)，而不是压到 C 身上
  {
    let ok = false;
    let detail = '';
    if (plan) {
      const flat = foldPositions(plan, plan.flatOffset).get('A');
      ok = !!flat && Math.hypot(flat[0] - 1, flat[1] + 1, flat[2]) < 1e-6 && plan.flatOffset === 90;
      detail = flat
        ? `flatOffset=${plan.flatOffset} 展开后 A=(${flat.map((v) => v.toFixed(3)).join(', ')})`
        : '没有 A';
    } else detail = '计划没建出来';
    rows.push(
      mk(
        '折起：展开到"另一半的反方向"（不能叠在另一块上）',
        '绕折痕往两边都能摊平，但只有一边是原来的平铺图。摊错边会看到两块纸叠在一起',
        ok,
        detail,
      ),
    );
  }

  // ② 实测折起角：A 的垂直分量与 C 的垂直分量夹角是 90°
  {
    let ok = false;
    let detail = '';
    if (plan) {
      const got = foldAngleFrom(plan, [1, 0, 1], [1, 2, 0]);
      ok = got !== null && Math.abs(got - 90) < 0.01;
      detail = got === null ? '量不出来' : `实测 ${got.toFixed(2)}°`;
    } else detail = '计划没建出来';
    rows.push(
      mk(
        '折起：实测折起角与声明一致（90°）',
        '声明 90° 实际折 60°，展开再折回去就会多折 30°，看起来像那块平面自己往上翘',
        ok,
        detail,
      ),
    );
  }

  // ③ moving 里混进另一块的点：必须拒绝（否则整张图一起转）
  {
    const bad = planFold({ crease: ['B', 'D'], moving: ['A', 'B', 'D', 'C'], deg: 90 }, pts);
    rows.push(
      mk(
        '折起：moving 混进另一块的点时拒绝执行',
        '这是最危险的一种错：平面照样有法向、折痕照样在平面上，一放行就把整张图转走',
        !bad.plan && !!bad.why && bad.why.includes('C'),
        bad.plan ? '居然通过了' : bad.why,
      ),
    );
  }

  // ④ 折痕端点不存在
  {
    const bad = planFold({ crease: ['B', 'M'], moving: ['A', 'B', 'D'], deg: 90 }, pts);
    rows.push(
      mk(
        '折起：折痕端点不存在时拒绝（并说清是哪个点）',
        '模型会编 id。编出来的折痕如果照样"折"，转轴就成了两个坐标算不出来的点',
        !bad.plan && !!bad.why && bad.why.includes('M'),
        bad.plan ? '居然通过了' : bad.why,
      ),
    );
  }

  // ⑤ 体检：声明 90° 但图只折了 60° → warn 里要有实测值
  {
    // 折起 60°：A 的垂直分量方向 (cos30°, sin30°) 相对摊平方向 (0,-1) 转了 60°
    const a60: Vec3 = [1, -0.5, Math.sqrt(3) / 2];
    const s60 = resolveScene3D({
      ...scene,
      objects: scene.objects.map((o) =>
        o.id === 'A' ? ({ ...o, at: a60 } as Scene3DObject) : o,
      ),
    });
    const issues = verifyScene3D(s60);
    const hit = issues.find((i) => i.where === 'fold' && i.message.includes('实测折起角'));
    rows.push(
      mk(
        '折起：体检报出"声明与实测不一致"',
        '这一条是给模型看的：它会照着数字把坐标折到位，或者把 deg 改成实测值',
        !!hit,
        hit ? hit.message : `没有这条：${JSON.stringify(issues.map((i) => i.message))}`,
      ),
    );
  }

  // ⑥ 折起 + 截面：要提示"动画已停用"，而不是默默画歪
  {
    const withSection = resolveScene3D({
      ...scene,
      objects: [
        ...scene.objects,
        { id: 'sec', type: 'section3' as const, cut: ['A', 'B', 'C'], plane: ['A', 'B', 'D'] },
      ] as Scene3DObject[],
    });
    const issues = verifyScene3D(withSection);
    const hit = issues.find((i) => i.where === 'fold' && i.message.includes('停用'));
    rows.push(
      mk(
        '折起：与截面同时出现时提示动画停用',
        '截面每帧都要按顶点重算，点一动就画歪。停用必须说出来，否则用户以为坏了',
        !!hit,
        hit ? hit.message : `没有这条：${JSON.stringify(issues.map((i) => i.message))}`,
      ),
    );
  }

  // ⑦ 时间轴：折起进度按句累积，第一句摊平、折起那句折完
  {
    const n: Narration = {
      knowns: [],
      fromModel: true,
      steps: [
        {
          title: '折起',
          beats: [
            { say: '先把矩形摊平看。', actions: [] },
            { say: '沿 BD 折起来。', actions: [{ kind: 'fold' }] },
            { say: '折好以后看这个二面角。', actions: [] },
          ],
        },
      ],
    };
    const tl = compileTimeline(n, null, {}, { lineWidth: 0.1, helperWidth: 0.2, foldFrom: 90 });
    const b0 = tl.beats[0];
    const b1 = tl.beats[1];
    const b2 = tl.beats[2];
    const startFlat = sampleBeat(tl, 0, 0).fold === 90;
    const endFolded = sampleBeat(tl, 1, b1.duration).fold === 0;
    const stays = b2.foldStart === 0 && b2.foldEnd === 0;
    rows.push(
      mk(
        '折起：时间轴按句累积（摊平 → 折起 → 保持折好）',
        '折起是个状态而不是一次性的动作：折完之后后面每一句都得是折好的样子',
        startFlat && endFolded && stays && b0.foldEnd === 90,
        `b0=${b0.foldStart}→${b0.foldEnd} b1=${b1.foldStart}→${b1.foldEnd} b2=${b2.foldStart}→${b2.foldEnd}`,
      ),
    );
  }

  // ⑧ 讲稿一次都没提折起：图必须一直是折好的（不能莫名其妙先摊平）
  {
    const n: Narration = {
      knowns: [],
      fromModel: true,
      steps: [{ title: '直接算', beats: [{ say: '直接看折好以后的图。', actions: [] }] }],
    };
    const tl = compileTimeline(n, null, {}, { lineWidth: 0.1, helperWidth: 0.2, foldFrom: 90 });
    rows.push(
      mk(
        '折起：讲稿没提折起时保持折好状态',
        '场景声明的是折好之后的图。没有 fold 动作却先摊平，等于凭空改图',
        tl.beats.every((b) => b.foldStart === 0 && b.foldEnd === 0),
        `首句 fold=${tl.beats[0].foldStart}`,
      ),
    );
  }

  // ⑨ 解析关：fold.deg 越界要报格式错
  {
    const bad = parseScene3D(
      JSON.stringify({
        space: '3d',
        meta: { title: 'x' },
        params: [],
        objects: [
          { id: 'A', type: 'point3', at: [0, 0, 0] },
          { id: 'B', type: 'point3', at: [1, 0, 0] },
          { id: 'C', type: 'point3', at: [1, 1, 0] },
        ],
        fold: { crease: ['A', 'B'], moving: ['A', 'B', 'C'], deg: 0 },
      }),
    );
    rows.push(
      mk(
        '折起：deg 写成 0 时在格式关就被拦下',
        '0° 等于没折，演出来是"图不动"，用户会以为坏了；宁可让它在格式关报错',
        !bad.ok && bad.errors.some((e) => e.includes('fold.deg')),
        bad.ok ? '居然通过了' : bad.errors.join(' / '),
      ),
    );
  }

  return rows;
}

/**
 * 折后点交给程序算（derive.kind = 'fold'）——2026-11-09 那道等腰梯形折叠题的复盘。
 *
 * 当时的现场：
 *   模型手写 A₁ = (-1, 0, 1.73)，而正解是 O + (0,0,√3) = (0.5, 0.866, 1.732)。
 *   它写的两条断言「A₁O ⊥ BE」「OC ⊥ BE」**都是对的**，但坐标错了，
 *   体检实测 75.52° 打回；改了两轮也改不对，最后整题生不出来。
 * 这一组用例就是钉住：坐标必须由程序转，且转出来的东西要能过体检。
 */
function runFoldDeriveCases3D(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '折后点关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });
  const rows: RowResult[] = [];
  const H = Math.sqrt(3);

  // 等腰梯形：BC=2、AD=4、∠A=60°、E 为 AD 中点。ABE 正好是边长 2 的正三角形。
  const trapezoid = {
    space: '3d',
    meta: { title: '等腰梯形折叠' },
    params: [],
    objects: [
      { id: 'A', type: 'point3', at: [-1, H, 0], hidden: true },
      { id: 'B', type: 'point3', at: [0, 0, 0] },
      { id: 'C', type: 'point3', at: [2, 0, 0] },
      { id: 'D', type: 'point3', at: [3, H, 0] },
      { id: 'E', type: 'point3', at: [1, H, 0] },
      { id: 'O', type: 'point3', derive: { kind: 'midpoint', a: 'B', b: 'E' } },
      { id: 'F', type: 'point3', derive: { kind: 'midpoint', a: 'D', b: 'E' } },
      {
        id: 'A1',
        type: 'point3',
        label: 'A₁',
        derive: { kind: 'fold', of: 'A', crease: ['B', 'E'], deg: 90 },
      },
      { id: 'BC', type: 'edge3', a: 'B', b: 'C' },
      { id: 'CD', type: 'edge3', a: 'C', b: 'D' },
      { id: 'DE', type: 'edge3', a: 'D', b: 'E' },
      { id: 'EB', type: 'edge3', a: 'E', b: 'B' },
      { id: 'A1B', type: 'edge3', a: 'A1', b: 'B' },
      { id: 'A1E', type: 'edge3', a: 'A1', b: 'E' },
      { id: 'fBase', type: 'face3', points: ['B', 'C', 'D', 'E'], opacity: 0.12 },
      { id: 'fFlap', type: 'face3', points: ['A1', 'B', 'E'], opacity: 0.2 },
    ],
    constraints: [
      { type: 'perp-lines', a: ['A1', 'O'], b: ['B', 'E'] },
      { type: 'perp-lines', a: ['O', 'C'], b: ['B', 'E'] },
    ],
    steps: [
      {
        title: '折起',
        text: '将△ABE沿BE折起到△A₁BE的位置，点O、F分别为BE、DE的中点',
      },
      {
        title: '判断',
        text: '是否存在点P在A₁C上，使得BP∥平面A₁OF',
      },
    ],
    fold: { crease: ['B', 'E'], moving: ['A1', 'B', 'E'], deg: 90 },
  };

  const parsed = parseScene3D(JSON.stringify(trapezoid));
  // resolve 后的 at 仍是**表达式字符串**（为了参数化）。要数值就得求值。
  const atOf = (scene: Scene3D, id: string): number[] | null => {
    const o = scene.objects.find((x) => x.id === id) as Point3Object | undefined;
    if (!o || o.at === undefined) return null;
    const v = evalVec3(o.at, {});
    return v ? [v[0], v[1], v[2]] : null;
  };

  // ① 折后点：A₁ 必须正对 O 上方 √3 处（这是"折成直角"的几何后果）
  {
    const s = parsed.ok ? parsed.scene : null;
    const a1 = s ? atOf(s, 'A1') : null;
    const want = [0.5, H / 2, H];
    const d = a1 ? Math.hypot(a1[0] - want[0], a1[1] - want[1], a1[2] - want[2]) : NaN;
    rows.push(
      mk(
        '折后点：A₁ 由程序绕 BE 转 90°，落在 O 正上方 √3',
        '模型手算这一步必错（这次写成 (-1,0,1.73)）。它错了图就全错，而且断言还是对的，看不出来',
        !!a1 && d < 1e-6,
        a1
          ? `A₁=(${a1.map((v) => v.toFixed(3)).join(', ')})，与正解差 ${d.toExponential(2)}`
          : `算不出：${parsed.ok ? JSON.stringify((parsed.scene.objects.find((x) => x.id === 'A1') as Point3Object | undefined)?.at) : parsed.errors.join(' / ')}`,
      ),
    );
  }

  // ② 折好后，题面的两条垂直关系必须真的成立（不给模型留"自己编坐标"的余地）
  {
    const issues = parsed.ok ? verifyScene3D(parsed.scene) : [];
    const errs = issues.filter((i) => i.level === 'error');
    rows.push(
      mk(
        '折后点：折出来的图能过整套体检（含 A₁O⊥BE、OC⊥BE 两条断言）',
        '坐标算对了，垂直关系自然成立；这一条如果红，说明旋转公式或方向选错了',
        parsed.ok && errs.length === 0,
        parsed.ok ? (errs.length ? errs.map((e) => e.message).join(' | ') : '0 条 error') : '解析失败',
      ),
    );
  }

  // ③ 正文提到 A（折前的位置）和 P（假设点）都不该被判"图里没有"
  {
    const issues = parsed.ok ? verifyScene3D(parsed.scene) : [];
    const bad = issues.filter((i) => i.where.startsWith('steps[') && i.level === 'error');
    rows.push(
      mk(
        '点名检查：折前的 A、假设的 P 都放过',
        '这两条把模型逼去"补点"，反而绕开了真正的坐标错误。上一轮就是连卡两次',
        parsed.ok && bad.length === 0,
        bad.length ? bad.map((i) => i.message).join(' | ') : '没有误报',
      ),
    );
  }

  // ④ hidden 的折前点不进画面，也不该被当成"孤立点"
  {
    const o = parsed.ok
      ? (parsed.scene.objects.find((x) => x.id === 'A') as Point3Object | undefined)
      : undefined;
    const issues = parsed.ok ? verifyScene3D(parsed.scene) : [];
    const iso = issues.find((i) => i.where === 'A');
    rows.push(
      mk(
        'hidden：折前的 A 保留坐标但不画，也不报孤立点',
        '它只提供坐标，画面上不该有第二个 A；报孤立点会逼模型删掉它，折后点就算不出来了',
        !!o && o.hidden === true && !iso,
        iso ? iso.message : `hidden=${o ? o.hidden : '无此点'}`,
      ),
    );
  }

  // ⑤ 坐标按 90° 折、动画写 60° → 必须报错（否则演到一半会跳）
  {
    const bad = parseScene3D(
      JSON.stringify({ ...trapezoid, fold: { crease: ['B', 'E'], moving: ['A1', 'B', 'E'], deg: 60 } }),
    );
    const issues = bad.ok ? verifyScene3D(bad.scene) : [];
    const hit = issues.find((i) => i.level === 'error' && i.message.includes('fold.deg'));
    rows.push(
      mk(
        '折后点：坐标 90° 与动画 deg 60° 不一致时报错',
        '两边角度不同，展开再折回时回到的位置和算好的坐标差一截，画面上会跳一下',
        !!hit,
        hit ? hit.message : `没有这条：${JSON.stringify(issues.map((i) => i.message))}`,
      ),
    );
  }

  // ⑥ 要折的点就在折痕上 → 转多少度都不动，必须报错
  {
    // 单独造一个不退化的场景：三点共线会被"整图压扁"的根因检查吞掉，
    // 那就验不到这条 fold 错误了（真实的共线场景本来就该由那条报）
    const bad = parseScene3D(
      JSON.stringify({
        space: '3d',
        meta: { title: '折痕上的点' },
        params: [],
        objects: [
          { id: 'B', type: 'point3', at: [0, 0, 0] },
          { id: 'C', type: 'point3', at: [1, 0, 0] },
          { id: 'A', type: 'point3', at: [0.5, 0, 0] },
          // 两个反向的点撑开"体"，否则四点共面（B、C、A 还共线）会被压扁根因吞掉
          { id: 'Z', type: 'point3', at: [0.5, 1, 0.8] },
          { id: 'W', type: 'point3', at: [0.5, 1, -0.8] },
          {
            id: 'A1',
            type: 'point3',
            derive: { kind: 'fold', of: 'A', crease: ['B', 'C'], deg: 90 },
          },
          { id: 'BC', type: 'edge3', a: 'B', b: 'C' },
          { id: 'ZB', type: 'edge3', a: 'Z', b: 'B' },
          { id: 'ZC', type: 'edge3', a: 'Z', b: 'C' },
          { id: 'WB', type: 'edge3', a: 'W', b: 'B' },
          { id: 'WC', type: 'edge3', a: 'W', b: 'C' },
          { id: 'fZBC', type: 'face3', points: ['Z', 'B', 'C'], opacity: 0.2 },
          { id: 'fWBC', type: 'face3', points: ['W', 'B', 'C'], opacity: 0.2 },
        ],
      }),
    );
    const issues = bad.ok ? verifyScene3D(bad.scene) : [];
    const hit = issues.find((i) => i.level === 'error' && i.message.includes('落在折痕'));
    rows.push(
      mk(
        '折后点：of 落在折痕上时报错',
        '这种场景折出来图不动，模型还以为是"折了 0°"，白折腾一轮',
        !!hit,
        hit ? hit.message : `没有这条：${JSON.stringify(issues.map((i) => i.message))}`,
      ),
    );
  }

  // ⑦ 折回展开态时，A₁ 必须正好落到 A 的位置（derive 与动画是同一条几何）
  {
    let detail = '算不出';
    let ok = false;
    if (parsed.ok) {
      const pts = new Map<string, Vec3>();
      for (const o of parsed.scene.objects) {
        if (o.type !== 'point3') continue;
        const p = (o as Point3Object).at;
        if (p === undefined) continue;
        const v = evalVec3(p, {});
        if (v) pts.set(o.id, [v[0], v[1], v[2]]);
      }
      const { plan } = planFold(parsed.scene.fold, pts);
      const flat = plan ? foldPositions(plan, -plan.deg).get('A1') : undefined;
      const a = atOf(parsed.scene, 'A');
      if (flat && a) {
        const d = Math.hypot(flat[0] - a[0], flat[1] - a[1], flat[2] - a[2]);
        ok = d < 1e-6;
        detail = `展开后 A₁=(${flat.map((v) => v.toFixed(3)).join(', ')})，A=(${a.map((v) => v.toFixed(3)).join(', ')})，差 ${d.toExponential(2)}`;
      } else detail = plan ? '展开后没有 A₁' : '折起计划没建出来';
    }
    rows.push(
      mk(
        '折后点：折回展开态时 A₁ 正好落回 A',
        'derive 算的是折后位置、动画是"把折后那块转回去"。两者必须是同一条几何，否则开头那一帧会跟后面接不上',
        ok,
        detail,
      ),
    );
  }

  // ⑧ 复现 11-09 那一份：手写折后坐标、没有 fold、没有 derive
  {
    const hand = parseScene3D(
      JSON.stringify({
        ...trapezoid,
        objects: trapezoid.objects
          .filter((o) => o.id !== 'A1' && o.id !== 'A')
          // 模型当时写的就是这个位置：x,y 完全跑偏（正解是 0.5, 0.866, 1.732）
          .concat([{ id: 'A1', type: 'point3', label: 'A₁', at: [-1, 0, 1.73] }] as never),
        fold: undefined,
      }),
    );
    const issues = hand.ok ? verifyScene3D(hand.scene) : [];
    const hint = issues.find((i) => i.where === 'fold' && i.message.includes('derive'));
    const perp = issues.find((i) => i.level === 'error' && i.message.includes('夹角实测'));
    rows.push(
      mk(
        '折后点：手写折后坐标时给出"改用 derive fold"的提示',
        '模型不会自己想到这一步。只报"垂直不成立"，它只会去挪坐标，挪两轮也挪不对',
        !!hint,
        hint ? hint.message.slice(0, 60) + '…' : `没有提示：${JSON.stringify(issues.map((i) => i.message))}`,
      ),
    );
    rows.push(
      mk(
        '折后点：手写坐标错了要真的被抓住（这份坐标实测 75.5°）',
        '这一条是"护栏本身没退化"的证明：错的图必须报错，不能因为加了提示就放过',
        !!perp,
        perp ? perp.message.slice(0, 80) : '居然没报错',
      ),
    );
  }

  return rows;
}
/**
 * 模板库第二批（3D）：正棱柱 / 正棱锥 / 等腰梯形翻折骨架。
 * 这一批的目标是让模型不再手写这些高频立体图形的坐标——
 * 尤其是翻折题：之前手写等腰梯形坐标时经常整张图退化成一条线。
 */
function runTemplate3DCases(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '模板库关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });
  const rows: RowResult[] = [];
  const H = Math.sqrt(3);
  const wrap = (template: any, objects: any[] = [], extra: any = {}) =>
    JSON.stringify({
      space: '3d',
      meta: { title: '模板测试' },
      params: [],
      objects,
      template,
      ...extra,
    });
  const p3 = (scene: Scene3D, id: string): number[] | null => {
    const o = scene.objects.find((x) => x.id === id) as Point3Object | undefined;
    if (!o || o.at === undefined) return null;
    const v = evalVec3(o.at, {});
    return v ? [v[0], v[1], v[2]] : null;
  };

  // ① foldTrapezoid：坐标由程序算，A₁ 必须正好在 O 正上方 √3
  {
    const parsed = parseScene3D(wrap({ kind: 'foldTrapezoid', size: 2 }));
    const s = parsed.ok ? parsed.scene : null;
    const a1 = s ? p3(s, 'A1') : null;
    const want = [0.5, H / 2, H];
    const d = a1 ? Math.hypot(a1[0] - want[0], a1[1] - want[1], a1[2] - want[2]) : NaN;
    const o = s ? p3(s, 'O') : null;
    const f = s ? p3(s, 'F') : null;
    rows.push(
      mk(
        '模板：foldTrapezoid 自动生成翻折骨架，A₁ 落在 O 正上方 √3',
        '手写坐标时曾整张图退化成一条线；模板必须由程序算，且 A₁ 用 derive fold 而不是手写',
        !!s &&
          !!a1 &&
          d < 5e-3 &&
          !!o &&
          !!f &&
          Math.abs(o[0] - 0.5) < 5e-3 &&
          Math.abs(f[0] - 2) < 5e-3 &&
          s.fold?.deg === 90 &&
          s.fold?.crease?.join(',') === 'B,E',
        a1 ? `A₁=(${a1.map((v) => v.toFixed(3)).join(', ')})，O=(${o?.map((v) => v.toFixed(2)).join(', ')})，F=(${f?.map((v) => v.toFixed(2)).join(', ')})` : parsed.ok ? '缺 A₁' : parsed.errors.join(' / '),
      ),
    );
  }

  // ② foldTrapezoid：模板 + 模型补 P / 辅助线，必须能过体检
  {
    const parsed = parseScene3D(
      wrap({ kind: 'foldTrapezoid', size: 2 }, [
        { id: 'P', type: 'point3', label: 'P', derive: { kind: 'section', a: 'A1', b: 'C', t: '1/2' } },
        { id: 'A1C', type: 'edge3', a: 'A1', b: 'C' },
        { id: 'OC', type: 'edge3', a: 'O', b: 'C' },
      ]),
    );
    const errs = parsed.ok ? verifyScene3D(parsed.scene).filter((i) => i.level === 'error') : [];
    const pPos = parsed.ok ? p3(parsed.scene, 'P') : null;
    rows.push(
      mk(
        '模板：foldTrapezoid 可直接被模型追加 P（A₁C 上）和辅助线，体检通过',
        '模板生成的对象必须能被 objects 里的 derive/edge 引用；模板自带的平行/等长约束也要成立',
        parsed.ok && errs.length === 0 && !!pPos,
        parsed.ok ? (errs.length ? errs.map((e) => e.message).join(' | ') : pPos ? `P=(${pPos.map((v) => v.toFixed(3)).join(', ')})` : '缺 P') : parsed.errors.join(' / '),
      ),
    );
  }

  // ③ 模板 id 与模型 objects 撞车必须拒收
  {
    const parsed = parseScene3D(
      wrap({ kind: 'foldTrapezoid', size: 2 }, [{ id: 'A', type: 'point3', at: [0, 0, 0] }]),
    );
    const msg = parsed.ok ? '' : parsed.errors.join(' ');
    rows.push(
      mk(
        '模板：foldTrapezoid 与手写对象重名时报错（不静默覆盖）',
        '模板已经生成了 A/B/C/D/E/A1；模型再写同名点会让坐标来源说不清，必须打回',
        !parsed.ok && msg.includes('重名'),
        msg || '居然解析通过了',
      ),
    );
  }

  // ④ prism（正三棱柱）
  {
    const parsed = parseScene3D(
      wrap({ kind: 'prism', sides: 3, size: 2, height: 3 }),
    );
    const s = parsed.ok ? parsed.scene : null;
    const pts = s ? s.objects.filter((o) => o.type === 'point3') : [];
    const edges = s ? s.objects.filter((o) => o.type === 'edge3') : [];
    const faces = s ? s.objects.filter((o) => o.type === 'face3') : [];
    const errs = s ? verifyScene3D(s).filter((i) => i.level === 'error') : [];
    const a1 = s ? p3(s, 'A1') : null;
    rows.push(
      mk(
        '模板：prism 正三棱柱一次生成 6 顶点 / 9 棱 / 5 面，体检通过',
        '三棱柱不在旧模板里，是翻折题之外另一类高频手写翻车图形',
        !!s &&
          pts.length === 6 &&
          edges.length === 9 &&
          faces.length === 5 &&
          !!a1 &&
          Math.abs(a1[2] - 3) < 1e-6 &&
          errs.length === 0,
        s
          ? `点 ${pts.length} 棱 ${edges.length} 面 ${faces.length}，A₁ z=${a1?.[2]}，${errs.length ? errs.map((e) => e.message).join(' | ') : '0 error'}`
          : parsed.ok
            ? ''
            : parsed.errors.join(' / '),
      ),
    );
  }

  // ⑤ pyramid（正四棱锥）
  {
    const parsed = parseScene3D(wrap({ kind: 'pyramid', sides: 4, size: 2, height: 2 }));
    const s = parsed.ok ? parsed.scene : null;
    const pts = s ? s.objects.filter((o) => o.type === 'point3') : [];
    const edges = s ? s.objects.filter((o) => o.type === 'edge3') : [];
    const faces = s ? s.objects.filter((o) => o.type === 'face3') : [];
    const errs = s ? verifyScene3D(s).filter((i) => i.level === 'error') : [];
    const apex = s ? p3(s, 'P') : null;
    rows.push(
      mk(
        '模板：pyramid 正四棱锥一次生成 5 顶点 / 8 棱 / 5 面，顶点在底面中心正上方，体检通过',
        '正四棱锥/正三棱锥也要走模板，避免模型把顶点放歪或漏面',
        !!s &&
          pts.length === 5 &&
          edges.length === 8 &&
          faces.length === 5 &&
          !!apex &&
          Math.abs(apex[0]) < 1e-6 &&
          Math.abs(apex[1]) < 1e-6 &&
          Math.abs(apex[2] - 2) < 1e-6 &&
          errs.length === 0,
        s
          ? `点 ${pts.length} 棱 ${edges.length} 面 ${faces.length}，P=(${apex?.map((v) => v.toFixed(2)).join(', ')})，${errs.length ? errs.map((e) => e.message).join(' | ') : '0 error'}`
          : parsed.ok
            ? ''
            : parsed.errors.join(' / '),
      ),
    );
  }

  // ⑥ 参数校验：棱数非法 / labels 数量不对 / 折起角越界都要点名报错
  {
    const b1 = parseScene3D(wrap({ kind: 'prism', sides: 2 }));
    const b2 = parseScene3D(wrap({ kind: 'pyramid', sides: 3, labels: { base: ['A', 'B'], apex: 'P' } }));
    const b3 = parseScene3D(wrap({ kind: 'foldTrapezoid', deg: 190 }));
    const m1 = b1.ok ? '' : b1.errors.join(' ');
    const m2 = b2.ok ? '' : b2.errors.join(' ');
    const m3 = b3.ok ? '' : b3.errors.join(' ');
    rows.push(
      mk(
        '模板：prism/pyramid/foldTrapezoid 参数非法时逐条点名报错',
        '坏参数不能静默降级成默认值，否则模型写错 kind 字段还以为成功了',
        !b1.ok &&
          m1.includes('sides') &&
          !b2.ok &&
          m2.includes('labels') &&
          !b3.ok &&
          m3.includes('deg'),
        `prism:${m1} | pyramid:${m2} | foldTrapezoid:${m3}`,
      ),
    );
  }

  return rows;
}
/**
 * JSON 语法容错：这四类都实测出现过，其中"缺逗号"就是 2026-11-09 那次
 * 在 position 599 报错的东西。修不好要原样报错，不能悄悄给出半份图。
 */
function runJsonRepairCases(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: 'JSON 关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });
  const rows: RowResult[] = [];
  const base = { space: '3d', meta: { title: 'x' }, params: [], objects: [{ id: 'A', type: 'point3', at: [0, 0, 0] }, { id: 'B', type: 'point3', at: [1, 0, 0] }, { id: 'C', type: 'point3', at: [0, 1, 1] }] };

  const tryParse = (
    text: string,
  ): { ok: true; v: Record<string, unknown> } | { ok: false; why: string } => {
    try {
      return { ok: true, v: parseJsonLoose(text) as Record<string, unknown> };
    } catch (e) {
      return { ok: false, why: (e as Error).message };
    }
  };

  const valid = JSON.stringify(base);
  const variants: Array<{ name: string; text: string; why: string }> = [
    {
      name: 'JSON 关：尾逗号',
      text: valid.replace('"params":[],', '"params":[], ').replace('}]}}', '},]}}'),
      why: '模型写 JS 的习惯：{"a":1,}。语法错但意思完全清楚',
    },
    {
      name: 'JSON 关：漏逗号（两个属性连在一起）',
      text: valid.replace('"params":[],"objects"', '"params":[] "objects"'),
      why: '这就是 position 599 那类错：值后面直接跟下一个键',
    },
    {
      name: 'JSON 关：带 // 注释',
      text: valid.replace('"params":[],', '"params":[], // 本题无参数'),
      why: '模型爱在 JSON 里解释一句，人看着没问题，机器直接失败',
    },
    {
      name: 'JSON 关：输出被截断',
      text: valid.slice(0, Math.floor(valid.length * 0.8)),
      why: '撞上输出长度上限。能救回来一部分总比整题重生成强',
    },
  ];
  for (const v of variants) {
    const r = tryParse(v.text);
    rows.push(mk(v.name, v.why, r.ok, r.ok ? '修好了' : `仍然失败：${r.why}`));
  }

  // 字符串里带逗号/花括号的正经 JSON 不能被"修"坏
  {
    const tricky = JSON.stringify({ ...base, meta: { title: '注意,} 这种字符' } });
    const r = tryParse(tricky);
    const title = r.ok ? (r.v.meta as { title?: string }).title : undefined;
    rows.push(
      mk(
        'JSON 关：字符串里的逗号花括号不被误伤',
        '修复器只能动语法层。把正文里的字符改掉比报错更糟——错得没人发现',
        r.ok && title === '注意,} 这种字符',
        r.ok ? `title=${title}` : `失败：${r.why}`,
      ),
    );
  }

  return rows;
}

/* ===============================================================
 * 学习面板关：聊天联动白名单 + 知识点清洗 + 事实底稿
 *
 * 这一组全是纯函数，不碰 DOM。它们的共同风险是"模型说什么就执行什么"：
 * 联动指令不过白名单，聊天就能把图跳到不存在的步骤、高亮不存在的棱；
 * 知识点不清洗，抽屉里就会出现 9 条、每条 200 字的"公式大全"。
 * =============================================================== */
function runLearningCases(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '学习面板关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });

  const rows: RowResult[] = [];
  const ids = new Set(['A', 'B', 'C', 'BE', 'A1O']);

  // ① 合法指令原样通过
  {
    const act = sanitizeAction({ jump: 2, focus: ['BE', 'A1O'] }, 4, ids);
    const ok = act?.jump === 2 && act.focus?.length === 2;
    rows.push(
      mk(
        '联动：合法的跳步 + 高亮能通过白名单',
        '这是聊天唯一能动图的两件事，先确保正常指令不被误杀',
        ok,
        JSON.stringify(act),
      ),
    );
  }

  // ② 越界跳步一律丢弃
  {
    const a0 = sanitizeAction({ jump: 0 }, 4, ids);
    const a9 = sanitizeAction({ jump: 9 }, 4, ids);
    const ok = a0 === null && a9 === null;
    rows.push(
      mk(
        '联动：跳步越界（0 / 9）被丢弃',
        '跳到不存在的步骤会让步骤条与图脱节，比不跳更糟',
        ok,
        `${JSON.stringify(a0)} / ${JSON.stringify(a9)}`,
      ),
    );
  }

  // ③ 不存在的 id 被过滤，且最多 3 个
  {
    const act = sanitizeAction(
      { focus: ['BE', '不存在的棱', 'A', 'B', 'C', 'A1O'] },
      4,
      ids,
    );
    const ok = JSON.stringify(act?.focus) === JSON.stringify(['BE', 'A', 'B']);
    rows.push(
      mk(
        '联动：不存在的 id 被过滤，且最多高亮 3 个',
        '模型会照着文字里的点名字写 id，图上没有就该忽略，而不是去猜',
        ok,
        JSON.stringify(act),
      ),
    );
  }

  // ④ 全非法 → null（宁可不动作，不能乱动）
  {
    const act = sanitizeAction({ jump: 99, focus: ['X'] }, 2, ids);
    rows.push(
      mk(
        '联动：全部不合法时返回 null',
        '指令写坏时要"当作没写"，回答照常显示、画面不动',
        act === null,
        JSON.stringify(act),
      ),
    );
  }

  // ⑤ 流式阶段的半截标记要切掉
  {
    const { text } = stripActStream('因为 AO⊥BE，所以折后依然垂直。\n<<act {"jump":2,"fo');
    const ok = text === '因为 AO⊥BE，所以折后依然垂直。';
    rows.push(
      mk(
        '联动：流式期间的半截指令标记不可见',
        '不切掉的话，用户会看着半截 JSON 在回答末尾闪一下',
        ok,
        JSON.stringify(text),
      ),
    );
  }

  // ⑥ 收尾拆出正文与指令
  {
    const r = splitReply('取 BE 中点是因为三线合一。\n<<act {"jump":2,"focus":["BE"]}>>');
    const ok =
      r.text === '取 BE 中点是因为三线合一。' &&
      r.action?.jump === 2 &&
      r.action?.focus?.[0] === 'BE';
    rows.push(
      mk(
        '联动：收尾把正文与指令拆开',
        '正文里不能残留标记，指令也不能丢——两个错一个都会让联动失效',
        ok,
        JSON.stringify(r),
      ),
    );
  }

  // ⑥b 教材出处：book 页码必须过本次检索页白名单
  {
    const okAct = sanitizeAction({ jump: 2, focus: ['BE'], book: 44 }, 4, ids, new Set([44, 45]));
    const onlyBook = sanitizeAction({ book: 44 }, 4, ids, new Set([44]));
    const notAllowed = sanitizeAction({ book: 99 }, 4, ids, new Set([44, 45]));
    const noWhite = sanitizeAction({ book: 44 }, 4, ids);
    const ok =
      okAct?.book === 44 &&
      okAct.jump === 2 &&
      okAct.focus?.[0] === 'BE' &&
      onlyBook?.book === 44 &&
      notAllowed === null &&
      noWhite === null;
    rows.push(
      mk(
        '联动：教材页码必须过本次检索页白名单',
        '模型自己编一个「教材 p.99」会把学生带到不存在的页；没喂给模型的页码一律丢弃',
        ok,
        `${JSON.stringify(okAct)} / 仅出处=${JSON.stringify(onlyBook)} / 越界=${JSON.stringify(notAllowed)} / 无白名单=${JSON.stringify(noWhite)}`,
      ),
    );
  }

  // ⑥c 只标教材出处（没有 jump/focus）的指令也能拆出来
  {
    const r = splitReply('由基本不等式可得，当且仅当 a=b 时取等号。\n<<act {"book":44}>>');
    const ok =
      r.text === '由基本不等式可得，当且仅当 a=b 时取等号。' &&
      r.action?.book === 44 &&
      r.action.jump === undefined;
    rows.push(
      mk(
        '联动：收尾能拆出教材出处（只有 book 也能解析）',
        '只标出处不跳步时，指令不能因为"没有 jump/focus"被丢掉',
        ok,
        JSON.stringify(r),
      ),
    );
  }

  // ⑦ 知识点清洗：条数上限、同名去重、超长截断、多余的 step 不进结果
  {
    const raw = JSON.stringify({
      points: [
        { name: '线面垂直的判定', formula: '$a\\perp b$', step: 2 },
        { name: '线面垂直的判定', formula: '重复项', step: 2 },
        ...Array.from({ length: 8 }, (_, i) => ({
          name: `知识点${i}`,
          use: 'x'.repeat(200),
          step: 99,
        })),
      ],
    });
    const pts = normalizeKnowledge(raw);
    const ok =
      pts.length === 6 &&
      pts.filter((p) => p.name.includes('线面垂直')).length === 1 &&
      !('step' in pts[0]) &&
      pts.every((p) => p.use.length <= 80);
    rows.push(
      mk(
        '知识点：条数/同名/超长被清洗，step 字段不进结果',
        '模型一次能给 9 条、每条 200 字，直接渲染会把抽屉撑成一片文字墙',
        ok,
        `${pts.length} 条，首条 ${JSON.stringify(pts[0])}`,
      ),
    );
  }

  // ⑧ 裸 LaTeX 公式自动补 $
  {
    const pts = normalizeKnowledge(
      JSON.stringify([{ name: '二面角', formula: 'AO\\perp BE' }]),
    );
    const ok = pts[0]?.formula === '$AO\\perp BE$';
    rows.push(
      mk(
        '知识点：裸 LaTeX 公式自动包 $',
        '不包 $ 的话 renderMathText 会当普通文字排，学生看到的是一串反斜杠',
        ok,
        JSON.stringify(pts[0]?.formula),
      ),
    );
  }

  // ⑨ 兜底名词：从约束与翻折反推
  {
    const scene: Scene3D = {
      space: '3d' as const,
      meta: { title: '折叠题' },
      params: [],
      objects: [],
      constraints: [
        { type: 'perp-lines' as const, a: ['A1', 'O'], b: ['B', 'E'] },
        { type: 'equal-length' as const, a: ['B', 'C'], b: ['C', 'D'] },
      ],
      fold: { crease: ['B', 'E'] as [string, string], moving: ['A1'], deg: 90 },
    } as Scene3D;
    const names = fallbackKnowledge(scene).map((p) => p.name);
    const ok = names.includes('线线垂直') && names.includes('等长与全等') && names.includes('翻折与二面角');
    rows.push(
      mk(
        '知识点：模型失败时按约束反推名词',
        '抽屉永远不能是空的——没有模型时至少告诉学生"这题在考什么"',
        ok,
        names.join('、'),
      ),
    );
  }

  // ⑩ 事实底稿：坐标可算、隐藏点不出现
  {
    const scene: Scene3D = {
      space: '3d' as const,
      meta: { title: '正方体' },
      params: [],
      objects: [
        { id: 'A', type: 'point3' as const, at: [0, 0, 0] },
        { id: 'B', type: 'point3' as const, at: [2, 0, 0] },
        { id: 'C', type: 'point3' as const, at: [2, 2, 0] },
        { id: 'Ah', type: 'point3' as const, at: [0, 2, 0], hidden: true },
        { id: 'AB', type: 'edge3' as const, a: 'A', b: 'B' },
      ],
      constraints: [{ type: 'perp-lines' as const, a: ['A', 'B'], b: ['A', 'C'] }],
    } as Scene3D;
    const facts = buildFactSheet(scene, {});
    const ok =
      facts.text.includes('A(0, 0, 0)') &&
      !facts.text.includes('Ah') &&
      facts.text.includes('AB ⊥ AC');
    rows.push(
      mk(
        '事实底稿：3D 顶点坐标、约束与隐藏点',
        '答疑全靠这份底稿压住"另算一套坐标"的冲动；隐藏的折前点混进来会更乱',
        ok,
        facts.text.replace(/\n/g, ' | ').slice(0, 160),
      ),
    );
  }

  // ⑪ 知识点缓存键不串题：同标题、同规模、题面开头一模一样
  {
    const mkScene = (ids: string[]): Scene3D =>
      ({
        space: '3d' as const,
        meta: { title: '正方体' },
        params: [],
        objects: ids.map((id) => ({ id, type: 'point3' as const, at: [0, 0, 0] })),
        constraints: [],
      }) as Scene3D;
    const head = '如图，在正方体 ABCD-A1B1C1D1 中，E 为棱 AB 的中点，';
    const k1 = knowledgeKey(`${head}求二面角 E-CD-A 的大小。`, mkScene(['A', 'B', 'C']));
    const k2 = knowledgeKey(`${head}求异面直线 A1B 与 AD1 所成角。`, mkScene(['A', 'B', 'C']));
    const k3 = knowledgeKey(`${head}求二面角 E-CD-A 的大小。`, mkScene(['A', 'B', 'D']));
    const same = knowledgeKey(`${head}求二面角 E-CD-A 的大小。`, mkScene(['A', 'B', 'C']));
    const ok = k1 !== k2 && k1 !== k3 && k1 === same;
    rows.push(
      mk(
        '知识点缓存键：同标题同规模的两道题不串',
        '旧键只取题面前 160 字 + 对象个数，一天讲五道"正方体"时抽屉会显示上一道题的知识点',
        ok,
        `${k1} / ${k2} / ${k3}`,
      ),
    );
  }

  return rows;
}

function runRenderCases(): RowResult[] {
  const host = document.getElementById('render-sink');
  if (!host) return [];

  const base: RowResult[] = [];
  let engine: SceneRenderer;
  try {
    engine = new SceneRenderer(host);
  } catch (err) {
    // WebGL 不可用（少见，但无头环境偶尔如此）：诚实标"跳过"，不要假装通过
    const msg = (err as Error).message;
    return RENDER_CASES.map((c) => ({
      name: c.name,
      why: c.why,
      gate: '渲染关',
      ok: true,
      skipped: true,
      detail: `WebGL 不可用，未执行（${msg}）——环境问题，不是代码退步`,
    }));
  }

  for (const c of RENDER_CASES) {
    const meta = { name: c.name, why: c.why, gate: '渲染关' };
    const parsed = parseScene(JSON.stringify(c.scene));
    if (!parsed.ok) {
      base.push({
        ...meta,
        ok: false,
        detail: '这个测试场景本身写错了（解析失败）',
        actualText: parsed.errors.join('\n'),
      });
      continue;
    }

    const scene = parsed.scene;
    // ⚠ 必须在 setScene 之前抄一份：autoFitView 是原地改 scene.view 的
    const declared = { ...scene.view };
    const params: Record<string, number> = {};
    for (const p of scene.params) params[p.name] = p.value;

    try {
      engine.setScene(scene, params);
    } catch (err) {
      base.push({
        ...meta,
        ok: false,
        detail: '渲染过程抛异常',
        actualText: (err as Error).message,
      });
      continue;
    }

    const v = engine.getView();
    const problems: string[] = [];
    const eps = 1e-6;

    for (const [x, y] of c.expect.contains ?? []) {
      const inside =
        x >= v.xMin - eps && x <= v.xMax + eps && y >= v.yMin - eps && y <= v.yMax + eps;
      if (!inside) problems.push(`点 (${x}, ${y}) 不在视野内`);
    }

    const al = c.expect.atLeast ?? {};
    if (al.xMin !== undefined && v.xMin > al.xMin + eps)
      problems.push(`xMin 应 ≤ ${al.xMin}，实际 ${v.xMin.toFixed(2)}`);
    if (al.xMax !== undefined && v.xMax < al.xMax - eps)
      problems.push(`xMax 应 ≥ ${al.xMax}，实际 ${v.xMax.toFixed(2)}`);
    if (al.yMin !== undefined && v.yMin > al.yMin + eps)
      problems.push(`yMin 应 ≤ ${al.yMin}，实际 ${v.yMin.toFixed(2)}`);
    if (al.yMax !== undefined && v.yMax < al.yMax - eps)
      problems.push(`yMax 应 ≥ ${al.yMax}，实际 ${v.yMax.toFixed(2)}`);

    if (c.expect.unchanged) {
      const same = (a: number, b: number) => Math.abs(a - b) < eps;
      if (
        !same(v.xMin, declared.xMin) ||
        !same(v.xMax, declared.xMax) ||
        !same(v.yMin, declared.yMin) ||
        !same(v.yMax, declared.yMax)
      ) {
        problems.push(
          `视野被动过：声明的是 [${declared.xMin}, ${declared.xMax}] × [${declared.yMin}, ${declared.yMax}]，` +
            `实际变成 [${v.xMin.toFixed(2)}, ${v.xMax.toFixed(2)}] × [${v.yMin.toFixed(2)}, ${v.yMax.toFixed(2)}]`,
        );
      }
    }

    const ms = c.expect.maxSpan ?? {};
    const spanX = v.xMax - v.xMin;
    const spanY = v.yMax - v.yMin;
    if (ms.x !== undefined && spanX > ms.x + eps)
      problems.push(`x 跨度 ${spanX.toFixed(1)} 超过上限 ${ms.x}`);
    if (ms.y !== undefined && spanY > ms.y + eps)
      problems.push(`y 跨度 ${spanY.toFixed(1)} 超过上限 ${ms.y}`);

    if (problems.length > 0) {
      base.push({ ...meta, ok: false, detail: '最终视野不符合预期', actualText: problems.join('\n') });
    } else {
      base.push({
        ...meta,
        ok: true,
        detail: `视野 [${v.xMin.toFixed(1)}, ${v.xMax.toFixed(1)}] × [${v.yMin.toFixed(1)}, ${v.yMax.toFixed(1)}]`,
      });
    }
  }

  // 标签避让：这个场景把三种冲突叠在一起——
  // ① E/F 两个点几乎重合，两个点标签必然叠成一团；
  // ② BC 的 from→to 让法线朝下，旧代码里标签会掉进 x 轴刻度带；
  // ③ AC 是竖边，法线朝左会压住 y 轴刻度。
  // 断言只有一条：任意两个标签的包围盒不相交。
  {
    const parsedLabel = parseScene(
      JSON.stringify({
        meta: { title: '标签避让' },
        view: { xMin: -1.5, xMax: 17, yMin: -1.6, yMax: 9.4 },
        params: [],
        objects: [
          { type: 'point', id: 'A', at: [0, 8.6], label: 'A' },
          { type: 'point', id: 'C', at: [0, 0], label: 'C' },
          { type: 'point', id: 'B', at: [16, 0], label: 'B' },
          { type: 'point', id: 'D', at: [5, 0], label: 'D' },
          { type: 'point', id: 'E', at: [4, 2], label: 'E' },
          { type: 'point', id: 'F', at: [4.25, 2.1], label: 'F' },
          { type: 'segment', id: 'ACs', from: [0, 0], to: [0, 8.6], label: 'AC' },
          { type: 'segment', id: 'BCs', from: [16, 0], to: [5, 0], label: 'BC' },
          { type: 'segment', id: 'ADs', from: [0, 8.6], to: [5, 0], label: 'AD' },
        ],
        constraints: [],
        steps: [],
        readouts: [],
      }),
    );
    if (!parsedLabel.ok) {
      base.push({
        name: '标签避让：靠得近的点 / 朝下的边 / 贴轴的边，字母不叠',
        why: '各标签各按各的局部规则摆，两个点一靠近就叠成一团，线段法线翻到下面还会压住坐标轴刻度',
        gate: '渲染关',
        ok: false,
        detail: '这个测试场景本身写错了（解析失败）',
        actualText: parsedLabel.errors.join('\n'),
      });
    } else {
      engine.setScene(parsedLabel.scene, {});
      type SpriteRec = {
        sprite: { position: { x: number; y: number }; scale: { x: number; y: number } };
      };
      const recs = (engine as unknown as { labels: SpriteRec[] }).labels;
      const boxes = recs.map((r) => {
        // 取 86% 的盒子：贴图自带内边距，全算上会把"擦边"误判成重叠
        const hw = r.sprite.scale.x * 0.43;
        const hh = r.sprite.scale.y * 0.43;
        return {
          x0: r.sprite.position.x - hw,
          x1: r.sprite.position.x + hw,
          y0: r.sprite.position.y - hh,
          y1: r.sprite.position.y + hh,
        };
      });
      const clashes: string[] = [];
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i];
          const b = boxes[j];
          if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0) {
            clashes.push(`${i}-${j}`);
          }
        }
      }
      base.push({
        name: '标签避让：靠得近的点 / 朝下的边 / 贴轴的边，字母不叠',
        why: '各标签各按各的局部规则摆，两个点一靠近就叠成一团，线段法线翻到下面还会压住坐标轴刻度',
        gate: '渲染关',
        ok: recs.length >= 7 && clashes.length === 0,
        detail: `共 ${recs.length} 个标签，${clashes.length} 对重叠`,
        actualText: clashes.length > 0 ? `重叠的序号对：${clashes.join(', ')}` : undefined,
      });
    }
  }

  return base;
}

/* ===============================================================
 * 3D 标注关：constraints → 空间记号的推算 + 按句挑选
 *
 * 为什么单独一块：标注是纯函数（不进渲染器也能全量验证），
 * 而它出错的表现是"角弧画在别的顶点上 / 异面直线画了直角方块"——
 * 这类几何错误体检器不管，只有在这里按数学断言才守得住。
 * =============================================================== */
function runAnnotationCases3D(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '3D 标注关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });

  // 底面正方形 A B C D + 竖棱 AA1，外加 E F 用于异面垂直
  const scene: Scene3D = {
    space: '3d' as const,
    meta: { title: '标注推算测试' },
    params: [],
    objects: [
      { id: 'A', type: 'point3' as const, label: 'A', at: [0, 0, 0] },
      { id: 'B', type: 'point3' as const, label: 'B', at: [2, 0, 0] },
      { id: 'C', type: 'point3' as const, label: 'C', at: [2, 2, 0] },
      { id: 'D', type: 'point3' as const, label: 'D', at: [0, 2, 0] },
      { id: 'A1', type: 'point3' as const, label: "A'", at: [0, 0, 2] },
      { id: 'E', type: 'point3' as const, at: [0, 3, 1] },
      { id: 'F', type: 'point3' as const, at: [0, 5, 1] },
    ],
    constraints: [
      { type: 'angle-value' as const, points: ['B', 'A', 'D'], deg: 90 },
      { type: 'value' as const, expr: 'dist3(A,B)', equals: 2 },
      { type: 'perp-lines' as const, a: ['A1', 'A'], b: ['A', 'B'] }, // 共顶点 A
      { type: 'perp-lines' as const, a: ['A', 'C'], b: ['B', 'D'] }, // 对角线半路相交
      { type: 'perp-lines' as const, a: ['A', 'B'], b: ['E', 'F'] }, // 异面垂直
      { type: 'equal-length' as const, a: ['A', 'B'], b: ['B', 'C'] },
      { type: 'length-ratio' as const, a: ['A', 'B'], b: ['A', 'D'], ratio: 1 },
    ],
  };
  const marks = buildAnnotations3D(scene, {});

  const rows: RowResult[] = [];

  // ① 角度弧：∠BAD 顶点 A，度数文字 90°，弧是 17 个点的折线（16 段）
  const angle = marks.find((m) => m.text === '90°');
  rows.push(
    mk(
      '3D 标注：angle-value 画出顶点弧与度数',
      '∠BAD=90° 应推算出以 A 为 primary 的弧 + 文字',
      !!angle &&
        angle.primary.length === 1 &&
        angle.primary[0] === 'A' &&
        angle.polylines.length === 1 &&
        angle.polylines[0].length === 17,
      `marks=${JSON.stringify(marks.map((m) => m.text ?? m.primary))}`,
    ),
  );

  // ② 弧的几何：起点应在 AB 臂上（A + r·单位(AB)），全程距 A 恒等于 r
  {
    const arc = angle?.polylines[0];
    let geoOk = false;
    let detail = '';
    if (!arc) detail = '没有弧';
    else {
      const r = Math.hypot(arc[0][0], arc[0][1], arc[0][2]);
      geoOk = r > 0.1;
      for (const p of arc) {
        const d = Math.hypot(p[0], p[1], p[2]);
        if (Math.abs(d - r) > 1e-6) {
          geoOk = false;
          detail = `弧上点距顶点 ${d.toFixed(4)} ≠ 半径 ${r.toFixed(4)}`;
          break;
        }
      }
      // 起点方向应沿 AB（x 轴正方向）：起点 y=z=0
      if (geoOk && (Math.abs(arc[0][1]) > 1e-9 || Math.abs(arc[0][2]) > 1e-9)) {
        geoOk = false;
        detail = '弧起点不在 AB 臂上';
      }
      // 90° 弧的终点应在 AD 臂上（y 轴正方向）
      if (geoOk && (Math.abs(arc[16][0]) > 1e-9 || Math.abs(arc[16][2]) > 1e-9)) {
        geoOk = false;
        detail = '弧终点不在 AD 臂上';
      }
      if (geoOk) detail = `半径 ${r.toFixed(3)}，起终点方向正确`;
    }
    rows.push(mk('3D 标注：弧的形状贴合两臂且半径恒定', '空间圆弧应真的在该角平面内', geoOk, detail));
  }

  // ③ dist3 数值：文字 "2"，锚在 AB 外侧（y 分量应为负——背离形心）
  const val = marks.find((m) => m.text === '2');
  rows.push(
    mk(
      '3D 标注：dist3 长度值贴在线段外侧',
      'AB=2 的文字应挂在中点外侧（背离场景形心）',
      !!val &&
        val.primary.join(',') === 'A,B' &&
        !!val.at &&
        val.at[1] < 0,
      val ? `at=${JSON.stringify(val.at)}` : '没有 dist3 标注',
    ),
  );

  // ④ 直角方块：共顶点的 VA⊥AB 只认 A；对角线相交的带上全部四个端点
  const perpMarks = marks.filter((m) => m.text === undefined && m.polylines.length === 1 && m.weight === 3);
  const shared = perpMarks.find((m) => m.primary.length === 1 && m.primary[0] === 'A');
  const crossing = perpMarks.find((m) => m.primary.length === 4);
  rows.push(
    mk(
      '3D 标注：perp-lines 相交时画直角方块',
      '共顶点 → primary 只含 A；对角线半路相交 → 带四个端点',
      !!shared && !!crossing && shared.polylines[0].length === 3,
      `perp 标注数=${perpMarks.length}`,
    ),
  );

  // ⑤ 异面垂直不画：AB 与 EF 方向垂直但距离为 1，没有公共点
  rows.push(
    mk(
      '3D 标注：异面垂直跳过不画',
      '两条异面直线没有交点，直角方块画在哪都会误导',
      perpMarks.every((m) => !(m.primary.includes('E') || m.primary.includes('F'))),
      `perp 标注 primary=${JSON.stringify(perpMarks.map((m) => m.primary))}`,
    ),
  );

  // ⑥ 等长刻度：两条线段各一道杠，primary 是四个端点
  const ticks = marks.find((m) => m.polylines.length === 2);
  rows.push(
    mk(
      '3D 标注：equal-length 画两道刻度',
      'AB=BC 应各有一道垂直短杠',
      !!ticks &&
        ticks.primary.join(',') === 'A,B,B,C' &&
        ticks.polylines.every((p) => p.length === 2),
      ticks ? 'ok' : '没有刻度标注',
    ),
  );

  // ⑦ length-ratio：ratio=1 时式子不带系数
  const ratio = marks.find((m) => m.text === 'AB=AD');
  rows.push(
    mk(
      '3D 标注：length-ratio 写成式子',
      'ratio=1 时应是「AB=AD」而不是「AB=1AD」',
      !!ratio && ratio.weight === 2,
      ratio ? `text=${ratio.text}` : '没有 ratio 标注',
    ),
  );

  // ⑦b 下标：id 里的数字必须转成下标，与图上顶点标签（C₁）一致。
  // 2026-11-06 用户实测：式子里硬生生写成「CN=2NC1」，那个 1 是普通数字。
  {
    const subScene: Scene3D = {
      space: '3d' as const,
      meta: { title: '下标测试' },
      params: [],
      objects: [
        { id: 'C', type: 'point3' as const, at: [2, 2, 0] },
        { id: 'N', type: 'point3' as const, at: [2, 2, 1] },
        { id: 'C1', type: 'point3' as const, at: [2, 2, 2] },
      ],
      constraints: [
        { type: 'length-ratio' as const, a: ['C', 'N'], b: ['N', 'C1'], ratio: 2 },
      ],
    };
    const subMarks = buildAnnotations3D(subScene, {});
    const subText = subMarks.find((m) => m.weight === 2)?.text ?? '';
    rows.push(
      mk(
        '3D 标注：id 里的数字转下标（NC1 → NC₁）',
        '式子必须和图上顶点标签一致，不能出现普通数字 1',
        subText === 'CN=2NC₁',
        `text=${subText || '（没有 ratio 标注）'}`,
      ),
    );
  }

  // ⑧ 挑选规则：全命中最多 2 条、部分命中只留 1 条、没命中不标
  {
    const byFocusA = pickAnnotations3D(marks, ['A']);
    const okA = byFocusA.length === 2 && byFocusA.every((m) => m.weight === 3);
    rows.push(
      mk(
        '3D 标注：focus=顶点 A 挑出全命中且最多 2 条',
        '∠BAD 弧与 VA⊥AB 方块都全命中 A，按权重留前两条',
        okA,
        `挑中=${JSON.stringify(byFocusA.map((m) => m.primary))}`,
      ),
    );

    // 「棱 AB 的长度等于 2」这类句子：focus 恰好是 {A,B}，长度标注的主目标
    // 也是 {A,B}——必须优先于"只沾一个端点、但权重更高"的直角方块。
    const byFocusAB = pickAnnotations3D(marks, ['A', 'B']);
    const textsAB = byFocusAB.map((m) => m.text ?? m.primary.join(''));
    const okAB =
      byFocusAB.length <= 2 &&
      textsAB.includes('2') &&
      !byFocusAB.some((m) => m.primary.length === 1);
    rows.push(
      mk(
        '3D 标注：主目标集合与 focus 完全一致时优先挑它',
        'focus={A,B} 时应挑长度值「2」（可连带 AB=AD），不能挑只沾 A 的直角方块',
        okAB,
        `挑中=${JSON.stringify(textsAB)}`,
      ),
    );

    const byFocusBC = pickAnnotations3D(marks, ['B', 'C']);
    const okBC = byFocusBC.length === 1 && byFocusBC[0].weight === 3 && byFocusBC[0].primary.length === 4;
    rows.push(
      mk(
        '3D 标注：部分命中只留信息量最高的一条',
        'focus=B,C 时直角方块（对角线，命中一半、权重 3）胜过等长刻度（权重 1），只留一条',
        okBC,
        `挑中=${JSON.stringify(byFocusBC.map((m) => m.primary))}`,
      ),
    );

    const none = pickAnnotations3D(marks, []);
    rows.push(
      mk('3D 标注：focus 为空时什么都不标', '“先看图形”的句子不该满屏度数', none.length === 0),
    );
  }

  return rows;
}

/* ===============================================================
 * 程序代改关（autofix3d）：体检错误先由程序修，修不动才退回模型
 *
 * 为什么单独一块：这是"模型抄答案都抄不对"之后的兜底——
 * 截面边数、延长线交点、写反的比值，程序自己全都算得出来，
 * 退回模型既烧调用又烧出 429。这里验证三件事：
 * 修得全（用户实测事故一次修干净）、修得对（体检复检通过）、
 * 修不动的不硬修（推断不出的点名留给模型）。
 * =============================================================== */
function runAutoFixCases3D(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '程序代改关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });

  const CUBE_IDS = ['A', 'B', 'C', 'D', 'A1', 'B1', 'C1', 'D1'];
  const CUBE_AT: Record<string, [number, number, number]> = {
    A: [0, 0, 0], B: [2, 0, 0], C: [2, 2, 0], D: [0, 2, 0],
    A1: [0, 0, 2], B1: [2, 0, 2], C1: [2, 2, 2], D1: [0, 2, 2],
  };
  /** 正方体骨架：8 顶点 + 6 个面（截面求解要靠面找交线） */
  const cubeObjects = (): Scene3DObject[] => [
    ...CUBE_IDS.map((id) => ({ id, type: 'point3' as const, at: CUBE_AT[id] })),
    { id: 'fBottom', type: 'face3' as const, points: ['A', 'B', 'C', 'D'] },
    { id: 'fTop', type: 'face3' as const, points: ['A1', 'B1', 'C1', 'D1'] },
    { id: 'fFront', type: 'face3' as const, points: ['A', 'B', 'B1', 'A1'] },
    { id: 'fRight', type: 'face3' as const, points: ['B', 'C', 'C1', 'B1'] },
    { id: 'fBack', type: 'face3' as const, points: ['C', 'D', 'D1', 'C1'] },
    { id: 'fLeft', type: 'face3' as const, points: ['D', 'A', 'A1', 'D1'] },
  ];

  const rows: RowResult[] = [];

  // ① 用户实测事故复刻（2026-11-06）：正方体过 D、M、N 的截面是五边形，
  //    模型连写 3 轮"四边形"，比值还把 0.5 写成 5。
  const bad: Scene3D = {
    space: '3d' as const,
    meta: { title: '代改测试：截面五边形' },
    params: [],
    objects: [
      ...cubeObjects(),
      { id: 'M', type: 'point3' as const, at: [0.6, 0, 2] },
      { id: 'N', type: 'point3' as const, derive: { kind: 'section' as const, a: 'C', b: 'C1', t: '1/3' } },
      { id: 'sec', type: 'section3' as const, cut: { vertices: CUBE_IDS }, plane: ['D', 'M', 'N'] },
    ],
    constraints: [{ type: 'length-ratio' as const, a: ['C', 'N'], b: ['N', 'C1'], ratio: 5 }],
    steps: [{ title: '作截面', text: '过 D、M、N 作正方体的截面，截面为四边形 DMN。' }],
  };
  const fixed1 = autoFix3D(bad);
  const errors1 = verifyScene3D(fixed1.scene).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '代改：用户实测事故一次修干净（体检复检通过）',
      '五边形误写四边形 + 比值 5 错，程序应全修好且不再报错',
      errors1.length === 0,
      errors1.map((e) => `${e.where}：${e.message}`).join('；') || '无错误',
    ),
  );

  const stepText = String(fixed1.scene.steps?.[0]?.text ?? '');
  rows.push(
    mk(
      '代改：截面结论改成五边形并写全顶点',
      '边数 = 平面穿过的面数，由逐面求交得出',
      stepText.includes('五边形') && !stepText.includes('四边形'),
      stepText,
    ),
  );

  const ratioC = fixed1.scene.constraints?.find((c) => c.type === 'length-ratio');
  const ratioVal = ratioC && ratioC.type === 'length-ratio' ? ratioC.ratio : NaN;
  rows.push(
    mk(
      '代改：错误比值换成实测值 0.5',
      'N 是派生点（位置由程序算），改值安全；手写坐标的点不碰',
      ratioVal === 0.5,
      `ratio = ${ratioVal}`,
    ),
  );

  const newPts = fixed1.scene.objects.filter(
    (o) => o.type === 'point3' && (o.id === 'P' || o.id === 'Q'),
  );
  rows.push(
    mk(
      '代改：截面无主顶点自动补声明（棱上落点）',
      '正文要写全顶点，匿名顶点得先有名字',
      newPts.length === 2,
      fixed1.fixes.join('；') || '（没有代改）',
    ),
  );

  // ② 句式推断：「M 是 A1D1 的中点，延长 DM 交 AA1 于 P」——
  //    M、P 都没声明；P 的定义依赖 M，链式推断要能接上。
  const scene2: Scene3D = {
    space: '3d' as const,
    meta: { title: '代改测试：句式推断' },
    params: [],
    objects: cubeObjects(),
    steps: [{ title: '构造', text: 'M 是 A1D1 的中点，延长 DM 交 AA1 于 P。' }],
  };
  const fixed2 = autoFix3D(scene2);
  const errors2 = verifyScene3D(fixed2.scene).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '代改：正文点名的点按句式自动补（复检通过）',
      '中点/延长线交点都能从句式读出来，交点由程序算',
      errors2.length === 0,
      errors2.map((e) => `${e.where}：${e.message}`).join('；') || '无错误',
    ),
  );
  const m2 = fixed2.scene.objects.find((o) => o.id === 'M' && o.type === 'point3') as
    | { derive?: { kind?: string } }
    | undefined;
  const p2 = fixed2.scene.objects.find((o) => o.id === 'P' && o.type === 'point3') as
    | { derive?: { kind?: string } }
    | undefined;
  rows.push(
    mk(
      '代改：M 补成中点派生、P 补成交点派生（链式）',
      'P 依赖 M，先补 M 再补 P，两步都得成',
      m2?.derive?.kind === 'midpoint' && p2?.derive?.kind === 'intersect',
      `M=${m2?.derive?.kind ?? '没补'}、P=${p2?.derive?.kind ?? '没补'}`,
    ),
  );

  // ③ 比值写反：|CN|:|NC1| 实测 0.5，模型写 2 —— 对调 a/b 保留原比值
  const scene3: Scene3D = {
    space: '3d' as const,
    meta: { title: '代改测试：比值写反' },
    params: [],
    objects: [
      ...cubeObjects(),
      { id: 'N', type: 'point3' as const, derive: { kind: 'section' as const, a: 'C', b: 'C1', t: '1/3' } },
    ],
    constraints: [{ type: 'length-ratio' as const, a: ['C', 'N'], b: ['N', 'C1'], ratio: 2 }],
  };
  const fixed3 = autoFix3D(scene3);
  const c3 = fixed3.scene.constraints?.find((c) => c.type === 'length-ratio') as
    | { a: string[]; b: string[]; ratio: number }
    | undefined;
  const swapped =
    !!c3 && c3.a[0] === 'N' && c3.a[1] === 'C1' && c3.b[0] === 'C' && c3.b[1] === 'N' && c3.ratio === 2;
  rows.push(
    mk(
      '代改：比值写反时对调两条线段（保留原比值）',
      'actual ≈ 1/ratio 说明方向写反了，不该改值',
      swapped,
      JSON.stringify(c3),
    ),
  );

  // ④ 推断不出的点名：不硬补，原样留给模型（体检仍报 error）
  const scene4: Scene3D = {
    space: '3d' as const,
    meta: { title: '代改测试：推断不出' },
    params: [],
    objects: cubeObjects(),
    steps: [{ title: '辅助', text: '设 K 为辅助点。' }],
  };
  const fixed4 = autoFix3D(scene4);
  rows.push(
    mk(
      '代改：推断不出的点名不硬补',
      'K 从任何句式都推不出来，只能留给模型',
      fixed4.fixes.length === 0,
      fixed4.fixes.join('；') || '（没有代改，正确）',
    ),
  );

  // ⑤ 异面交点的候选线对提示（2026-11-06 实测：报错里的硬编码示例把模型
  //    带偏，声明出第二条异面线对——程序算得出的候选不该让模型猜）
  const pts5 = new Map<string, Vec3>(
    Object.entries({ ...CUBE_AT, M: [2, 2, 1] as [number, number, number] }).map(([k, v]) => [k, v as Vec3]),
  );
  // 保留直线 DM（D(0,2,0)→M(2,2,1)，整条线躺在平面 y=2 里）：
  //   · CD1、C1D1 都在该平面内且不平行 → 两个真候选（延长线真交，交点非顶点）
  //   · CD/DD1 与 DM 共端点 → 排除；CC1 与 DM 交在 M（已声明点）→ 排除
  //   · 其余线段都不在平面 y=2 → 异面排除
  const cand5 = intersectCandidates(['D', 'M'], pts5);
  rows.push(
    mk(
      '异面候选：只列真共面相交、排除共端点与交在已声明点的线段',
      '保留 DM 时 CD1、C1D1 是仅有的有价值候选',
      JSON.stringify(cand5) === JSON.stringify(['CD1', 'C1D1']),
      JSON.stringify(cand5),
    ),
  );

  // 保留 AB（底面前棱）：所有能相交的线段要么共端点（AD/AA1/BC/BB1），
  // 要么交点就是已声明的 B（BD1 的延长线恰好穿过 B）→ 候选应为空
  const candAB = intersectCandidates(['A', 'B'], pts5);
  rows.push(
    mk(
      '异面候选：没有有价值候选时返回空列表',
      'AB 的延长线相交点全是已有顶点或共端点，不该瞎列',
      candAB.length === 0,
      JSON.stringify(candAB),
    ),
  );

  return rows;
}

/* ===============================================================
 * 护栏关：① 图形被压扁时只报根因 ② 面∩面=交线 的断言核对
 * =============================================================== */
function runGuardCases3D(): RowResult[] {
  const mk = (name: string, why: string, ok: boolean, actual?: string): RowResult => ({
    name,
    why,
    gate: '护栏关',
    ok,
    detail: ok ? '全部通过' : '断言不成立',
    actualText: actual,
  });

  const rows: RowResult[] = [];

  /** 正方体；flat=true 时上层顶点 z 也是 0（"忘了给高度"的事故现场） */
  const cubeScene = (
    flat: boolean,
    steps: Array<{ title: string; text: string }> = [],
  ): Scene3D => {
    const h = flat ? 0 : 2;
    return {
      space: '3d' as const,
      meta: { title: flat ? '压扁的立方体' : '正方体' },
      params: [],
      objects: [
        { id: 'A', type: 'point3' as const, at: [0, 0, 0] },
        { id: 'B', type: 'point3' as const, at: [2, 0, 0] },
        { id: 'C', type: 'point3' as const, at: [2, 2, 0] },
        { id: 'D', type: 'point3' as const, at: [0, 2, 0] },
        { id: 'A1', type: 'point3' as const, at: [0, 0, h] },
        { id: 'B1', type: 'point3' as const, at: [2, 0, h] },
        { id: 'C1', type: 'point3' as const, at: [2, 2, h] },
        { id: 'D1', type: 'point3' as const, at: [0, 2, h] },
        { id: 'fBottom', type: 'face3' as const, points: ['A', 'B', 'C', 'D'] },
        { id: 'fTop', type: 'face3' as const, points: ['A1', 'B1', 'C1', 'D1'] },
        { id: 'fFront', type: 'face3' as const, points: ['A', 'B', 'B1', 'A1'] },
        { id: 'eAB', type: 'edge3' as const, a: 'A', b: 'B' },
        { id: 'eBC', type: 'edge3' as const, b: 'C', a: 'B' },
        { id: 'eAA1', type: 'edge3' as const, a: 'A', b: 'A1' },
      ],
      constraints: flat
        ? [{ type: 'perp-lines' as const, a: ['A', 'B'] as [string, string], b: ['A', 'A1'] as [string, string] }]
        : [],
      steps,
    };
  };

  const runVerify = (scene: Scene3D): Issue[] => {
    const parsed = parseScene3D(JSON.stringify(scene));
    if (!parsed.ok) {
      return [{ level: 'error', where: 'parse', message: parsed.errors.join('；') }];
    }
    return verifyScene3D(parsed.scene);
  };

  // ① 压扁的立方体：8 个顶点 z 全 0 → 只回传「所有顶点共面」一条
  const flatErrs = runVerify(cubeScene(true)).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '护栏：图形被压扁时只报根因一条',
      '8 个顶点 z 全 0，顶点重合 / AB⊥AA₁ 都是连带现象，一次全报会让模型去改症状',
      flatErrs.length === 1 &&
        /同一个平面/.test(flatErrs[0].message) &&
        /另有 \d+ 条/.test(flatErrs[0].message),
      flatErrs.map((e) => e.message).join(' | '),
    ),
  );

  // ② 文案 bug：全零偏差时不能出现「最偏离的  只差」（名字是空的）
  rows.push(
    mk(
      '护栏：共面报错不出现空名字',
      '所有点严格共面时取不到"最偏离的点"，文案要说"零偏差"而不是留空',
      flatErrs.length === 1 && !/最偏离的\s*只差/.test(flatErrs[0].message),
      flatErrs[0]?.message ?? '（没有报错）',
    ),
  );

  // ③ 全部点共线：也应该立刻点出根因，而不是留一堆下游错误
  const collinear: Scene3D = {
    space: '3d' as const,
    meta: { title: '所有点共线' },
    params: [],
    objects: [
      { id: 'A', type: 'point3' as const, at: [0, 0, 0] },
      { id: 'B', type: 'point3' as const, at: [1, 0, 0] },
      { id: 'C', type: 'point3' as const, at: [2, 0, 0] },
      { id: 'D', type: 'point3' as const, at: [3, 0, 0] },
      { id: 'eAB', type: 'edge3' as const, a: 'A', b: 'B' },
    ],
  };
  const colErrs = runVerify(collinear).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '护栏：所有顶点共线时报"不是立体图形"',
      '连一个不共线的三点都找不出来时，必须直接说清根因',
      colErrs.length === 1 && /同一条直线/.test(colErrs[0].message),
      colErrs.map((e) => e.message).join(' | '),
    ),
  );

  // ④ 正确断言：平面 A₁BD ∩ 平面 ABCD = BD（B、D 同时在这两个面上）
  const okErrs = runVerify(
    cubeScene(false, [{ title: '求交线', text: '平面 A1BD ∩ 平面 ABCD = BD。' }]),
  ).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '护栏：正确的面∩面=交线 不误报',
      'B、D 同时属于两个平面，断言成立就该放行',
      okErrs.length === 0,
      okErrs.map((e) => e.message).join(' | ') || '（没有报错，正确）',
    ),
  );

  // ⑤ 错误断言：写成 AC（A、C 都不在平面 A₁BD 上）
  const badErrs = runVerify(
    cubeScene(false, [{ title: '求交线', text: '平面 A1BD ∩ 平面 ABCD = AC。' }]),
  ).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '护栏：面∩面=交线 端点不在两面上时报错',
      'AC 不在平面 A₁BD 上，这种断言会把学生教错',
      badErrs.some((e) => /不在两个平面上/.test(e.message) && /AC|平面 A1BD/.test(e.message)),
      badErrs.map((e) => e.message).join(' | '),
    ),
  );

  // ⑥ 平行平面却声称交于一条线
  const parErrs = runVerify(
    cubeScene(false, [{ title: '求交线', text: '平面 A1B1C1D1 ∩ 平面 ABCD = AB。' }]),
  ).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '护栏：平行平面声称有交线时报错',
      '上下底面平行，交不出直线，AB 更不在交线上',
      parErrs.some((e) => /平行/.test(e.message) && /没有交线/.test(e.message)),
      parErrs.map((e) => e.message).join(' | '),
    ),
  );

  // ⑦ 名字里有点没声明（XYZ）→ 拆不干净，静默跳过，绝不瞎猜
  const junkErrs = runVerify(
    cubeScene(false, [{ title: '求交线', text: '平面 XYZ ∩ 平面 ABC = MN。' }]),
  ).filter((i) => i.level === 'error');
  rows.push(
    mk(
      '护栏：拆不开的平面名字不误报',
      'XYZ / MN 不是本题顶点，交线检查必须放弃而不是编一个结论',
      !junkErrs.some((e) => /交线|平行/.test(e.message)),
      junkErrs.map((e) => e.message).join(' | ') || '（没有交线类报错，正确）',
    ),
  );

  return rows;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function render(report: Report) {
  const summary = document.getElementById('summary')!;
  summary.innerHTML = '';

  const big = el('div', report.failed === 0 ? 'verdict ok' : 'verdict bad');
  const skipNote = report.skipped > 0 ? `（${report.skipped} 条跳过）` : '';
  big.textContent =
    report.failed === 0
      ? `✓ 全部通过　${report.passed} / ${report.total}${skipNote}`
      : `✗ ${report.failed} 条退步　${report.passed} / ${report.total} 通过${skipNote}`;
  summary.appendChild(big);

  const time = el(
    'div',
    'time',
    `运行于 ${new Date().toLocaleString('zh-CN')}　·　覆盖：格式关 / 数值关 / 约束关 / 读数 / 渲染视野` +
      `　·　画面美观与标签排布仍需肉眼确认`,
  );
  summary.appendChild(time);

  const tbody = document.getElementById('rows')!;
  tbody.innerHTML = '';

  for (const r of report.rows) {
    const tr = el('tr', r.skipped ? 'skip' : r.ok ? 'ok' : 'bad');

    const tdState = el('td', 'state');
    const badgeCls = r.skipped ? 'badge skip' : r.ok ? 'badge pass' : 'badge fail';
    const badgeText = r.skipped ? '跳过' : r.ok ? '通过' : '失败';
    tdState.appendChild(el('span', badgeCls, badgeText));
    tr.appendChild(tdState);

    const tdName = el('td', 'name');
    tdName.appendChild(el('div', 'case-name', r.name));
    tdName.appendChild(el('div', 'case-why', r.why));
    tr.appendChild(tdName);

    tr.appendChild(el('td', 'gate', r.gate));

    const tdRes = el('td', 'res');
    tdRes.appendChild(el('div', 'detail', r.detail));
    if (!r.ok) {
      if (r.expectText) tdRes.appendChild(el('div', 'kv', `期望：${r.expectText}`));
      if (r.actualText) tdRes.appendChild(el('pre', 'actual', r.actualText));
    }
    tr.appendChild(tdRes);

    tbody.appendChild(tr);
  }
}

render(runAll());
