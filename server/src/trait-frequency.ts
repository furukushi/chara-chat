function frequency(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(5, Math.max(0, Math.round(value)))
    : null;
}

export function flavorLevelOf(flavor: Record<string, unknown>): number {
  return frequency(flavor.level) ?? 3;
}

// 取り込み時の実効値を生成と編集で共有する。全体に従う特性は null のままにし、
// 実効値が全体と異なる場合だけ、保存後も同じ値になるよう個別指定にする。
export function traitFrequencyOf(trait: Record<string, unknown>, level: number): number | null {
  const individual = frequency(trait.frequency);
  const effective = frequency(trait.effective_frequency);
  if (effective === null || effective === (individual ?? level)) return individual;
  return effective;
}
