// 環境固有の既定値（差し替え可能なもの）。
//
// 連携先（アバター総合管理）のスペース slug の既定値。既定は空文字
// （連携先なし）で、連携する環境では環境変数
// CHARA_CHAT_AVATAR_MANAGER_SLUG で連携先の slug を指定する
// （解決は privileged.ts の resolveMediatorPaths）。取り込む Muse は
// FOR-MUSE.md の環境変数の方針に従い、実在するアバター管理Spaceを
// 特定できた場合に設定する。環境変数を設定する仕組みが無い環境では、
// ここへ slug を書いてよい（環境内だけに保持し、公開リポジトリへは
// 戻さない）。空の間は連携先が
// 無い扱いになり、可否判定は false（画面ではグレーアウト、サーバ側
// でも連携の開始を拒否する既存の仕組みが効く）。仲介手順文の組み立て
// （mediator.ts）とホスト側の解決（privileged.ts）の両方から参照する
// ため、ここに1つだけ置く。
export const DEFAULT_AVATAR_MANAGER_SLUG = "";

// Antigravity CLI（agy）バイナリの宣言既定値。
//
// privileged 側の実行環境からは ~/.local/bin/agy が見えないことが
// あるため、取り込む Muse が導入とバージョン確認を済ませた上で
// ここへ宣言した場合は、その宣言自体を導入済みの根拠とする
// （privileged.ts の checkEngineAvailability。ログイン済みかどうかは
// 別で、認証情報ファイルかログイン設定済み記録で判定する）。
// 既定は空文字（宣言なし）で、その場合は環境変数
// CHARA_CHAT_ANTIGRAVITY_BIN → ~/.local/bin/agy → PATH の順で探す。
// 環境変数を設定する仕組みが無い環境では、ここへ書いてよい
// （環境内だけに保持し、公開リポジトリへは戻さない）。
export const DEFAULT_ANTIGRAVITY_BIN = "";

// Gemini 接続ヘルパーの宣言既定値。
//
// APIキーを接続側で代理交換するヘルパーを使う環境では、取り込む
// Muse が実在と生成を確認した上でここへそのパスを宣言する
// （privileged.ts の resolvePaths が環境変数
// CHARA_CHAT_GEMINI_HELPER_PATH の次に使う。privileged 側から
// ヘルパーが見えない場合も、宣言自体を認証情報ありの根拠とする）。
// 既定は空文字（宣言なし＝環境変数キー・キーファイルによる直接API
// 経路）。環境固有のパスのため、公開リポジトリへは戻さない。
export const DEFAULT_GEMINI_HELPER_PATH = "";

