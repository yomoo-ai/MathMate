/**
 * params.ts —— 场景参数默认值
 *
 * 原本 main.ts 和 ui/examPaper.ts 各写了一份一模一样的实现（4 行），
 * 知识点图谱的「扫描题本补齐」也要用它，三份就开始危险了——哪天参数
 * 语义变了（比如支持字符串默认值），改漏一处就是沉默的错。
 * 抽到这里，`params` 允许缺失（老存档可能没有这个字段）。
 */
export function defaultsOf(scene: { params?: Array<{ name: string; value: number }> }): Record<
  string,
  number
> {
  const out: Record<string, number> = {};
  for (const p of scene.params ?? []) out[p.name] = p.value;
  return out;
}
