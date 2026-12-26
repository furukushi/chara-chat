import { getMetaMany, setMeta } from "./core";
import type { Db } from "./core";


// ------------------------------------------------------- 返信を考えるAI
//
// 全体設定で、返信生成とレビューの見直しを担うAIを全チャット・グループ共通で切り替える。
// - "claude": 分離した Claude Code プロセスが生成・見直しする。
// モデルは "sonnet"（既定）/ "opus" / "haiku" / "auto" から選べ、
// "auto" 以外は仲介が生成コマンドへ --model として渡す。"auto" は
// --model 自体を付けず、Claude Code 側の既定のモデル選択に任せる。
// - "muse"（未保存時の既定）: 返信の見張り・仲介をしている Muse（エージェント）自身が、
// getWorkItems の材料（システム/ユーザープロンプト）に従って返信文を
// 考え、completeRequest へそのまま代入する。レビューも同様に、
// getReviewWorkItems の材料に従って見直し結果を考え、completeReview へ
// そのまま代入する。エージェント側のモデルは
// 実行環境で固定されていて、アプリからは選べない（そのため muse 選択時は
// モデル欄自体を出さない）。
// - "copilot": 分離した GitHub Copilot CLI の
// 非対話実行が生成・見直しする。課金中の Copilot 枠を使い、モデルも
// 選べる（既定は "auto" で、Copilot 側の自動選択に任せる）。
// Copilot CLI にはシステムプロンプトを分離して渡す手段が無いため、
// 仲介がシステムプロンプトとユーザープロンプトを区切り付きで連結して
// 標準入力へ渡す（mediator.ts の手順文参照）。その分、キャラ設定より
// 会話履歴に引っ張られやすくなる可能性がある。利用量は月次AIクレジットを
// 消費し、小説のような長文生成は消費が重い。認証は Claude とは別に
// Copilot CLI へのログインが必要で、認証切れはログイン待ち（auth_wait）、
// クレジット枯渇・レート制限は制限待ち（rate_wait）に載せる。
// - "gemini": Gemini APIキー方式。
// 同梱アダプタ tools/gemini-generate.py が Gemini API
// （generateContent）を直接呼び、システムプロンプトは
// systemInstruction へ分離して渡す（連結しない）。モデルは
// "auto"（既定モデル gemini-3.8-flash）/ 公式価格ページで
// 確認できた現行ID / 自由入力から選べる。課金はトークン課金で、
// 無料枠は使えるモデル・上限が限られ、送信内容と返答が製品改善に
// 使われる。呼び出しは接続ヘルパー（環境変数
// CHARA_CHAT_GEMINI_HELPER_PATH、次点で env-defaults.ts の
// 宣言既定値。どちらも無ければ直接API経路）が在る環境
// ではそれを優先し、無い環境では環境変数 GEMINI_API_KEY か
// キーファイル（~/.config/chara-chat/gemini-api-key、環境変数
// CHARA_CHAT_GEMINI_API_KEY_PATH で上書き可）のキーで直接APIを
// 呼ぶ（別の環境でも同じ手順で設定できる汎用形。環境固有のキー・
// 個人情報は埋め込まない）。キーや代理トークンはコード・ログ・
// プロンプトに入れない。キー未設定・無効はログイン待ち
// （auth_wait）、一時的なレート制限は制限待ち（rate_wait）、
// クレジット不足・クォータ枯渇は再試行せずエラー（quota_exhausted）
// として止める。
// Web検索オンの item では Google 検索グラウンディングを付ける
// （直接API経路でのみ効き、ヘルパーしか無い環境では検索なし）。
// - "antigravity": 分離した Antigravity CLI（agy）の
// 非対話実行が生成・見直しする。Google AI Pro 等のサブスクリプション
// 枠を使い、APIキー課金なしで Gemini 系モデルを使える（既定は
// "auto" で、--model 自体を付けず Antigravity CLI 側の既定モデルに
// 任せる。モデル名は努力量込みのスラッグ gemini-4-neon-high 等）。
// Copilot と同じくシステムプロンプトを分離して渡す手段が無いため、
// 同梱アダプタ tools/antigravity-generate.py が区切り付きで連結して
// stream-json 入力で渡す。ツールはアダプタが --settings の deny
// ルールで無効化し（Web検索オンの時だけ read_url を許可）、
// AIクレジットの超過課金も使わせない（useG1Credits=false）。
// 利用量は契約枠（5時間ごとの回復＋週上限等）を消費し、小説の
// ような長文生成は消費が重い。認証は Antigravity CLI へのログインが
// 別途必要で、未ログイン・ログイン切れはログイン待ち（auth_wait）、
// 枠の上限は制限待ち（rate_wait）に載せる。
// - "codex": 分離した Codex CLI の
// 非対話実行（codex exec）が生成・見直しする。ChatGPT の契約枠
// （Plus 等）で GPT 系モデルを使える（既定は "auto" で、
// -m 自体を付けず Codex 側の既定モデルに任せる）。Copilot と違い
// システムプロンプトは model_instructions_file で分離して渡せる
// （Claude の --system-prompt-file と同じ形）ため、キャラ設定が
// 会話履歴に引っ張られにくい。利用量は ChatGPT の使用量枠を消費し、
// 小説のような長文生成は消費が重い。認証は Claude / Copilot とは別に
// Codex CLI へのログインが必要で、認証切れはログイン待ち（auth_wait）、
// 使用量上限・レート制限は制限待ち（rate_wait）に載せる。
// 対象は返信生成とレビューの見直し（手動・自動・再レビューの全て）に加え、
// 再生成の各段と小説の生成（作品ごとのAI指定を含む）。小説のリサーチ
// （事前・構想後とも）も、Web検索が可能なエンジンならそのエンジンで
// 検索を有効化して実行し、GitHub Copilot の時だけ仲介へ振り替える。
// 「自動」の議題作成と小説の表紙だけは対象外で、この設定にかかわらず
// 従来通り仲介エージェントが担う。
// 使ったAIは、生成の全体ログの見出しへ併記する（ensureGenerationPromptLog）。
//
// モデル名の自由入力と実行可否の赤色表示:
// モデル選択肢はコード内固定のため、新しいモデルが出ても一覧は更新
// されない。そこで Antigravity CLI / Claude / Codex CLI / Gemini /
// GitHub Copilot のモデル選択に「その他
// （モデル名を直接入力）」を足し、自由入力したモデル文字列をそのまま
// 保存して生成コマンドの --model / -m へ渡せるようにした（全体設定・
// 小説の作品別AI指定・再生成の全て）。検証は isValidModelName が正で、
// 空文字・100文字超・制御文字・空白・シェルで特別な意味を持つ文字を
// 弾く（モデル名は仲介手順文の中でコマンドへそのまま差し込まれるため、
// 英数字と . _ - / : @ + だけに限る）。既存の選択肢（自動・エイリアス・
// 確認済みモデル）はそのまま残す。
// 実行可否は privileged の checkEngineAvailability が、解決済みバイナリ
// の有無と認証情報ファイルの有無（中身は読まない）を返し、
// getGlobalSettings が engine_status として一緒に返す。未導入・
// 未ログインのエンジンは、選択されている場合だけ画面で赤色警告を出す
// （選択していないAIの警告は出さない。選択自体は禁止しない）。
// Muse は常時実行可能として扱う。ログイン切れはファイルの有無では
// 分からないため、最後の生成が auth_error だったエンジンを meta
// （auth_error_engine_<engine>）に記録し、そのエンジンで生成が成功
// したら消す（recordEngineAuthError / clearEngineAuthError）。