// 音声生成ツール（irodori-cpu）の宣言既定値。
//
// privileged 側の実行環境からは、ホーム配下の導入先
// （~/.local/bin/irodori-cpu）や声フォルダ（~/workspace/irodori-voice
// 等）が見えないことがある。その場合、実在確認だけで判定すると、
// 実際に導入・合成確認済みの環境でも「音声生成ツールが必要です」と
// 誤判定し、声ファイルも「声ファイルがありません」になる。
// アバター管理 slug と同じく、取り込む Muse が実在と合成を
// 確認した上でここへ宣言した場合は、その宣言自体を利用可の根拠と
// する（privileged.ts の resolveVoicePaths）。
//
// 既定は空文字（宣言なし）で、その場合は従来通り環境変数
// （CHARA_CHAT_VOICE_DIR / CHARA_CHAT_IRODORI_BIN）と実在確認で
// 判定する。環境変数を設定する仕組みが無い環境では、ここへ書いて
// よい（環境内だけに保持し、公開リポジトリへは戻さない）。
// privileged 側からホーム配下が見えない環境でサンプル合成まで通す
// 場合は、自Space内の .gitignore 対象フォルダ（voices/、tools/irodori-cpu、
// models/ 等）へ実体を配置し、そのパスを宣言する。宣言パスが
// 自Space内（~/workspace/ts-spaces/<slug>/ 配下）を指す場合は、
// 解決時に現在の slug とホームで組み立て直す
// （declaredSpacePathForSlug）ため、slug やホームが変わっても追随する。
// 声フォルダを slug とは別の固定フォルダ（ts-spaces 配下の別名
// フォルダ等）へ置く環境では、宣言が現在の slug へ組み立て直されて
// しまうため、下の DEFAULT_VOICE_DIR_FIXED を true にして固定パス
// 宣言として扱う（resolveDeclaredVoiceDir）。その場合、声フォルダが
// privileged 側から見えないことがあるため、自Space内 voices/ へも
// 同じ声ファイルをコピーして揃える（サンプル合成と未登録ファイルの
// 発見は自Space内コピーで受ける。表示・仲介生成の正本は宣言側）。
export const DEFAULT_VOICE_DIR = "";
// 声フォルダ宣言を固定パスとして扱うか。true の環境では、宣言が
// ~/workspace/ts-spaces/<別名>/ 配下を指していても現在の slug へ
// 組み立て直さず、宣言通りの場所を使う（slug とは別の固定フォルダへ
// 声を置く環境用）。既定は false（自Space内を指す宣言は現在の slug・
// ホームで組み立て直す従来動作）。
export const DEFAULT_VOICE_DIR_FIXED = false;
export const DEFAULT_IRODORI_BIN = "";
// privileged 側のサンプル合成はモデルキャッシュ（~/.cache）を見られない
// ことがあるため、モデル名指定で取得待ちタイムアウトになる環境では
// モデル実体（.gguf）のパスをここへ宣言してアダプタへ渡す。
export const DEFAULT_IRODORI_MODEL = "";

/**
 * 宣言パスが自Space内（.../workspace/ts-spaces/<slug>/ 配下）を指す
 * 場合に、現在の slug とホームで組み立て直す。宣言は環境ごとに
 * 書かれる絶対パスだが、Space の slug 変更や別環境への複製で
 * slug・ホーム部分だけが古くなっても、実体（voices/ 等）が
 * 自Space内にある限り追随させるため。自Space内を指さない宣言
 * （外部フォルダ等）と空文字はそのまま返す。
 * slug には仲介手順文用のプレースホルダ "{{self_slug}}" も渡せる
 * （mediator.ts のフォールバック値。home は "~" を渡す）。
 */
export function declaredSpacePathForSlug(
  declared: string,
  slug: string | undefined,
  home: string,
): string {
  const value = declared.trim();
  if (!value || !slug) return value;
  const m = value.match(/\/workspace\/ts-spaces\/[a-z0-9][a-z0-9-]*(\/.*)?$/);
  if (!m) return value;
  return `${home}/workspace/ts-spaces/${slug}${m[1] ?? ""}`;
}

/**
 * 声フォルダ宣言の解決。fixed（DEFAULT_VOICE_DIR_FIXED）が true の
 * 環境では宣言をそのまま使う（slug とは別の固定フォルダへ声を置く
 * 場合。ts-spaces 配下の別名フォルダでも現在の slug へ組み立て
 * 直さない）。false の環境では従来通り declaredSpacePathForSlug で
 * 現在の slug・ホームへ追随させる。
 */
export function resolveDeclaredVoiceDir(
  declared: string,
  fixed: boolean,
  slug: string | undefined,
  home: string,
): string {
  if (fixed) return declared.trim();
  return declaredSpacePathForSlug(declared, slug, home);
}

// この環境で既に用意されている声の宣言。setupDeclaredVoices
// アクションが、未登録の分だけを登録簿へ登録し、音声読み上げを
// 有効化する（登録済みの声は上書きしない）。privileged 側から
// 声フォルダが見えない環境では未登録ファイル一覧に出ないため、
// 画面からの登録の代わりにこの宣言を使う。
// 既定は空（宣言なし）。表示名・説明は環境固有のため、公開
// リポジトリへは戻さない。
export interface DeclaredVoice {
  id: string;
  displayName: string;
  fileName: string;
  caption: string;
  commaPauseMs: number;
  periodPauseMs: number;
}

export const DEFAULT_DECLARED_VOICES: DeclaredVoice[] = [];
