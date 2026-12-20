// 環境固有の既定値（差し替え可能なもの）。
//
// 連携先（アバター総合管理）のスペース slug の既定値。既定は空文字
// （連携先なし）で、連携する環境では環境変数
// CHARA_CHAT_AVATAR_MANAGER_SLUG で連携先の slug を指定する
// （解決は privileged.ts の resolveMediatorPaths）。空の間は連携先が
// 無い扱いになり、可否判定は false（画面ではグレーアウト、サーバ側
// でも連携の開始を拒否する既存の仕組みが効く）。仲介手順文の組み立て
// （mediator.ts）とホスト側の解決（privileged.ts）の両方から参照する
// ため、ここに1つだけ置く。
export const DEFAULT_AVATAR_MANAGER_SLUG = "";
