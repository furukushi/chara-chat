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
// privileged 側からホーム配下が見えない環境では、実体を自Space内
// （voices/・tools/irodori-cpu 等。.gitignore 対象）へ置き、そのパスを
// ここへ宣言する。声を追加・更新したら実体を置き直し、宣言へも足すこと。
export const DEFAULT_VOICE_DIR = "";
export const DEFAULT_IRODORI_BIN = "";
// モデル実体（.gguf）のパスも宣言できる。privileged 側のサンプル合成は
// モデルキャッシュを見られないことがあり、モデル名指定だと取得待ちで
// 実行予算を超えるため、その場合は実体パスを宣言してアダプタへ渡す。
export const DEFAULT_IRODORI_MODEL = "";

// その環境で既に用意されている声の宣言。setupDeclaredVoices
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