export const REPLY_ENGINE_KEY = "pref_reply_engine";
export const CLAUDE_MODEL_KEY = "pref_claude_model";
export const COPILOT_MODEL_KEY = "pref_copilot_model";
export const CODEX_MODEL_KEY = "pref_codex_model";
export const GEMINI_MODEL_KEY = "pref_gemini_model";
export const ANTIGRAVITY_MODEL_KEY = "pref_antigravity_model";
// 返信AIの値集合の正はこの定数群。検証（zod enum）もフォールバック判定もここを参照する。
// 並びは画面の選択肢と同じ: Muse が一番上（未保存時のデフォルト）、
// 他は表示名のアルファベット順（Antigravity CLI / Claude /
// Codex CLI / Gemini / GitHub Copilot）。
export const REPLY_ENGINES = ["muse", "antigravity", "claude", "codex", "gemini", "copilot"] as const;
export type ReplyEngine = (typeof REPLY_ENGINES)[number];
export const CLAUDE_MODEL_LABELS: Record<string, string> = { sonnet: "Sonnet", opus: "Opus", haiku: "Haiku", auto: "自動" };
// Copilot のモデル文字列は、導入済み Copilot CLI（1.0.114）の /model 一覧に
// 出た表示名から組み立て、--model へ実際に渡して生成できることを
// 全件確認したもの。利用可能モデルは契約プランや時期で
// 変わるため、選べなくなったモデルは生成時にエラーになる（その場合は
// 「自動」へ切り替える）。画面側の選択肢（display-texts.ts の
// COPILOT_MODEL_OPTIONS）と表示名を揃えること。
export const COPILOT_MODEL_LABELS: Record<string, string> = {
  auto: "自動",
  "claude-sonnet-5.5": "Claude Sonnet 5.5",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-haiku-5.5": "Claude Haiku 5.5",
  "claude-haiku-4.5": "Claude Haiku 4.5",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "mai-code-2": "MAI Code 2",
  "grok-4.7": "Grok 4.7",
  "gpt-5.3-codex": "GPT-5.3-Codex",
};

