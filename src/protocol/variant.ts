/**
 * variant.ts —— 变式题生成：同一道题换个数值再来一遍
 *
 * ===== 它解决什么 =====
 *
 * 老师讲完一道题，常想"换个数再练一遍"。手抄一遍题面、重画一张图，
 * 光改数字就要几分钟。这里把这件事自动化：命中模板的题，程序扰动
 * template 的数值参数、重算坐标、同步替换题面里的数字——
 * 不调模型，秒出 3 道同骨架的变式，自动入库可组卷。
 *
 * ===== 边界（必须诚实） =====
 *
 * 1. 只支持「命中模板生成」的题。模板展开后坐标是程序算的，
 *    改 template 数值就能重算；模型手写坐标的老题没有 template，
 *    无法可靠变式——直接告诉用户「这道题不支持」。
 * 2. 变式题是「纯骨架图」：只保留 template + readouts + meta，
 *    模型原本附加的辅助线/标注会丢（它们的坐标依赖旧数值，留着会错位）。
 *    对练习题这能接受——学生看骨架图自己算。
 * 3. 题面数值只替换「带明确上下文」的（∠A=30°、AB=10、r=3、棱长2），
 *    裸数字不替换（怕误伤"第1题""2倍"这类）。替换不了的记进日志，
 *    让用户知道哪些没改、需要手动核对。
 * 4. 讲解 steps 清空——变式题当练习题，答案不附。
 */

import { parseScene } from './parser';
import { parseScene3D } from './parser3d';
import { verifyScene } from './verifier';
import { verifyScene3D } from './verifier3d';
import { isScene3D } from './scene3d';
import type { Scene } from './scene';
import type { Scene3D } from './scene3d';

/** 一道变式的产物 */
export interface VariantItem {
  /** 入库用的标题（带「变式」前缀） */
  title: string;
  /** 数值替换后的题面文字（讲解留空，所以题面就是全部题干） */
  prompt: string;
  /** 新场景 JSON 字符串（带新 template，已过体检） */
  sceneJson: string;
  /** 成功替换的数值对照（透明化：让用户看到改了什么） */
  replaced: NumRep[];
  /** 没能自动替换的数值（题面里没找到对应写法，需手动核对） */
  unreplaced: NumRep[];
}

export interface VariantOutcome {
  /** 这道题能不能变式（有没有 template） */
  supported: boolean;
  /** 不支持时的原因 */
  reason?: string;
  /** 生成的变式（supported=false 时为空） */
  variants: VariantItem[];
  /** 过程日志（给人看的，不是给程序的） */
  log: string[];
}

/** 一条数值替换记录 */
interface NumRep {
  label: string;
  from: number;
  to: number;
  isAngle: boolean;
}

/** 可注入随机源，回归测试用固定 rng 保证可复现 */
type Rng = () => number;

/** 深拷贝一个 template（数值要改，不能动原场景） */
function cloneTpl(tpl: unknown): any {
  return JSON.parse(JSON.stringify(tpl));
}

/** [0.75, 1.3] 之间的缩放系数，量化到 0.1 让数值好看点 */
function scale(rng: Rng): number {
  return Math.round((rng() * 0.55 + 0.75) * 10) / 10;
}

/** ±10° 的角度扰动，量化到整数度 */
function jitterAngle(rng: Rng): number {
  return Math.round((rng() * 20 - 10));
}

/** 把角度钳到 (0, 180) 并取整 */
function clampAngle(a: number): number {
  return Math.max(5, Math.min(175, Math.round(a)));
}

/**
 * 扰动一个 template 的数值，返回新 template + 数值替换记录。
 * 按 kind 分发；数值改完保证几何关系仍自洽（角度和 180°、切线 dist > radius）。
 */
