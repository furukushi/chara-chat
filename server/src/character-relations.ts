/**
 * キャラ同士の関係（character_relations）の解釈・照合・プロンプト組み立て。
 *
 * avatar-profile JSON 内の `character_relations` 配列を正本とし、
 * DB マイグレーションや別テーブルを持たずにレビュー・差分・巻き戻し・
 * 自動作成・書き出し／取り込みと統合する。
 *
 * 相手キャラが削除されても壊れないよう `target_name` を必須にし、
 * `target_character_id` は同アプリ内キャラ選択時の補助ヒント（任意）に留める。
 */

export type CharacterRelation = {
  target_name: string;
  target_character_id: number | null;
  attitude: string;
  always_include: boolean;
};

export type SceneMember = {
  id?: number | null;
  name?: string | null;
  displayName?: string | null;
};

/** 名前照合用の正規化（前後空白除去・連続空白の統一・小文字化）。 */
export function normalizeRelationName(s: string): string {
  return s.trim().replace(/[\s\u3000]+/g, " ").toLowerCase();
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** sourceJson 文字列または avatar-profile オブジェクトから関係一覧を抽出する。 */
export function parseCharacterRelations(
  source: string | Record<string, unknown> | null | undefined,
): CharacterRelation[] {
  if (!source) return [];
  let obj: Record<string, unknown> | null = null;
  if (typeof source === "string") {
    if (!source.trim()) return [];
    try {
      obj = asRecord(JSON.parse(source));
    } catch {
      return [];
    }
  } else {
    obj = asRecord(source);
  }
  if (!obj) return [];
  const raw = obj["character_relations"];
  if (!Array.isArray(raw)) return [];
  const out: CharacterRelation[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const targetName = typeof rec["target_name"] === "string" ? rec["target_name"].trim() : "";
    const attitude = typeof rec["attitude"] === "string" ? rec["attitude"].trim() : "";
    if (!targetName || !attitude) continue;
    const rawId = rec["target_character_id"];
    const targetId =
      typeof rawId === "number" && Number.isInteger(rawId) && rawId > 0 ? rawId : null;
    out.push({
      target_name: targetName,
      target_character_id: targetId,
      attitude,
      always_include: rec["always_include"] === true,
    });
  }
  return out;
}

function relationMatchesMembers(rel: CharacterRelation, presentMembers: SceneMember[]): boolean {
  if (!presentMembers.length) return false;
  if (
    rel.target_character_id != null &&
    presentMembers.some((m) => m.id != null && m.id === rel.target_character_id)
  ) {
    return true;
  }
  const norm = normalizeRelationName(rel.target_name);
  if (!norm) return false;
  return presentMembers.some(
    (m) =>
      (typeof m.name === "string" && normalizeRelationName(m.name) === norm) ||
      (typeof m.displayName === "string" && normalizeRelationName(m.displayName) === norm),
  );
}

/**
 * 現在の場（グループチャット・小説・1対1）に応じて注入する関係性セクションを組み立てる。
 * - 同席している相手 → 「この場にいる相手への接し方」として最優先で反映させる。
 * - 不在だが always_include=true → 「重要な人物との関係（この場には不在）」として渡す。
 * - 不在かつ always_include=false → 含めない。
 */
export function buildCharacterRelationsSection(
  relations: CharacterRelation[],
  presentMembers: SceneMember[],
): string {
  if (!relations.length) return "";
  const presentRels: CharacterRelation[] = [];
  const alwaysRels: CharacterRelation[] = [];
  for (const rel of relations) {
    if (relationMatchesMembers(rel, presentMembers)) {
      presentRels.push(rel);
    } else if (rel.always_include) {
      alwaysRels.push(rel);
    }
  }
  const blocks: string[] = [];
  if (presentRels.length) {
    blocks.push(
      [
        "「この場にいる相手への接し方」",
        "この場にいる以下の相手と話すとき・言及するときは、一般的な話し方や態度よりもこちらの関係性・呼び方・接し方を優先して反映してください。",
        ...presentRels.map((r) => `- ${r.target_name}: ${r.attitude}`),
      ].join("\n"),
    );
  }
  if (alwaysRels.length) {
    blocks.push(
      [
        "「重要な人物との関係（この場には不在）」",
        "以下の人物はこの場にはいませんが、本人の価値観や振る舞いの前提となる重要な相手です。",
        ...alwaysRels.map((r) => `- ${r.target_name}: ${r.attitude}`),
      ].join("\n"),
    );
  }
  return blocks.join("\n\n");
}

/**
 * キャラの設定本文へ、現在の場に応じた関係性セクションを動的に追記して返す。
 * 該当する関係が無ければ元の settingsText をそのまま返す。
 */
export function settingsTextWithRelations(
  char: { settingsText: string; sourceJson: string },
  presentMembers: SceneMember[],
): string {
  const relations = parseCharacterRelations(char.sourceJson);
  const section = buildCharacterRelationsSection(relations, presentMembers);
  if (!section) return char.settingsText;
  return `${char.settingsText}\n\n${section}`;
}

/** 設定詳細の「出力を確認する」用: 登録済みの他キャラとの関係をすべて整形して返す。 */
export function formatAllCharacterRelationsPreview(sourceJson: string): string {
  const relations = parseCharacterRelations(sourceJson);
  if (!relations.length) return "";
  const lines = relations.map(
    (r) => `- ${r.target_name}（${r.always_include ? "不在でも常に含める" : "同席時のみ"}）: ${r.attitude}`,
  );
  return `「他キャラとの関係」\n${lines.join("\n")}`;
}

/**
 * レビュー送信用: AI へ渡す JSON からローカル環境依存の target_character_id を取り除く。
 * （AI には target_name / attitude / always_include のみを扱わせる）
 */
export function stripRelationTargetIds(profile: Record<string, unknown>): void {
  const raw = profile["character_relations"];
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec && "target_character_id" in rec) {
      delete rec["target_character_id"];
    }
  }
}

/**
 * レビュー結果の取り込み用: AI 出力の character_relations に target_character_id が無い場合、
 * 元の設定JSONで同じ target_name（正規化一致）に紐付いていた target_character_id を復元する。
 */
export function restoreRelationTargetIds(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  const rawTarget = target["character_relations"];
  if (!Array.isArray(rawTarget)) return;
  const sourceRels = parseCharacterRelations(source);
  if (!sourceRels.length) return;
  const idByNormName = new Map<string, number>();
  for (const r of sourceRels) {
    if (r.target_character_id != null) {
      idByNormName.set(normalizeRelationName(r.target_name), r.target_character_id);
    }
  }
  if (!idByNormName.size) return;
  for (const item of rawTarget) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (typeof rec["target_character_id"] === "number" && rec["target_character_id"] > 0) continue;
    const name = typeof rec["target_name"] === "string" ? rec["target_name"].trim() : "";
    if (!name) continue;
    const prevId = idByNormName.get(normalizeRelationName(name));
    if (prevId != null) rec["target_character_id"] = prevId;
  }
}

/**
 * 再取り込み用: 取り込み元 JSON に character_relations キーが無い場合のみ、
 * このアプリ側で設定済みの character_relations を保持する。
 */
export function preserveCharacterRelationsIfAbsent(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): boolean {
  if ("character_relations" in target) return false;
  if (!Array.isArray(source["character_relations"]) || !source["character_relations"].length) {
    return false;
  }
  target["character_relations"] = source["character_relations"];
  return true;
}