// Codex のモデル文字列は、導入済み Codex CLI（0.180.0、
// ChatGPT アカウント認証）へ -m で実際に渡して生成できることを
// 確認したものだけを載せる（既定モデル gpt-6.1-terra、
// gpt-6-astra、gpt-6.3-astra、gpt-6.1-sol。"auto" は -m 自体を付けず Codex 側の
// 既定モデルに任せる）。利用可能モデルは契約プランや時期で変わるため、
// 選べなくなったモデルは生成時にエラーになる（その場合は「自動」へ
// 切り替える）。画面側の選択肢（display-texts.ts の
// CODEX_MODEL_OPTIONS）と表示名を揃えること。
export const CODEX_MODEL_LABELS: Record<string, string> = {
  auto: "自動",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gpt-6.1-sol": "GPT-6.1 Sol",
};

// Gemini のモデル文字列は、2026-12時点で公式価格ページに記載があり、
// モデル一覧でも確認できた現行IDだけを載せる（gemini-3.5-flash-lite
// で実生成確認済み。"auto" は
// アダプタ側の既定モデル gemini-3.8-flash を使う）。利用可能モデルは
// 契約（無料枠／有料枠）や時期で変わるため、使えないモデルは生成時に
// エラーになる（その場合は「自動」へ切り替える）。画面側の選択肢
// （display-texts.ts の GEMINI_MODEL_OPTIONS）と表示名を揃えること。
export const GEMINI_MODEL_LABELS: Record<string, string> = {
  auto: "自動",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-3.6-flash": "Gemini 3.6 Flash",
  "gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-3.1-pro-preview": "Gemini 3.1 Pro Preview",
};

// Antigravity CLI のモデル文字列は、公式ドキュメントのモデル一覧
// （agy models の出力例）に載るスラッグのうち、Google AI Pro の枠で
// 使える系統（Neon / Carbon / Hydrogen / Flash）を中心に載せる。
// 努力量はスラッグ末尾（-low / -medium / -high / -xhigh）で決まる。
// "auto" は --model 自体を付けず CLI 側の既定モデルに任せる。
// 利用可能モデルは契約プランや時期で変わるため、使えないモデルは
// 生成時にエラーになる（その場合は「自動」へ切り替える）。画面側の
// 選択肢（display-texts.ts の ANTIGRAVITY_MODEL_OPTIONS）と表示名を
// 揃えること。
export const ANTIGRAVITY_MODEL_LABELS: Record<string, string> = {
  auto: "自動",
  "gemini-4-neon-high": "Gemini 4 Neon (High)",
  "gemini-4-neon-medium": "Gemini 4 Neon (Medium)",
  "gemini-4-carbon-high": "Gemini 4 Carbon (High)",
  "gemini-4-carbon-medium": "Gemini 4 Carbon (Medium)",
  "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-medium": "Gemini 4 Hydrogen (Medium)",
  "gemini-helium-high": "Gemini Helium (High)",
  "gemini-helium-medium": "Gemini Helium (Medium)",
};

/** エンジンの表示名（通知・ログ・画面で共用）。 */
export const ENGINE_LABELS: Record<ReplyEngine, string> = {
  muse: "Muse",
  antigravity: "Antigravity CLI",
  claude: "Claude",
  codex: "Codex CLI",
  gemini: "Gemini",
  copilot: "GitHub Copilot",
};

