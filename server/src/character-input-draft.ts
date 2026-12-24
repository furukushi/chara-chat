// キャラクターを追加ページの入力途中の控え（meta、全体で1件）。
// 中身の組み立てと検証は画面側（client/src/character-input-draft.ts）が
// 行い、サーバでは JSON 文字列のまま保持する。キーは保存・読み戻し
// （actions-admin）と、自動作成の受付時に送信済みの入力を消す処理
// （actions-character-create）で共用する。
export const CHARACTER_INPUT_DRAFT_META_KEY = "character_input_draft";

function parseDraftRecord(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function autoRecord(
  draft: Record<string, unknown>,
): Record<string, unknown> | null {
  return draft.auto && typeof draft.auto === "object" && !Array.isArray(draft.auto)
    ? (draft.auto as Record<string, unknown>)
    : null;
}

/** 控えの自動作成分（名前・説明・画像）。読めない場合は null。 */
export function readAutoInputDraft(raw: string): {
  name: string;
  description: string;
  imageBase64: string;
} | null {
  const draft = parseDraftRecord(raw);
  if (!draft) return null;
  const auto = autoRecord(draft);
  if (!auto) return null;
  const image =
    auto.image && typeof auto.image === "object" && !Array.isArray(auto.image)
      ? (auto.image as Record<string, unknown>)
      : null;
  return {
    name: typeof auto.name === "string" ? auto.name.trim() : "",
    description:
      typeof auto.description === "string" ? auto.description.trim() : "",
    imageBase64:
      image && typeof image.image_base64 === "string" ? image.image_base64 : "",
  };
}

/**
 * 自動作成の受付が確定した時点で、控えの自動作成分だけを空にした
 * 新しい控え文字列を返す。送信の応答が画面へ届かないまま生成が
 * 始まっても、入力画面へ戻った時に送信済みの内容が残っていて
 * 「送れたのか分からない」状態にならないようにするため。
 * 手動作成・取り込みJSONの控えはそのまま残す。
 *
 * 消すのは控えの自動作成分が今回の送信内容（名前・説明・画像）と
 * 一致する時だけ。画面以外（エージェント等）からの登録で、
 * 入力途中の控えを勝手に消さないため。一致しない・控えが無い・
 * 壊れている場合は null（変更なし）を返す。
 */
export function clearSubmittedAutoInputDraft(
  raw: string,
  name: string,
  description: string,
  imageBase64 = "",
): string | null {
  const draft = parseDraftRecord(raw);
  if (!draft || !autoRecord(draft)) return null;
  const auto = readAutoInputDraft(raw);
  if (!auto) return null;
  if (
    auto.name !== name.trim() ||
    auto.description !== description.trim() ||
    auto.imageBase64 !== imageBase64
  ) {
    return null;
  }
  draft.auto = { name: "", description: "", image: null, imageUrl: "" };
  return JSON.stringify(draft);
}
