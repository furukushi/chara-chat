import { getMetaMany } from "./core";
import type { Db } from "./core";


// ------------------------------------------------------- 返信を考えるAI（設計書 v3.5）
//
// 全体設定で、返信生成とレビューの見直しを担うAIを全チャット・グループ共通で切り替える。
// - "claude": 分離した Claude Code プロセスが生成・見直しする。
//   モデルは "sonnet"（既定）/ "opus" / "haiku" / "auto" から選べ、
//   "auto" 以外は仲介が生成コマンドへ --model として渡す。"auto" は
//   --model 自体を付けず、Claude Code 側の既定のモデル選択に任せる。
// - "muse"（未保存時の既定）: 返信の見張り・仲介をしている Muse（エージェント）自身が、
//   getWorkItems の材料（システム/ユーザープロンプト）に従って返信文を
//   考え、completeRequest へそのまま代入する。レビューも同様に、
//   getReviewWorkItems の材料に従って見直し結果を考え、completeReview へ
//   そのまま代入する。エージェント側のモデルは
//   実行環境で固定されていて、アプリからは選べない（そのため muse 選択時は
//   モデル欄自体を出さない）。
// 対象は返信生成とレビューの見直し（手動・自動・再レビューの全て）。
// レビューも getReviewWorkItems の item ごとに engine / model を渡し、仲介は
// 返信と同じ規則で処理する（2026-11-30 追加指定。当初 v3.5 ではレビューは
// 対象外で常に分離 Claude Code だった）。「自動」の議題作成だけは対象外で、
// この設定にかかわらず従来通り仲介エージェントが担う。
// 使ったAIは、生成の全体ログの見出しへ併記する（ensureGenerationPromptLog）。

export const REPLY_ENGINE_KEY = "pref_reply_engine";
export const CLAUDE_MODEL_KEY = "pref_claude_model";
// 返信AIの値集合の正はこの2定数。検証（zod enum）もフォールバック判定もここを参照する。
export const REPLY_ENGINES = ["claude", "muse"] as const;
export const CLAUDE_MODELS = ["sonnet", "opus", "haiku", "auto"] as const;
export const CLAUDE_MODEL_LABELS: Record<string, string> = { sonnet: "Sonnet", opus: "Opus", haiku: "Haiku", auto: "自動" };

export type ReplyAiSettings = { engine: (typeof REPLY_ENGINES)[number]; model: (typeof CLAUDE_MODELS)[number] };

export async function readReplyAiSettings(db: Db): Promise<ReplyAiSettings> {
  const m = await getMetaMany(db, [REPLY_ENGINE_KEY, CLAUDE_MODEL_KEY]);
  const engineRaw = m.get(REPLY_ENGINE_KEY) ?? "";
  const modelRaw = m.get(CLAUDE_MODEL_KEY) ?? "";
  return {
    // 既定は muse: 明示的に "claude" と保存されている場合だけ claude にし、
    // 未保存・不正値は muse として扱う（保存済みの値はそのまま尊重する）。
    engine: engineRaw === "claude" ? "claude" : "muse",
    model: (CLAUDE_MODELS as readonly string[]).includes(modelRaw)
      ? (modelRaw as ReplyAiSettings["model"])
      : "sonnet",
  };
}

/** 全体ログの見出し等に使う、使用AIの表示名（例: "Claude / Sonnet"、"Muse"）。 */
export function replyAiLabel(s: ReplyAiSettings): string {
  return s.engine === "muse" ? "Muse" : `Claude / ${CLAUDE_MODEL_LABELS[s.model] ?? "Sonnet"}`;
}