export function isReplyEngine(v: string): v is ReplyEngine {
  return (REPLY_ENGINES as readonly string[]).includes(v);
}

/** エンジン名の表示用文字列。不正値は Muse として扱う。 */
export function engineLabel(engine: string): string {
  return isReplyEngine(engine) ? ENGINE_LABELS[engine] : ENGINE_LABELS.muse;
}

/**
 * ログイン待ち・制限待ちの理由表示に使う、その保留を作ったエンジン。
 * 記録済みの fail_engine が正で、列追加前の保留行（fail_engine が空）は
 * 失敗詳細のアダプタ接頭辞（GEMINI_ / ANTIGRAVITY_）から補う。
 * どちらでも分からなければ空を返し、呼び出し側が作品指定・全体設定の
 * エンジンで補うかどうか決める。
 */
export function waitEngineOf(failEngine: string, failDetail: string): string {
  if (isReplyEngine(failEngine) && failEngine !== "muse") return failEngine;
  if (/GEMINI_(?:AUTH_ERROR|RATE_LIMITED|QUOTA_EXHAUSTED)/.test(failDetail)) return "gemini";
  if (/ANTIGRAVITY_(?:AUTH_ERROR|RATE_LIMITED)/.test(failDetail)) return "antigravity";
  return "";
}

/** そのエンジンの既定モデル。 */
export function defaultModelForEngine(engine: ReplyEngine): string {
  return engine === "copilot" || engine === "codex" || engine === "gemini" || engine === "antigravity" ? "auto" : "sonnet";
}

/** エンジンとモデルの組。model はそのエンジンで使うモデル文字列。 */
export type ReplyAiChoice = { engine: ReplyEngine; model: string };

/** 自由入力できるモデル名の最大文字数。 */
export const MODEL_NAME_MAX = 100;
/**
 * 自由入力モデル名として受け付ける形。先頭は英数字（- で始まる値は
 * 生成コマンドのオプションとして解釈されかねないため弾く）、使える
 * 文字は英数字と . _ - / : @ + だけ（制御文字・空白・シェルで特別な
 * 意味を持つ文字を含まない）。画面側の検証（engine-picker.tsx）と
 * 揃えること。
 */
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@+]*$/;

export function isValidModelName(v: string): boolean {
  return v.length >= 1 && v.length <= MODEL_NAME_MAX && MODEL_NAME_PATTERN.test(v);
}

/**
 * 小説の作品ごとのAI指定（engine / model 列）の保存用正規化。空文字は
 * 「全体設定に従う」。不正なエンジンは空文字へ、不正なモデル文字列は
 * 空文字（全体設定のそのエンジン用モデル）へ倒す。自由入力のモデル名
 * （選択肢に無い文字列）も、形が正しければそのまま保持する。
 */
export function sanitizeNovelAi(engine: string, model: string): { engine: string; model: string } {
  if (!isReplyEngine(engine)) return { engine: "", model: "" };
  return { engine, model: isValidModelName(model) ? model : "" };
}

/**
 * 保存値・外部入力の engine / model を正規化する。不正なエンジンは muse、
 * 不正なモデル文字列は既定モデルへ倒す。自由入力のモデル名（選択肢に
 * 無い文字列）も、形が正しければそのまま使う。
 */
export function normalizeReplyAi(engine: string, model: string): ReplyAiChoice {
  const e: ReplyEngine = isReplyEngine(engine) ? engine : "muse";
  const m = isValidModelName(model) ? model : defaultModelForEngine(e);
  return { engine: e, model: m };
}

/**
 * 全体設定の返信AI。model は選択中エンジンで使うモデルで、claudeModel /
 * copilotModel / codexModel / geminiModel / antigravityModel はエンジンごとの保存値（切り替えて戻しても
 * 選択が残るよう、全てを保持する。muse の時は model = claudeModel）。
 */
export type ReplyAiSettings = ReplyAiChoice & {
  // モデルは自由入力を許すため、選択肢の型ではなく文字列で保持する。
  claudeModel: string;
  copilotModel: string;
  codexModel: string;
  geminiModel: string;
  antigravityModel: string;
};