function perturb(tpl: any, rng: Rng): { tpl: any; reps: NumRep[] } | null {
  const t = cloneTpl(tpl);
  const reps: NumRep[] = [];
  const k = scale(rng);

  if (t.kind === 'triangle') {
    // 角度路径：扰动两个角，第三个补齐 180°
    if (t.angles && typeof t.angles === 'object') {
      const keys = Object.keys(t.angles);
      if (keys.length >= 2) {
        const [k0, k1] = keys;
        const oldA = Number(t.angles[k0]);
        const oldB = Number(t.angles[k1]);
        if (isFinite(oldA) && isFinite(oldB)) {
          let newA = clampAngle(oldA + jitterAngle(rng));
          let newB = clampAngle(oldB + jitterAngle(rng));
          // 保证第三角 > 0：A+B < 175（留至少 5° 给第三角）
          if (newA + newB > 175) newB = clampAngle(175 - newA);
          t.angles[k0] = newA;
          t.angles[k1] = newB;
          // 如果原 template 显式写了第三个角，同步补齐
          if (keys.length === 3) {
            const k2 = keys[2];
            t.angles[k2] = 180 - newA - newB;
            reps.push({ label: `∠${k2}`, from: Number(tpl.angles[k2]), to: t.angles[k2], isAngle: true });
          }
          reps.push({ label: `∠${k0}`, from: oldA, to: newA, isAngle: true });
          reps.push({ label: `∠${k1}`, from: oldB, to: newB, isAngle: true });
        }
      }
    }
    // 三边路径：每条边按同一个系数缩放（相似变换，角度不变→自洽）
    if (t.sides && typeof t.sides === 'object') {
      for (const key of Object.keys(t.sides)) {
        const old = Number(t.sides[key]);
        if (isFinite(old) && old > 0) {
          const nw = Math.round(old * k * 10) / 10;
          t.sides[key] = nw;
          reps.push({ label: key, from: old, to: nw, isAngle: false });
        }
      }
    }
    // 定标边 side：跟着同一个系数
    if (t.side && typeof t.side === 'object') {
      for (const key of Object.keys(t.side)) {
        const old = Number(t.side[key]);
        if (isFinite(old) && old > 0) {
          const nw = Math.round(old * k * 10) / 10;
          t.side[key] = nw;
          reps.push({ label: key, from: old, to: nw, isAngle: false });
        }
      }
    }
  } else if (t.kind === 'circle') {
    if (isFinite(t.radius) && Number(t.radius) > 0) {
      const oldR = Number(t.radius);
      const newR = Math.round(oldR * k * 10) / 10;
      t.radius = newR;
      reps.push({ label: '半径', from: oldR, to: newR, isAngle: false });
      // 切线插件：dist 按同系数缩放，且必须 > 新半径
      if (Array.isArray(t.plugins)) {
        for (const pl of t.plugins) {
          if (pl && pl.kind === 'tangent' && isFinite(pl.dist) && Number(pl.dist) > oldR) {
            const oldD = Number(pl.dist);
            let newD = Math.round(oldD * k * 10) / 10;
            if (newD <= newR) newD = Math.round(newR * 1.5 * 10) / 10; // 兜底：保证切线存在
            pl.dist = newD;
            reps.push({ label: '切线距离', from: oldD, to: newD, isAngle: false });
          }
        }
      }
    }
  } else if (t.kind === 'cube' || t.kind === 'tetrahedron') {
    if (isFinite(t.size) && Number(t.size) > 0) {
      const oldS = Number(t.size);
      const newS = Math.round(oldS * k * 10) / 10;
      t.size = newS;
      reps.push({ label: '棱长', from: oldS, to: newS, isAngle: false });
    }
  } else if (t.kind === 'prism' || t.kind === 'pyramid') {
    // 底面边长和高按同一系数缩放（相似变换），正棱柱/正棱锥的等长、平行关系都保持
    for (const field of ['size', 'height'] as const) {
      if (isFinite(t[field]) && Number(t[field]) > 0) {
        const oldV = Number(t[field]);
        const newV = Math.round(oldV * k * 10) / 10;
        t[field] = newV;
        reps.push({
          label: field === 'size' ? '底面边长' : '高',
          from: oldV,
          to: newV,
          isAngle: false,
        });
      }
    }
  } else if (t.kind === 'foldTrapezoid') {
    // 只改尺寸（BC），折起角保持原值（题目写的是平面⊥平面，就是 90°）
    if (isFinite(t.size) && Number(t.size) > 0) {
      const oldS = Number(t.size);
      const newS = Math.round(oldS * k * 10) / 10;
      t.size = newS;
      reps.push({ label: 'BC', from: oldS, to: newS, isAngle: false });
    }
  } else {
    return null; // 未知 kind
  }

  return { tpl: t, reps };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把数值替换应用到题面文字上。
 *
 * 策略（保守优先，宁可漏改不可误伤）：
 *   - 角度：匹配 "30°" / "30度" / "=30°"，替换数值部分
 *   - 边长/半径/棱长：匹配 "=30"（后面不带度），替换数值
 *   - 裸数字：不替换（"第1题""2倍"会被误伤，风险大于收益）
 * 漏掉的进 unreplaced，让用户手动核对。
 */
function applyReps(prompt: string, reps: NumRep[]): { text: string; replaced: NumRep[]; unreplaced: NumRep[] } {
  let text = prompt;
  const replaced: NumRep[] = [];
  const unreplaced: NumRep[] = [];

  for (const r of reps) {
    const fromStr = String(r.from);
    const toStr = String(r.to);
    if (fromStr === toStr) continue;
    let hit = false;

    if (r.isAngle) {
      // 角度：° 或 度
      for (const suf of ['°', '度']) {
        const needle = fromStr + suf;
        if (text.includes(needle)) {
          text = text.split(needle).join(toStr + suf);
          hit = true;
        }
      }
    } else {
      // 边长/半径/棱长：= 形式（排除 =30° 这种角度，先处理角度就避开了）
      const needle = '=' + fromStr;
      if (text.includes(needle)) {
        // 不误伤 "=30°"：检查 needle 后面不是 ° 或 度
        const re = new RegExp('=' + escapeRegex(fromStr) + '(?!°|度)', 'g');
        if (re.test(text)) {
          text = text.replace(re, '=' + toStr);
          hit = true;
        }
      }
      // 棱长/半径/边长 前缀形式："棱长2" "半径3"
      for (const prefix of ['棱长', '半径', '边长', '长']) {
        const pneedle = prefix + fromStr;
        if (text.includes(pneedle)) {
          text = text.split(pneedle).join(prefix + toStr);
          hit = true;
        }
      }
    }

    if (hit) replaced.push(r);
    else unreplaced.push(r);
  }

  return { text, replaced, unreplaced };
}

/**
 * 用新 template 构造一个最小场景 JSON，过 parse + 体检。
 * 只带 template + meta + readouts：objects/constraints/view 让模板和 parser 补，
 * steps 清空（练习题）。模型原本附加的辅助线/标注丢弃——它们依赖旧坐标。
 *
 * 返回 null 表示这道变式没过体检（数值扰动退化），调用方换一组重试。
 */
function buildAndVerify(
  baseJson: any,
  newTpl: any,
  is3d: boolean,
): { sceneJson: string } | null {
  const minimal: any = {
    meta: { title: String(baseJson.meta?.title ?? '变式题') },
    template: newTpl,
  };
  // readouts 保留：它们引用点 id（labels 不变），换数值后照样能算
  if (Array.isArray(baseJson.readouts)) minimal.readouts = baseJson.readouts;
  if (is3d) minimal.space = '3d';

  const jsonStr = JSON.stringify(minimal);
  const parsed = is3d ? parseScene3D(jsonStr) : parseScene(jsonStr);
  if (!parsed.ok) return null;

  const scene = parsed.scene as Scene | Scene3D;
  const issues = is3d ? verifyScene3D(scene as Scene3D) : verifyScene(scene as Scene);
  const errors = issues.filter((i) => i.level === 'error');
  if (errors.length > 0) return null;

  // 存进题本的是「解析后的完整场景」（坐标已展开，带新 template）
  return { sceneJson: JSON.stringify(scene, null, 2) };
}

/**
 * 生成变式题。
 *
 * @param sceneJson 当前场景的 JSON 字符串（解析后、带 template）
 * @param prompt    原题文字（数值替换的对象）
 * @param count     要生成几道（默认 3）
 * @param rng       可选随机源（回归测试传固定函数保证可复现）
 */
export function generateVariants(
  sceneJson: string,
  prompt: string,
  count = 3,
  rng: Rng = Math.random,
): VariantOutcome {
  const log: string[] = [];
  let base: any;
  try {
    base = JSON.parse(sceneJson);
  } catch {
    return { supported: false, reason: '当前场景 JSON 解析失败', variants: [], log };
  }

  const tpl = base.template;
  if (!tpl || typeof tpl !== 'object') {
    return {
      supported: false,
      reason: '这道题不是模板生成的，无法程序化变式（模型手写坐标的题不支持）',
      variants: [],
      log,
    };
  }

  const is3d = base.space === '3d' || isScene3D(base);
  const baseTitle = String(base.meta?.title ?? '题目');
  const variants: VariantItem[] = [];

  // 每道变式最多扰动 count*3 次找一组能过体检的；找不到就跳过这道
  let attempts = 0;
  while (variants.length < count && attempts < count * 6) {
    attempts++;
    const p = perturb(tpl, rng);
    if (!p) {
      log.push(`第 ${variants.length + 1} 道：未知模板 kind，跳过`);
      break;
    }
    const built = buildAndVerify(base, p.tpl, is3d);
    if (!built) {
      log.push(`第 ${variants.length + 1} 道：数值扰动后体检未过，换一组重试`);
      continue;
    }
    const repResult = applyReps(prompt, p.reps);
    const idx = variants.length + 1;
    const item: VariantItem = {
      title: `${baseTitle}（变式 ${idx}）`,
      prompt: repResult.text,
      sceneJson: built.sceneJson,
      replaced: repResult.replaced,
      unreplaced: repResult.unreplaced,
    };
    variants.push(item);
    const repStr = p.reps.map((r) => `${r.label} ${r.from}→${r.to}`).join('，');
    log.push(`第 ${idx} 道：${repStr}`);
    if (repResult.unreplaced.length > 0) {
      log.push(
        `  ⚠ 题面未替换：${repResult.unreplaced.map((r) => `${r.label}=${r.from}`).join('，')}（需手动核对）`,
      );
    }
  }

  if (variants.length === 0) {
    return {
      supported: true,
      reason: '多次扰动都没生成能过体检的变式（数值范围可能太窄）',
      variants: [],
      log,
    };
  }

  return { supported: true, variants, log };
}