export async function readReplyAiSettings(db: Db): Promise<ReplyAiSettings> {
  const m = await getMetaMany(db, [REPLY_ENGINE_KEY, CLAUDE_MODEL_KEY, COPILOT_MODEL_KEY, CODEX_MODEL_KEY, GEMINI_MODEL_KEY, ANTIGRAVITY_MODEL_KEY]);
  const engineRaw = m.get(REPLY_ENGINE_KEY) ?? "";
  const claudeModelRaw = m.get(CLAUDE_MODEL_KEY) ?? "";
  const copilotModelRaw = m.get(COPILOT_MODEL_KEY) ?? "";
  const codexModelRaw = m.get(CODEX_MODEL_KEY) ?? "";
  const geminiModelRaw = m.get(GEMINI_MODEL_KEY) ?? "";
  const antigravityModelRaw = m.get(ANTIGRAVITY_MODEL_KEY) ?? "";
  // 既定は muse: 明示的に "antigravity" / "claude" / "copilot" / "codex" / "gemini" と保存されて
  // いる場合だけそのエンジンにし、未保存・不正値は muse として扱う
  // （保存済みの値はそのまま尊重する）。
  const engine: ReplyEngine = isReplyEngine(engineRaw) ? engineRaw : "muse";
  const claudeModel = isValidModelName(claudeModelRaw) ? claudeModelRaw : "sonnet";
  const copilotModel = isValidModelName(copilotModelRaw) ? copilotModelRaw : "auto";
  const codexModel = isValidModelName(codexModelRaw) ? codexModelRaw : "auto";
  const geminiModel = isValidModelName(geminiModelRaw) ? geminiModelRaw : "auto";
  const antigravityModel = isValidModelName(antigravityModelRaw) ? antigravityModelRaw : "auto";
  return {
    engine,
    model: engine === "copilot" ? copilotModel : engine === "codex" ? codexModel : engine === "gemini" ? geminiModel : engine === "antigravity" ? antigravityModel : claudeModel,
    claudeModel,
    copilotModel,
    codexModel,
    geminiModel,
    antigravityModel,
  };
}

/** 全体ログの見出し等に使う、使用AIの表示名（例: "Antigravity CLI / Gemini 4 Neon (High)"、"Claude / Sonnet"、"GitHub Copilot / GPT-6 Luna"、"Codex CLI / GPT-6 Astra"、"Gemini / Gemini 4 Neon"、"Muse"）。自由入力のモデル名はそのまま出す。 */
export function replyAiLabel(s: ReplyAiChoice): string {
  if (s.engine === "muse") return ENGINE_LABELS.muse;
  const labels =
    s.engine === "copilot"
      ? COPILOT_MODEL_LABELS
      : s.engine === "codex"
        ? CODEX_MODEL_LABELS
        : s.engine === "gemini"
          ? GEMINI_MODEL_LABELS
          : s.engine === "antigravity"
            ? ANTIGRAVITY_MODEL_LABELS
            : CLAUDE_MODEL_LABELS;
  return `${ENGINE_LABELS[s.engine]} / ${labels[s.model] ?? s.model}`;
}

// ------------------------------------------- ログイン切れの記録（赤色表示用）
//
// 認証情報ファイルが在ってもログインが切れている場合があるため、最後の
// 生成が auth_error だったエンジンを meta に記録し、設定画面の赤色表示
// に使う。記録は notifyAuthFailure（返信・レビュー・再生成・小説の
// auth_error 経路が共通で通る）と議題の auth_error 経路が行い、その
// エンジンで生成が成功した時に消す（complete 系）。Muse は対象外。

const AUTH_ERROR_META_PREFIX = "auth_error_engine_";
// ログイン設定済みの記録。認証情報ファイルの有無判定（privileged）が
// 実行環境の制約でファイルを見つけられない場合でも、実際にログイン
// 設定と動作確認を済ませたエンジンへ未ログイン警告を出し続けない
// ための記録。Muse がログイン設定後に markEngineLoginVerified で
// 記録し、そのエンジンで生成が成功した時にも記録する。ログインが
// 切れれば auth_error の記録が優先され、再ログイン警告に切り替わる。
const LOGIN_VERIFIED_META_PREFIX = "login_verified_engine_";

/** engine 未指定時は全体設定のエンジンを使う（claude 決め打ちにしない）。 */
async function resolveAuthEngine(db: Db, engine: string | undefined): Promise<ReplyEngine | null> {
  const e = engine ?? (await readReplyAiSettings(db)).engine;
  return isReplyEngine(e) && e !== "muse" ? e : null;
}

/** auth_error が起きたエンジンを記録する（muse・不正値は無視）。 */
export async function recordEngineAuthError(db: Db, engine: string | undefined): Promise<void> {
  const e = await resolveAuthEngine(db, engine);
  if (!e) return;
  await setMeta(db, `${AUTH_ERROR_META_PREFIX}${e}`, "1");
}

/** そのエンジンで生成が成功したらログイン切れの記録を消す。
 *  成功はログインが効いている証拠でもあるため、ログイン設定済みの
 *  記録も付ける。 */
export async function clearEngineAuthError(db: Db, engine: string | undefined): Promise<void> {
  const e = await resolveAuthEngine(db, engine);
  if (!e) return;
  await setMeta(db, `${AUTH_ERROR_META_PREFIX}${e}`, "");
  await setMeta(db, `${LOGIN_VERIFIED_META_PREFIX}${e}`, "1");
}

/** Muse がログイン設定と動作確認を済ませたエンジンを記録する
 *  （verified=false で記録を消す）。記録時はログイン切れの記録も消す。 */
export async function recordEngineLoginVerified(
  db: Db,
  engine: string,
  verified: boolean,
): Promise<void> {
  const e = await resolveAuthEngine(db, engine);
  if (!e) return;
  await setMeta(db, `${LOGIN_VERIFIED_META_PREFIX}${e}`, verified ? "1" : "");
  if (verified) await setMeta(db, `${AUTH_ERROR_META_PREFIX}${e}`, "");
}

/** エンジンごとのログイン設定済み記録。 */
export async function readEngineLoginVerified(
  db: Db,
): Promise<{ claude: boolean; copilot: boolean; codex: boolean; gemini: boolean; antigravity: boolean }> {
  const m = await getMetaMany(db, [
    `${LOGIN_VERIFIED_META_PREFIX}claude`,
    `${LOGIN_VERIFIED_META_PREFIX}copilot`,
    `${LOGIN_VERIFIED_META_PREFIX}codex`,
    `${LOGIN_VERIFIED_META_PREFIX}gemini`,
    `${LOGIN_VERIFIED_META_PREFIX}antigravity`,
  ]);
  return {
    claude: m.get(`${LOGIN_VERIFIED_META_PREFIX}claude`) === "1",
    copilot: m.get(`${LOGIN_VERIFIED_META_PREFIX}copilot`) === "1",
    codex: m.get(`${LOGIN_VERIFIED_META_PREFIX}codex`) === "1",
    gemini: m.get(`${LOGIN_VERIFIED_META_PREFIX}gemini`) === "1",
    antigravity: m.get(`${LOGIN_VERIFIED_META_PREFIX}antigravity`) === "1",
  };
}

/**
 * 全体設定（返信・レビュー）の生成成功時に呼ぶ。生成に使ったエンジンは
 * 行に保存されていないため、現在の全体設定のエンジンの記録を消す
 * （生成中に設定を切り替えた場合は消去先がずれることがあるが、次回の
 * 成功で正しく消える）。
 */
export async function clearGlobalEngineAuthError(db: Db): Promise<void> {
  const ai = await readReplyAiSettings(db);
  await clearEngineAuthError(db, ai.engine);
}

/** エンジンごとのログイン切れ記録（true = 最後の生成が auth_error）。 */
export async function readEngineAuthErrors(
  db: Db,
): Promise<{ claude: boolean; copilot: boolean; codex: boolean; gemini: boolean; antigravity: boolean }> {
  const m = await getMetaMany(db, [
    `${AUTH_ERROR_META_PREFIX}claude`,
    `${AUTH_ERROR_META_PREFIX}copilot`,
    `${AUTH_ERROR_META_PREFIX}codex`,
    `${AUTH_ERROR_META_PREFIX}gemini`,
    `${AUTH_ERROR_META_PREFIX}antigravity`,
  ]);
  return {
    claude: m.get(`${AUTH_ERROR_META_PREFIX}claude`) === "1",
    copilot: m.get(`${AUTH_ERROR_META_PREFIX}copilot`) === "1",
    codex: m.get(`${AUTH_ERROR_META_PREFIX}codex`) === "1",
    gemini: m.get(`${AUTH_ERROR_META_PREFIX}gemini`) === "1",
    antigravity: m.get(`${AUTH_ERROR_META_PREFIX}antigravity`) === "1",
  };
}
