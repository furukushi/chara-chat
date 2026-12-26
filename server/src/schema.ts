// キャラクターチャット — データモデル
//
// categories: キャラのカテゴリ分類。1キャラに複数カテゴリを設定できる。
// character_categories: キャラとカテゴリの多対多の中間テーブル。
// characters: 取り込んだキャラクター。設定本文を保持し、「関係・呼び方」
// （relation_text）はアバター管理互換の保持用に分離して残す（生成・表示には使わない）。
// messages: 1対1の会話ログ。seq はキャラごとの単調増加連番（カウンタは characters.next_seq）。
// groups / group_members / group_messages: グループチャットと掛け合いログ。
// reply_requests: 合図（返信リクエスト）の状態機械。pending/processing/done/failed/cancelled。
// meta: 仲介キックの抑制など単一行の設定。

import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// ------------------------------------------------------- 共通カラム定義
//
// 複数テーブルで完全に同一の定義を持つカラムは、定義のずれを防ぐため
// ファクトリへ寄せる。カラムオブジェクト自体はテーブル間で共有できない
// （drizzle のビルダーはテーブルごとに独立させる必要がある）ため、
// 呼び出しごとに新しいビルダーを返す関数にする。生成されるスキーマは不変。

const nextSeqCol = () => integer("next_seq").notNull().default(1);
const lastReadSeqCol = () => integer("last_read_seq").notNull().default(0);
const useHistoryCol = () => integer("use_history").notNull().default(1);
// お気に入り: 1 の時、そのチャット（1対1は characters 行そのもの、
// グループは groups 行）はお気に入り。一覧のセルの右上に⭐️が付き、並び替えでは
// 非お気に入りより常に前に並ぶ（お気に入り同士の中では既存の並び順に従う）。
// characters / groups で共用する。
const isFavoriteCol = () => integer("is_favorite").notNull().default(0);
// フレーバー（旧「背景情報」の置き換え）: フレーバーツールの出力テキストを
// そのまま貼った文字列の配列を JSON 文字列で保持する。複数指定でき、生成時は
// 全件が絶対のルールとしてプロンプトへ含まれる。characters / groups /
// schedules（新規チャット型のみ意味を持つ）で共用する。
const flavorsCol = () => text("flavors").notNull().default("[]");
const historyBoundarySeqCol = () => integer("history_boundary_seq").notNull().default(0);
const currentSegmentNoCol = () => integer("current_segment_no").notNull().default(1);
// Web検索: 1 の時、そのチャット／グループの返信生成で、
// 生成するAIが必要に応じてWeb検索して調べられる。既定は 0（従来通り
// 検索なし）。検索は返信が遅くなり使用量枠も余分に消費するため、
// チャット／グループごとに利用者が明示的にオンにする。characters /
// groups / schedules（新規チャット型のみ意味を持つ）で共用する。
const webSearchEnabledCol = () => integer("web_search_enabled").notNull().default(0);
// 音声読み上げ:
// voice_mode はチャット／グループ毎の音声モード。inherit = 全体に従う
// （既定。「デフォルトの音声設定」オフ／手動／自動に従う）/ off /
// manual / auto。characters / groups で共用する。
const voiceModeCol = () =>
  text("voice_mode", { enum: ["inherit", "off", "manual", "auto"] })
    .notNull()
    .default("inherit");
// 括弧内の動作描写の読み上げ上書き（同上）: null = 全体に従う
// （既定は読まない）/ read = 読む / skip = 読まない。
const voiceActionDescCol = () =>
  text("voice_action_desc", { enum: ["read", "skip"] });
const autoTopicEnabledCol = () => integer("auto_topic_enabled").notNull().default(0);
const autoTopicCountCol = () => integer("auto_topic_count").notNull().default(0);
// 関係ない話題の頻度: 「自動」の議題生成で、会話の流れと
// 無関係な議題を出す頻度。none = 出さない / sometimes = 時々（従来の
// 約2割と同等）/ often = 多め / always = 常に無関係な議題にする。
// 既定は sometimes（従来の挙動）。characters / groups で共用する。
const autoTopicUnrelatedCol = () =>
  text("auto_topic_unrelated", { enum: ["none", "sometimes", "often", "always"] })
    .notNull()
    .default("sometimes");
// リクエスト: 「自動」で生成する文章について、どういう物を
// 生成してほしいかを自由文で指定する。空は指定なし。characters / groups /
// schedules で共用する（schedules は議題を自動投稿する時の上書き用）。
const autoTopicRequestCol = () => text("auto_topic_request").notNull().default("");
const noHistoryCol = () => integer("no_history").notNull().default(0);
// 大声の発言: キャラクターが大声で叫ぶ短い発言に付く印。
// 生成出力ではセリフ先頭の「【大声】」マーカーで示され、取り込み時に
// マーカーを取り除いてこのフラグへ移す。表示側は、このフラグが付いていて
// 本文が10文字以内の発言だけを太字・大きめで表示する。利用者の発言と
// ナレーションには付かない。messages / group_messages で共用する。
const isLoudCol = () => integer("is_loud").notNull().default(0);
const segmentNoCol = () => integer("segment_no").notNull().default(1);
const failReasonCol = () => text("fail_reason").notNull().default("");
const failDetailCol = () => text("fail_detail").notNull().default("");
const kickCountCol = () => integer("kick_count").notNull().default(0);
const lastKickAtCol = () => integer("last_kick_at", { mode: "timestamp_ms" });
const startedAtCol = () => integer("started_at", { mode: "timestamp_ms" });
const finishedAtCol = () => integer("finished_at", { mode: "timestamp_ms" });
const createdAtCol = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date());


export const characters = sqliteTable("characters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  displayName: text("display_name").notNull(),
  settingsText: text("settings_text").notNull(),
  relationText: text("relation_text").notNull().default(""),
  sourceJson: text("source_json").notNull().default(""),
  sourceProfileId: text("source_profile_id"),
  // 差分取り込み: 取り込み時点における取り込み元プロファイルの updated_at
  // （ISO文字列）。次回取り込み時に元側の updated_at と突き合わせ、新しい
  // 場合だけ再取り込みする。null は未記録（この仕組みより前の取り込み分）で、
  // 「変更あり」として一度だけ取り込み直し、その際に記録される。
  sourceUpdatedAt: text("source_updated_at"),
  imageBlobKey: text("image_blob_key"),
  // 画像の sha256: 現在の画像バイト列の
  // ハッシュ（16進64字）。画像を保存する全経路（取り込み・
  // updateCharacterImage・分割転送 commit）で記録する。分割転送の
  // beginImageUpload はこの値と送り手のハッシュを照合し、未記録の既存
  // キャラは照合時に現在の画像 blob から計算して記録する。画像が無い
  // キャラや、この仕組みより前の取り込み分は null。
  imageSha256: text("image_sha256"),
  themeColor: text("theme_color").notNull().default(""),
  nextSeq: nextSeqCol(),
  // 未読管理: 利用者がこの会話を最後に開いた時点で
  // 既読になった最大 seq。seq がこれより大きいキャラ発言が未読。
  lastReadSeq: lastReadSeqCol(),
  // 履歴の使用設定: 1 = 生成の文脈に過去の履歴を含める（従来通り）、
  // 0 = 一切含めない。グループにも同じ3カラムがある。
  useHistory: useHistoryCol(),
  // フレーバー: このキャラとの1対1チャットで指定されたフレーバー一式
  // （JSON配列文字列）。生成時は全件が絶対のルールとして含まれる。
  flavors: flavorsCol(),
  // 履歴の境界: 「使わない」へ切り替えた時点の最大 seq。
  // 「使う」の時でも、参照できるのは seq がこれより大きい発言だけ。
  // 「使う」へ戻しても境界は動かず、再度「使わない」にした時だけ更新される。
  historyBoundarySeq: historyBoundarySeqCol(),
  // 区間: 現在の区間番号。チャット作成時は 1 で、
  // 「使わない」へ切り替えるたびと、履歴を使わずに生成が完了するたびに
  // +1 され新しい区間が始まる（履歴オフのまま続けて生成しても、回ごとに
  // 区切りの帯が出る。「使う」へ戻しても区間は分かれない）。
  // 各発言は segment_no に所属区間を保持する。
  currentSegmentNo: currentSegmentNoCol(),
  // 旧カテゴリ分類: 単一カテゴリ時代のカラム。
  // 正は character_categories 側になった。読み側の旧カラムフォールバックと
  // 書き側の先頭カテゴリ同期は廃止済み（実データの一致を検証した上で停止）。
  // このカラムは移行元として値を保持するだけで、読み書きは一切されない。
  // 旧カラムの扱いは schedules.use_history と統一し、どちらも「スキーマ定義に
  // 残して保持のみ」とする。
  categoryId: integer("category_id"),
  // 自動議題: 会話が一区切りして
  // 入力待ちのまま30分動きが無い時、ランダムな議題を自動投稿する設定
  // （既定オフ）と、利用者の発言が無いまま自動投稿した連続回数
  // （上限3回で停止し、利用者が発言すると0に戻る）。
  autoTopicEnabled: autoTopicEnabledCol(),
  autoTopicCount: autoTopicCountCol(),
  // 関係ない話題の頻度: 「自動設定」でチャットごとに保存する。
  autoTopicUnrelated: autoTopicUnrelatedCol(),
  // リクエスト: 「自動設定」でチャットごとに保存する自由文。
  autoTopicRequest: autoTopicRequestCol(),
  // 【廃止・未使用】自動レビュー: 旧・キャラごとの ON/OFF。削除は
  // 別計画。自動レビューの詳細は reviews.review_kind = "auto" の行を参照。
  // このテーブルでしか使わないため、共通ファクトリへは寄せずここへ直接書く。
  autoReview: integer("auto_review").notNull().default(0),
  // レビューモードの保持: チャット画面のレビューモード ON/OFF を
  // チャットごとに保持する。一度 ON にしたら、利用者が OFF にするまで ON の
  // まま（画面を離れて戻っても維持される）。レビューモードは再生成・バッチ
  // 削除などの表示条件に使う。groups にも同じカラムが
  // あるため、共通ファクトリへは寄せず両テーブルへ同じ定義を直接書く。
  reviewMode: integer("review_mode").notNull().default(0),
  // お気に入り: このキャラとの1対1チャットのお気に入り印。
  isFavorite: isFavoriteCol(),
  // Web検索: このキャラとの1対1チャットの返信生成で
  // Web検索を許可するか。既定オフ。
  webSearchEnabled: webSearchEnabledCol(),
  // 音声読み上げ: このキャラとの1対1チャットの音声
  // モード（既定 inherit）と、括弧内の動作描写の読み上げ上書き。
  voiceMode: voiceModeCol(),
  voiceActionDesc: voiceActionDescCol(),
  // 自分の声: このチャットで自分で打った
  // テキストを読み上げる声の個別指定。null = 全体設定の自分の声に
  // 従う、"" = 個別設定だが声未設定（読まない）、それ以外は声のID。
  // 全体設定で自分の声がONの時だけ効く。groups にも同じカラムがある。
  selfVoiceId: text("self_voice_id"),
  // キャラの声設定（同上）: JSON文字列。設定JSON（source_json）には
  // 入れない（レビュー全文置換・再取り込みで消えず、共有JSONに環境
  // 依存の声参照を混ぜないため）。形は voice.ts の VoiceProfile。
  // 空文字は未設定。
  voiceProfileJson: text("voice_profile_json").notNull().default(""),
  createdAt: createdAtCol(),
  // 設定の更新日時: 設定（プロファイルJSON）が最後に変わった時刻。
  // 「設定を編集する」の概要に登録日時の下へ表示し、個人タブの
  // 「更新順」の判定に使う。更新するのは設定適用の共通経路
  // （reviews.ts の applyProfileToCharacter: 手修正・レビュー承認・
  // 取り消し・再取り込み・自動作成の上書き）だけで、表示名変更・
  // 画像・カテゴリ・お気に入り・音声などの設定外の変更では動かさない。
  // 新規キャラは作成時刻（既定値）。この列より前の既存キャラは
  // マイグレーションで登録日時（適用済みレビューが新しければその
  // 時刻）を初期値として埋める。
  settingsUpdatedAt: integer("settings_updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const categories = sqliteTable("categories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  // 階層化: 親カテゴリのID。null は最上位。深さは無制限。
  // 自分自身や自分の子孫を親にすることはできない（循環防止、サーバ側で検証）。
  parentId: integer("parent_id"),
  createdAt: createdAtCol(),
});

// キャラとカテゴリの多対多: 1キャラが複数カテゴリに属せる。
// カテゴリA・B両方に登録されたキャラは、Aで絞り込んでもBで絞り込んでも現れる。
export const characterCategories = sqliteTable(
  "character_categories",
  {
    characterId: integer("character_id").notNull(),
    categoryId: integer("category_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.characterId, t.categoryId] })],
);

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  characterId: integer("character_id").notNull(),
  speaker: text("speaker", { enum: ["user", "character"] }).notNull(),
  body: text("body").notNull(),
  // 「自動」の議題の投稿（旧称: 自動議題）: 1 の発言は
  // 「自動」の議題として表示する。
  // speaker は "user" のままなので、返信生成の対象判定は従来どおり。
  // topic_source は議題の出所: "news"（時事ネタ）/ "interest"（キャラの
  // 興味）/ "muse"（Muse上での出来事）/ "context"（会話の流れ）/
  // "profile"（プロフィール由来）/ "season"（季節・今日は何の日）/
  // "hypothetical"（もしも・二択）/ "contrast"（キャラ同士の対比）。
  // 通常発言は ""。
  isTopic: integer("is_topic").notNull().default(0),
  topicSource: text("topic_source").notNull().default(""),
  // 大声の発言: キャラの発言（speaker="character"）だけに付く。
  isLoud: isLoudCol(),
  seq: integer("seq").notNull(),
  requestId: integer("request_id"),
  // 区切り線: 履歴を使わずに生成された返信は 1。その発言の
  // 直前に区切り線（その区間で最初に生成された掛け合いの生成日つき）を表示する。
  // 生成バッチの先頭発言だけに付き、後から設定を変えても変わらない。
  noHistory: noHistoryCol(),
  // 区間: この発言が属する区間番号（characters.current_segment_no
  // の発言時点の値）。将来の区間ごとの表示・非表示切り替えのために保持する。
  // 例外: 履歴なし生成のきっかけになった利用者発言は、生成の保存時に返信と
  // 同じ区間へ付け替える（区切りはその発言の前に置かれる）。
  segmentNo: segmentNoCol(),
  createdAt: createdAtCol(),
}, (t) => [
  // 一覧の逐次表示・未読集計はキャラ単位で発言を読むため、キャラ＋seq の
  // 索引でそのキャラ分だけに絞れるようにする。
  index("messages_character_seq_idx").on(t.characterId, t.seq),
]);

export const groups = sqliteTable("groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  status: text("status", { enum: ["active", "dissolved"] })
    .notNull()
    .default("active"),
  nextSeq: nextSeqCol(),
  // 未読管理: characters.last_read_seq と同じ意味。
  lastReadSeq: lastReadSeqCol(),
  // なりきり: 利用者がなりきる参加キャラのID。未設定は null。
  roleplayCharacterId: integer("roleplay_character_id"),
  // 「なりきりキャラの台詞」設定:
  // 1 = 「AIも演じる」（AIが返信し、なりきりキャラの台詞もAIが書いて続ける）、
  // 0 = 「自分だけが演じる」（AIは他のキャラだけで返信し、なりきりキャラの
  // 台詞は書かない）。どちらの値でも、利用者が発言したらAIは返信する。
  // 旧値の対応: 旧「会話を続ける」(1) → 「AIも演じる」、旧「入力を待つ」(0)
  // → 「自分だけが演じる」。値そのものは従来通りで、そのまま引き継がれる。
  roleplayContinue: integer("roleplay_continue").notNull().default(0),
  // 旧ゲスト許可。列は過去データ保持と
  // 旧DB互換のため残すが、読み書きはしない（常に0。移行で0へ戻す）。
  allowGuests: integer("allow_guests").notNull().default(0),
  // モブ: 1 の時、生成で名前のない一般の人々が場面に応じて会話に
  // 混じることがある。混じらないこともある。既定は 0。
  allowMobs: integer("allow_mobs").notNull().default(0),
  // 自動議題: characters 側と同じ意味。既定オフ、
  // 連続自動投稿は上限3回で停止し、利用者が発言すると0に戻る。
  autoTopicEnabled: autoTopicEnabledCol(),
  autoTopicCount: autoTopicCountCol(),
  // 関係ない話題の頻度: characters 側と同じ意味。
  autoTopicUnrelated: autoTopicUnrelatedCol(),
  // リクエスト: characters 側と同じ意味。
  autoTopicRequest: autoTopicRequestCol(),
  // ナレーション: 1 の時、生成で会話の背景説明・場面転換・
  // 時間経過の説明（ナレーション）が入ることがある。誰かの台詞ではなく、
  // 次の会話までに起きた事をただ記載する。既定は 0（従来通り入れない）。
  allowNarration: integer("allow_narration").notNull().default(0),
  // Web検索: 1 の時、このグループの返信生成で生成するAIが
  // 必要に応じてWeb検索して調べられる。既定は 0（従来通り検索なし）。
  webSearchEnabled: webSearchEnabledCol(),
  // 名前おまかせ: 1 の時、返信が生成されるたびに、その掛け合いの内容を
  // 要約したタイトルがグループ名として代入され直す。作成時とグループ設定
  // （名前変更シート）で切り替える。既定は 0（従来通り名前は固定）。
  autoTitle: integer("auto_title").notNull().default(0),
  // レビューモードの保持: characters.review_mode と同じ意味。
  // グループごとに保持し、ON のまま画面を離れて戻っても維持される。
  reviewMode: integer("review_mode").notNull().default(0),
  // お気に入り: characters.is_favorite と同じ意味。
  isFavorite: isFavoriteCol(),
  // 友好度: グループ全体の雰囲気レベル 1〜5（整数）。
  // 1=殺伐（ギスギス）〜3=ふつう（既定・従来どおり）〜5=和気あいあい。
  // 生成時は、各メンバーの実効レベル（メンバー別上書き ?? この全体値）に
  // 応じた雰囲気の指示をシステムプロンプトへ含める。1対1チャットには
  // 対応する設定は無く、影響しない。
  friendlinessLevel: integer("friendliness_level").notNull().default(3),
  // トーン: グループ全体のシリアス⇔コメディレベル 1〜5（整数）。
  // 1=シリアス〜3=ふつう（既定・従来どおり）〜5=コメディ。友好度とは完全に
  // 独立した第2のゲージで、片方を変えてももう片方には影響しない。生成時は、
  // 各メンバーの実効レベル（メンバー別上書き ?? この全体値）に応じた運びの
  // 指示を、友好度とは別のセクションとしてシステムプロンプトへ含める。
  // 1対1チャットには対応する設定は無く、影響しない。
  toneLevel: integer("tone_level").notNull().default(3),
  // 自分も会話に入る: なりきり設定シートで設定する参加方法。
  // self_join = 1 の間（なりきりキャラ未選択の時だけ有効。なりきりが優先）、
  // 利用者の発言は話題・指示ではなく会話の参加者の発言として扱われ、生成
  // プロンプトでも参加者として提示される。self_name は参加者としての名前
  // （空は名前なしの参加者で、キャラが名前で呼ぶことはしない）。
  // pending_choices は直近の生成で提示された「次の返事の候補」
  // （JSON配列文字列、最大2件）で、利用者が何か送信した時点で消去され、
  // 次の生成で新しい候補に置き換わる。選択肢が効くのは手動送信の返信生成
  // だけで、スケジュールや「自動」の自動生成では生成されない。
  // self_continuation は旧「自分の続きの返事をAIが考える」のカラム。機能は撤去済みで、この
  // カラムは移行時点の値を保持するだけで読み書きは一切されない
  // （characters.category_id と同じ扱い）。
  selfJoin: integer("self_join").notNull().default(0),
  selfName: text("self_name").notNull().default(""),
  // あなたの設定: 自参加時の利用者自身の短い設定（1行）。
  // 名前と同じくグループごとに保持し、生成プロンプトでは参加者の情報として
  // 名前と一緒に提示され、キャラクターの返事に影響する。空は設定なし。
  selfProfile: text("self_profile").notNull().default(""),
  selfContinuation: integer("self_continuation").notNull().default(0),
  pendingChoices: text("pending_choices").notNull().default("[]"),
  // 旧「背景情報」: フレーバー化に伴い、値は
  // フレーバー化の移行で flavors の1件目へ移行済み。このカラムは移行時点の値を保持する
  // だけで、読み書きは一切されない（characters.category_id と同じ扱い）。
  backgroundText: text("background_text").notNull().default(""),
  // フレーバー: このグループで指定されたフレーバー一式（JSON配列文字列）。
  // 生成（通常・自動の両方）では全件が絶対のルールとして含まれる。
  flavors: flavorsCol(),
  // 履歴の使用設定・境界・区間: characters と同じ意味。
  useHistory: useHistoryCol(),
  historyBoundarySeq: historyBoundarySeqCol(),
  currentSegmentNo: currentSegmentNoCol(),
  // 音声読み上げ: 音声モード
  // （既定 inherit）と、モブ・ナレーション・動作描写の読み上げ上書き
  // （null = 全体に従う / read / skip。「読まない」では手動ボタンも
  // 出さない）。voice_overrides_json はモブの声割当の明示上書き
  // （表示名 → voice_id のJSONオブジェクト）、voice_reading_json は
  // グループ単位の読み辞書（表記 → よみ）。
  voiceMode: voiceModeCol(),
  mobVoice: text("mob_voice", { enum: ["read", "skip"] }),
  narrationVoice: text("narration_voice", { enum: ["read", "skip"] }),
  voiceActionDesc: voiceActionDescCol(),
  // 自分の声の個別指定。意味は characters の
  // self_voice_id と同じ（null = 全体に従う、"" = 個別だが未設定）。
  selfVoiceId: text("self_voice_id"),
  voiceOverridesJson: text("voice_overrides_json").notNull().default("{}"),
  voiceReadingJson: text("voice_reading_json").notNull().default("{}"),
  createdAt: createdAtCol(),
});

export const groupMembers = sqliteTable("group_members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  groupId: integer("group_id").notNull(),
  characterId: integer("character_id").notNull(),
  // 友好度のメンバー別上書き: 1〜5、または null（未設定）。
  // 未設定ならグループ全体の friendliness_level に従う。実効レベルは
  // friendliness_override ?? groups.friendliness_level で決まる。
  friendlinessOverride: integer("friendliness_override"),
  // トーンのメンバー別上書き: 1〜5、または null（未設定）。
  // 未設定ならグループ全体の tone_level に従う。実効レベルは
  // tone_override ?? groups.tone_level で決まる。友好度の上書きとは独立。
  toneOverride: integer("tone_override"),
});

export const groupMessages = sqliteTable("group_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  groupId: integer("group_id").notNull(),
  // kind="narration": ナレーション。発言者（キャラ）を持たず
  // character_id は null、speaker_name は空。表示は吹き出しではなく中央揃えの
  // システムメッセージ形式。未読・新着の扱いは character と同じ。
  kind: text("kind", { enum: ["user", "character", "raw", "narration"] }).notNull(),
  characterId: integer("character_id"),
  // 過去のゲスト発言のアイコン表示用。過去発言では登録キャラのIDを持ち、表示側は
  // そのキャラの画像・テーマカラーでアバターを出す。キャラ削除時は
  // null へ切り離し、名前だけを残す。
  guestCharacterId: integer("guest_character_id"),
  speakerName: text("speaker_name").notNull().default(""),
  body: text("body").notNull(),
  seq: integer("seq").notNull(),
  requestId: integer("request_id"),
  // なりきり発言: kind="character" でも利用者本人が書いた発言は 1。
  // AI生成の発言と区別して色を変えて表示するために使う。
  userAuthored: integer("user_authored").notNull().default(0),
  // AIが書いた利用者の続き発言: 旧「自分の続きの返事を
  // AIが考える」機能が ON の生成で、AIが利用者の
  // 発言の続きとして書いた行は kind="user" のまま、この印を 1 にして
  // 保存していた。機能の廃止後は新規に付くことは無いが、過去に保存された
  // 行のために印と判定側の除外（未返信判定・返信対象の収集から外す）は
  // 残す。表示は利用者自身の発言と同一。
  aiAuthored: integer("ai_authored").notNull().default(0),
  // 「自動」の議題の投稿: 1 の発言は「自動」の議題として表示する。
  // kind は "user" のままなので、掛け合い生成の対象判定は従来どおり。
  // topic_source の意味は messages 側と同じ。通常の話題・指示は ""。
  isTopic: integer("is_topic").notNull().default(0),
  topicSource: text("topic_source").notNull().default(""),
  // 大声の発言: messages 側と同じ意味。kind="character" の
  // 発言だけに付く（利用者の発言・ナレーションには付かない）。
  isLoud: isLoudCol(),
  // 区切り線と区間: messages と同じ意味（履歴なし生成の
  // きっかけになった利用者発言の区間付け替えを含む）。no_history は
  // 履歴を使わずに生成された掛け合いの先頭の発言だけ 1。
  noHistory: noHistoryCol(),
  segmentNo: segmentNoCol(),
  splitStatus: text("split_status", { enum: ["normal", "abnormal"] })
    .notNull()
    .default("normal"),
  createdAt: createdAtCol(),
}, (t) => [
  // messages 側と同じ理由で、グループ単位の読み取りを絞れるようにする。
  index("group_messages_group_seq_idx").on(t.groupId, t.seq),
]);

export const replyRequests = sqliteTable("reply_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  targetKind: text("target_kind", { enum: ["chat", "group"] }).notNull(),
  targetId: integer("target_id").notNull(),
  uptoSeq: integer("upto_seq").notNull(),
  // 発生源: manual = 利用者の発言への通常返信、
  // auto = スケジューリングの自動生成。auto は送信取り消し・戻し下書きの
  // 対象外で、生成の優先順位は manual の後（getWorkItems の並びで末尾）。
  origin: text("origin", { enum: ["manual", "auto"] }).notNull().default("manual"),
  // auto の時、発火したスケジュールのID（schedules.id）。成功時に
  // schedules.last_group_id の更新や自動生成ログの記録に使う。
  scheduleId: integer("schedule_id"),
  // 履歴なし生成: getWorkItems が材料を組み立てた時点で、
  // その生成が過去の履歴を含まない場合は 1 を記録する。completeRequest は
  // これを見て、保存する発言群の先頭に区切り線の印（no_history）を付ける。
  noHistory: noHistoryCol(),
  // auth_wait: 生成AI（Antigravity CLI / Claude / Codex CLI /
  // Gemini / GitHub Copilot）のログイン切れ・APIキー未設定や無効
  // （auth_error）で保留中の状態。失敗として確定せず、再ログイン・
  // キー設定後に自動で再開する。保留の開始
  // 時刻は finished_at へ記録する（記録用。修正で再開は
  // 経過時間によらず signalAll のたびに行うため、判定には使わない）。
  // rate_wait: 生成AIの使用量上限（rate_limited）で保留中の
  // 状態。auth_wait と同じく失敗として確定せず、失敗の詳細から求めた
  // リセット時刻（再開予定時刻）を過ぎたら自動で再開する（rate-limit.ts）。
  status: text("status", {
    enum: ["pending", "processing", "done", "failed", "cancelled", "auth_wait", "rate_wait"],
  })
    .notNull()
    .default("pending"),
  failReason: failReasonCol(),
  // 失敗の詳細: 理由コードだけでは
  // 原因を追えないため、生成コマンドの終了コードやエラー出力の末尾などを
  // 仲介が failRequest の detail で渡し、ここへ原文のまま残す。サーバ側で
  // 確定した失敗（タイムアウト等）も、その経緯をここへ書く。
  failDetail: failDetailCol(),
  // pending 放置の見張り: pending のまま開始されない
  // リクエストは、見張りが仲介を叩き直した回数と最終の叩き直し時刻を
  // ここに記録し、上限まで叩き直しても始まらなければ failed に確定する。
  kickCount: kickCountCol(),
  lastKickAt: lastKickAtCol(),
  // 生成後の推敲: 全体設定「生成後に推敲する」が
  // ON の時、生成結果はまず polish_draft へ預かり、リクエストは pending へ
  // 戻る。getWorkItems が推敲用の item（polish=true）を出し、同じ生成
  // エンジンで推敲した最終文が completeRequest で書き戻されて初めて
  // 保存・通知・音声自動生成へ進む。polish_draft が null でない間は
  // 「推敲待ち／推敲中」。polish_title は生成時に仲介が渡した
  // 「名前おまかせ」のタイトルで、推敲後の保存でも使うため一緒に預かる。
  // polish_skipped は推敲自体が失敗・タイムアウトした時に立ち、次の
  // getWorkItems で原文（polish_draft）のまま完了させる印（生成全体は
  // 失敗させない）。polish_skip_reason はその理由（全体ログ用）。
  polishDraft: text("polish_draft"),
  polishTitle: text("polish_title").notNull().default(""),
  polishSkipped: integer("polish_skipped").notNull().default(0),
  polishSkipReason: text("polish_skip_reason").notNull().default(""),
  // 音声自動生成の仕事を作る直前の印: 返信本文の保存と同時に立て、
  // createAutoVoiceJobsForReply の完了（失敗して仕事を作れなかった
  // 場合を含む）で下ろす。自動再生ONの端末では、この印が立っている
  // 間も音声生成中として本文と一覧プレビューを伏せるため、本文だけが
  // 先に見える隙間を作らない。処理が途中で止まって印が残った場合は、
  // finished_at から一定時間で保留対象から外す（voice.ts）。
  voiceAutoPending: integer("voice_auto_pending").notNull().default(0),
  createdAt: createdAtCol(),
  startedAt: startedAtCol(),
  finishedAt: finishedAtCol(),
}, (t) => [
  // 一覧のリクエスト状態は対象（種類＋ID）単位で最新・有効なものを引く。
  index("reply_requests_target_idx").on(t.targetKind, t.targetId, t.id),
]);

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull().default(""),
});

// レビュー: 特定のキャラ発言への指摘。状態は
// pending / processing / awaiting_approval（承認待ち）/ done（承認して
// 適用済み）/ no_change（変更なし）/ rejected（却下）/ failed。
// message_body は発言が削除されても履歴が読めるよう登録時の複写を保持する。
// 設定全体レビュー（概要確認画面から登録）: target_kind = "settings" で、
// 特定の発言を持たないため message_id は null、message_body は空、
// target_id はキャラクター自身のID。見直し以降の流れは通常レビューと同一。
export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  characterId: integer("character_id").notNull(),
  // 種別: manual = 利用者が登録した手動レビュー（従来通り）、
  // auto = 自動レビュー（返信生成の前に、その回に送られた利用者の
  // メッセージだけを材料として自動登録されていたもの。過去の記録は履歴として残る）。見直し・差分記録・
  // 承認待ち・適用・取り消しの流れは全種別で同一。
  // rereview = 再レビュー: 終了したレビューの結果が意図通りで
  // 無かった時に、そのレビューを親として登録される。材料は親レビューの
  // レスポンス・改訂の意図・変更内容・対象の発言だけで、その他のチャット
  // 履歴は渡さない。親は parent_review_id で指す。
  // tidy = 指示書に沿って整理: キャラ設定の指示書
  // （settings-guide.ts）に沿って全欄の整理（削除・移動・圧縮・重複排除・
  // 関係の一元化）を行う見直し。対象は設定全体（target_kind = "settings"）。
  // 結果は他のレビューと同じく自動適用せず、status = "awaiting_approval"
  // （承認待ち）で止め、利用者が差分と改訂の意図を確認して承認した時に
  // 初めて適用する（approveReview。却下は rejected）。
  // 差分が無ければ通常レビューと同じく no_change で終わる。
  reviewKind: text("review_kind", { enum: ["manual", "auto", "rereview", "tidy", "auto_create"] }).notNull().default("manual"),
  // 再レビューの親レビュー（review_kind = "rereview" の時だけ意味を持つ）:
  // 元になったレビューのID。見直しの材料（レスポンス・意図・変更内容）は
  // 親レビューとその改訂行から組み立て時に引く。
  parentReviewId: integer("parent_review_id"),
  // target_kind: chat / group = その会話の発言、settings = 設定全体、
  // novel = 完成した小説作品からのレビュー（target_id は作品ID、
  // message_id は null、message_body は作品タイトルの複写）。
  // DB側に CHECK 制約は無く、値集合はこの enum が正。
  targetKind: text("target_kind", { enum: ["chat", "group", "settings", "novel"] }).notNull(),
  targetId: integer("target_id").notNull(),
  messageId: integer("message_id"),
  messageBody: text("message_body").notNull(),
  feedback: text("feedback").notNull(),
  // グッド／バッドの区別: 手動レビュー（review_kind = "manual"、
  // 発言対象のもの）で、送信前に利用者が選んだ評価。"good" = 良かった
  // （理由は feedback へ任意で入り、設定の見直しは行わず status = "good" で
  // 即完了する記録専用レビュー）、"bad" = 従来の改善点の指摘（見直しを行う）。
  // 設定全体レビュー・自動レビュー・再レビューと、この仕組みより前の手動
  // レビューでは ""（区別なし）。良かった点と悪い点の集計はこのカラムで行う。
  verdict: text("verdict", { enum: ["", "good", "bad"] }).notNull().default(""),
  // 自動レビューの紐付けと材料（review_kind = "auto" の時だけ意味を持つ）:
  // request_id はその回の生成リクエスト（reply_requests.id）。「リクエスト＋
  // キャラ」の組み合わせは一意（DB の部分ユニーク索引でも保証）で、二重適用
  // を防ぐ。batch_text はその回に送られた利用者のメッセージを発言形式で
  // 複写したもので、見直しの材料と履歴表示に使う（元の発言が後から消えても
  // 材料が残るよう、登録時点の複写を保持する）。
  requestId: integer("request_id"),
  batchText: text("batch_text").notNull().default(""),
  // 自動レビューの生記録（review_kind = "auto" の時だけ意味を持つ）:
  // prompt_text は見直しAIへ実際に送ったプロンプト全文。生成ログと同じ
  // 「--- システムプロンプト --- / --- ユーザープロンプト ---」の形式で、
  // getReviewWorkItems が材料を組み立てた時点でサーバ側が保存する（仲介が
  // 転送する経路では巨大なプロンプトが落ちることがあるため、生成ログの
  // プロンプト記録と同じ考え方）。response_text は返ってきたレスポンス
  // 全文（completeReview が受け取った出力の原文。意図の分離・JSON検証の
  // 前の姿で、検証失敗時も残る）。表示では「送った内容」と「レスポンス」
  // の2つに分けて見せる（全体ログの生成記録と同じ分け方）。
  // 手動レビュー・設定全体レビューでは常に空。
  promptText: text("prompt_text").notNull().default(""),
  responseText: text("response_text").notNull().default(""),
  // 改訂の意図: 見直し生成が修正後JSONとあわせて出力した「何を狙って、
  // どこをどう変えたか」の説明。completeReview が生成出力から分離して
  // ここへ保存し、レビュー履歴で差分・生データと並べて表示する。
  // 変更なし（no_change）の場合も、変更しなかった理由として残る。
  // この機能より前のレビューや、意図が出力されなかった場合は空。
  intent: text("intent").notNull().default(""),
  // JSON形式の自動修正: 見直し結果が形式違反だった時、その
  // 出力と違反理由を {output, error} のJSON文字列で保持し、レビューを
  // pending へ戻して修正指示を1回だけ自動実行する。空なら未実行。
  // 修正後も形式違反なら従来通り failed に確定する。ログイン待ち・
  // 制限待ちの間も保持され、再開後は修正指示から続ける。
  jsonFixJson: text("json_fix_json").notNull().default(""),
  // auth_wait: reply_requests と同じログイン切れ保留。
  // rate_wait: reply_requests と同じ使用量上限の制限待ち。
  // cancelled: キュー画面から利用者が取りやめた状態。
  // good: グッド評価の記録専用レビューの完了状態。登録時点で
  // この状態になり、見直し処理の対象にはならない（pending を経由しない）。
  // awaiting_approval / rejected: レビュー結果の承認待ち／
  // 却下。差分があった見直しは種別（手動・設定全体・再レビュー・小説・
  // 指示書整理）によらず承認待ちになる。承認待ちの間、結果は
  // setting_revisions に記録済みだが設定へは未適用。承認で done、
  // 却下で rejected になる。グッドレビューは見直しが無いため対象外。
  status: text("status", {
    enum: ["pending", "processing", "done", "no_change", "failed", "auth_wait", "rate_wait", "cancelled", "good", "awaiting_approval", "rejected"],
  })
    .notNull()
    .default("pending"),
  failReason: failReasonCol(),
  // 失敗の詳細と pending 放置の見張り: reply_requests 側と同じ意味。
  failDetail: failDetailCol(),
  kickCount: kickCountCol(),
  lastKickAt: lastKickAtCol(),
  // 対象が破棄済み（再生成の選び直しで続きが破棄された時）: そのレビューの
  // 対象発言が破棄された場合に 1 を付けて残す（記録自体は削除しない）。
  orphaned: integer("orphaned").notNull().default(0),
  createdAt: createdAtCol(),
  startedAt: startedAtCol(),
  finishedAt: finishedAtCol(),
});

// 設定改訂: レビュー見直しの結果の記録（承認待ちの間も
// ここに保持され、承認で適用される）。変更前JSONを保持し、
// 取り消し（reverted_at）でその改訂の変更前JSONへ戻せる。diff は
// [{ path, before, after }] のJSON文字列（値は表示用に文字列化済みの場合がある）。
export const settingRevisions = sqliteTable("setting_revisions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  characterId: integer("character_id").notNull(),
  reviewId: integer("review_id").notNull(),
  beforeJson: text("before_json").notNull(),
  afterJson: text("after_json").notNull(),
  diff: text("diff").notNull().default("[]"),
  createdAt: createdAtCol(),
  revertedAt: integer("reverted_at", { mode: "timestamp_ms" }),
});

// スケジューリング: 自動生成のスケジュール。複数作成でき、
// それぞれ名前を持つ。対象は既存グループ（target_type="existing"、そのグループの
// 設定を参照して会話を生成・更新する）か、毎回新規チャット（target_type="new"、
// カテゴリからランダム抽選してグループを作成する）。
// weekdays / times / category_ids は JSON 文字列で保持する
// （weekdays: 0=日曜〜6=土曜の配列、times: "HH:MM" の配列）。
// last_fired_slot は JST の "YYYY-MM-DD HH:MM" で、発火・スキップ確定と同時に
// 記録して二重発火と同一スロットの重複スキップログを防ぐ。
// last_group_id は新規チャット型で前回生成したグループ（履歴参照用）。
export const schedules = sqliteTable("schedules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  enabled: integer("enabled").notNull().default(1),
  frequency: text("frequency", { enum: ["daily", "weekly"] }).notNull().default("daily"),
  weekdays: text("weekdays").notNull().default("[]"),
  times: text("times").notNull().default("[]"),
  targetType: text("target_type", { enum: ["existing", "new"] }).notNull().default("existing"),
  targetGroupId: integer("target_group_id"),
  categoryIds: text("category_ids").notNull().default("[]"),
  minMembers: integer("min_members").notNull().default(2),
  maxMembers: integer("max_members").notNull().default(4),
  // 旧ゲスト許可（機能削除済み）。列だけ残し読み書きしない（常に0）。
  allowGuests: integer("allow_guests").notNull().default(0),
  allowMobs: integer("allow_mobs").notNull().default(0),
  // ナレーション: 新規チャット型でのみ意味を持ち、作成される
  // グループの allow_narration へ引き継ぐ。既存グループ型はグループ側の設定に従う。
  allowNarration: integer("allow_narration").notNull().default(0),
  // Web検索: 新規チャット型でのみ意味を持ち、作成される
  // グループの web_search_enabled へ引き継ぐ。既存グループ型はグループ側の
  // 設定に従う。既定は 0（検索なし）。
  webSearchEnabled: webSearchEnabledCol(),
  // 友好度: 新規チャット型でのみ意味を持ち、作成される
  // グループの friendliness_level へ引き継ぐ全体レベル（1〜5）。既定は 3
  // （ふつう）で、既存スケジュールも 3 のまま（従来どおり）。既存グループ型は
  // グループ側の設定に従うため使わない。メンバー別上書きはスケジュール側では
  // 決まらないため持たない。
  friendlinessLevel: integer("friendliness_level").notNull().default(3),
  // トーン: 新規チャット型でのみ意味を持ち、作成される
  // グループの tone_level へ引き継ぐ全体レベル（1〜5）。既定は 3（ふつう）で、
  // 既存スケジュールも 3 のまま（従来どおり）。友好度の全体レベルとは独立。
  // 既存グループ型はグループ側の設定に従うため使わない。メンバー別上書きは
  // スケジュール側では決まらないため持たない。
  toneLevel: integer("tone_level").notNull().default(3),
  // ゲージのランダム設定: 新規チャット型でのみ意味を持つ。
  // 1 の時、そのゲージは「ランダム」という設定自体を保持し、発火して
  // グループを作るたびに 1〜5 を振り直す（friendliness_level / tone_level の
  // 固定値は保持されるが、ランダム有効中は使われない。ランダムを解除した
  // 時に戻る固定値として残す）。既定は 0（従来どおり固定値）で、既存
  // スケジュールは全て 0 のまま影響を受けない。グループ側にはランダム設定は
  // 保存しない（グループ作成時は作成時点で振って具体値を保存する）。
  friendlinessRandom: integer("friendliness_random").notNull().default(0),
  toneRandom: integer("tone_random").notNull().default(0),
  // 冒頭に議題を自動投稿: 1 の時、発火時は
  // 通常の冒頭生成（origin=auto の返信リクエスト作成）の代わりに、「自動」
  // ボタンと同じ議題の処理（kickTopic）を行い、議題の投稿から掛け合いを
  // 始める。既存グループ型・新規チャット型のどちらにも効く。既定は 0
  // （従来通り通常の冒頭生成）。
  autoTopicStart: integer("auto_topic_start").notNull().default(0),
  // 議題の自動投稿用の自動化設定: auto_topic_start が 1 の時、
  // そのスケジュールが議題を生成する時に使う頻度とリクエスト。スケジュール
  // ごとに保存し、対象チャット／グループ側の設定より優先する。
  autoTopicUnrelated: autoTopicUnrelatedCol(),
  autoTopicRequest: autoTopicRequestCol(),
  // use_history カラムは DB
  // （スケジュール・全体ログ追加の移行で作成）に存在し、移行時点の値を保持するだけで読み書きは
  // 一切されない。旧カラムの扱いは characters.category_id と統一し、どちらも
  // 「スキーマ定義に残して保持のみ」とする。
  useHistory: integer("use_history").notNull().default(0),
  // 旧「背景情報」: フレーバー化に伴いフレーバー化の移行で flavors へ移行済み。
  // groups.background_text と同じく、保持するだけで読み書きはされない。
  backgroundText: text("background_text").notNull().default(""),
  // フレーバー一式（JSON配列文字列）: 新規チャット型でのみ意味を持ち、
  // 作成されるグループへそのまま引き継ぐ（スケジュール側が正、逆流はしない）。
  flavors: flavorsCol(),
  lastFiredSlot: text("last_fired_slot"),
  lastGroupId: integer("last_group_id"),
  createdAt: createdAtCol(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 全体ログ: 利用者の送信・生成のプロンプトと生レスポンス・
// レビュー・キャラ設定変更・自動生成の記録。保持は全種別合算で最新500件
// （挿入時に超過分を古い順に削除する）。一覧は見出しのみを返し、本文は
// 開閉時に個別取得する。
export const appLogs = sqliteTable("app_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["user_send", "generation", "regeneration", "review", "settings", "auto", "import", "novel"] }).notNull(),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  relatedType: text("related_type"),
  relatedId: integer("related_id"),
  createdAt: createdAtCol(),
});

// 画像取得の失敗記録: 取り込み時にキャラ
// 画像を取得できなかった場合に、1キャラ1件（character_id は UNIQUE）で
// 理由つきで記録する。新しい試行で上書きするが、stage2_notes（二段目の
// 対応メモ。reportImageFetchFailure が追記する）は保持する。画像の
// 付け直しが成功した時点でそのキャラの行は削除（解消）する。
// reason はコードで持つ: challenge / http_status / timeout /
// blocked_internal / too_large / invalid_image / no_fetchable_url。
export const imageFetchFailures = sqliteTable("image_fetch_failures", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  characterId: integer("character_id").notNull().unique(),
  sourceProfileId: text("source_profile_id"),
  url: text("url").notNull().default(""),
  reason: text("reason").notNull().default(""),
  detail: text("detail").notNull().default(""),
  stage2Notes: text("stage2_notes").notNull().default(""),
  // 1 の時、利用者が取り込み待ちの承認で画像の差し替えまで認めたのに
  // 取得できなかった記録。既に画像があるキャラでも二段目の付け直し
  // （分割転送を含む）で上書きしてよい。0 の記録は、画像が無いキャラの
  // 付け直し用（既存画像があるキャラの古い記録は付け直し対象にしない）。
  imageReplaceApproved: integer("image_replace_approved").notNull().default(0),
  createdAt: createdAtCol(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 取り込み待ち: アバター管理からの一括取り込み（と手動のJSON取り込み）で、
// 既存キャラに差分があった時に、変更をまだ適用せず保持する行（1キャラ1件）。
// 一覧上に「取り込み待ちのキャラがn人います」と通知し、承認ウィンドウで
// 差分（diff_json、レビュー承認と同じ {path, before, after} 形式）を見て
// 1人ごとに承認・却下する。承認で profile_json を適用し（画像も差し替える）、
// 却下では設定を変えず、同じ版を再表示しないよう取り込み元の版
// （source_profile_id / source_updated_at）だけをキャラ側へ記録する。
// 画像は差分判定時に取得できれば blob へ控え（image_blob_key /
// image_sha256）、承認時にそのまま差し替える。取得できなかった場合は
// image_url / image_base64（thumb_base64 等の受け口）から承認時に再取得する。
export const pendingImportUpdates = sqliteTable("pending_import_updates", {
  baseHash: text("base_hash"),
  id: integer("id").primaryKey({ autoIncrement: true }),
  characterId: integer("character_id").notNull().unique(),
  sourceProfileId: text("source_profile_id"),
  sourceUpdatedAt: text("source_updated_at"),
  profileJson: text("profile_json").notNull(),
  diffJson: text("diff_json").notNull().default("[]"),
  imageUrl: text("image_url").notNull().default(""),
  imageBase64: text("image_base64").notNull().default(""),
  imageBlobKey: text("image_blob_key"),
  imageSha256: text("image_sha256"),
  batchId: text("batch_id"),
  createdAt: createdAtCol(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 検証つき分割転送のステージング: 大きな
// 画像を base64 文字列のチャンク列で受け取るための中継行。chunks は
// {index: data} の JSON 文字列。expires_at は作成から24時間で、
// begin / status / commit の呼び出し時に期限切れ行を掃除する。
// commit が全体の sha256 照合と画像検証を通した場合だけ、キャラの
// 画像を原子的に差し替える。
export const imageUploads = sqliteTable("image_uploads", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  characterId: integer("character_id").notNull(),
  totalChars: integer("total_chars").notNull(),
  totalSha256: text("total_sha256").notNull(),
  chunkCount: integer("chunk_count").notNull(),
  mime: text("mime").notNull().default(""),
  chunks: text("chunks").notNull().default("{}"),
  createdAt: createdAtCol(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

// 文脈スナップショット: 元の生成のプロンプト組み立て時に
// 捕捉した、文脈の凍結材料。snapshot_json はシステム／ユーザープロンプト全文、
// 設定ブロック（キャラID・設定本文・関係本文）、履歴に使った発言（IDと本文）、
// 今回の対象発言、フレーバー、参加キャラID一覧、生成モード情報（自参加・
// なりきり・モブ／ナレーション許可・Web検索ON/OFF、自動生成かどうか。
// 旧スナップショットにはゲスト許可・ゲスト候補も残る）、使用AI、
// 基準時刻を JSON で保持する。再生成ではこの材料から、設定だけを現在のものへ
// 差し替えたプロンプトを組み直す。request_id ごとに1件（組み立て直しのたびに
// 最新へ上書きする）。
export const contextSnapshots = sqliteTable("context_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  requestId: integer("request_id").notNull().unique(),
  targetKind: text("target_kind", { enum: ["chat", "group"] }).notNull(),
  targetId: integer("target_id").notNull(),
  snapshotJson: text("snapshot_json").notNull().default(""),
  snapshotHash: text("snapshot_hash").notNull().default(""),
  createdAt: createdAtCol(),
});

// 再生成の記録: 生成バッチ（reply_requests）ごとの
// 候補列。seq_no = 0 が元の生成（1回目）で、1以降が再生成の各段。
// session_id は「生成」ボタン1押下分をまとめる識別子（連番0は空）。
// settings_json はキャラごとの設定スナップショット（全文・ハッシュ・出どころ
// （current = 現在の設定 / frozen = 凍結側の設定））の JSON 配列。
// context_source は文脈の出どころ（snapshot = 文脈スナップショット /
// log = 全体ログからの復元）。non_isolated は engine = muse の時に 1
// （Muse は自身の文脈を持ったまま生成するため分離されていない印）。
// parsed_json は解析後の発言列（kind / character_id / speaker_name / body /
// is_loud の JSON 配列）、choices_json は解析された選択肢（自参加用）。
// adopted は現在そのバッチとして採用されている候補の印。orphaned は、
// 選び直しで対象バッチより後の続きが破棄された時に、その範囲のバッチの
// 候補へ付ける「対象が破棄済み」の印（記録自体は削除しない）。
// request_id は ID 値のみで参照し、CASCADE は付けない。
export const regenerations = sqliteTable("regenerations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  requestId: integer("request_id").notNull(),
  targetKind: text("target_kind", { enum: ["chat", "group"] }).notNull(),
  targetId: integer("target_id").notNull(),
  sessionId: text("session_id").notNull().default(""),
  seqNo: integer("seq_no").notNull().default(0),
  engine: text("engine").notNull().default(""),
  model: text("model").notNull().default(""),
  modelLabel: text("model_label").notNull().default(""),
  nonIsolated: integer("non_isolated").notNull().default(0),
  // Web検索: 元の生成の文脈スナップショットに凍結された
  // Web検索ON/OFFを、そのまま引き継ぐ（再生成でも同じ条件で生成する）。
  // スナップショットが無い既存バッチ（ログ復元）は 0。
  webSearch: integer("web_search").notNull().default(0),
  settingsJson: text("settings_json").notNull().default("[]"),
  settingsHash: text("settings_hash").notNull().default(""),
  contextSnapshotId: integer("context_snapshot_id"),
  contextHash: text("context_hash").notNull().default(""),
  contextSource: text("context_source").notNull().default(""),
  promptText: text("prompt_text").notNull().default(""),
  systemPrompt: text("system_prompt").notNull().default(""),
  userPrompt: text("user_prompt").notNull().default(""),
  rawResponse: text("raw_response").notNull().default(""),
  parsedJson: text("parsed_json").notNull().default("[]"),
  choicesJson: text("choices_json").notNull().default("[]"),
  // auth_wait / cancelled: reply_requests と同じログイン切れ
  // 保留と、キュー画面からの取りやめ。
  // rate_wait: reply_requests と同じ使用量上限の制限待ち。
  status: text("status", { enum: ["pending", "processing", "done", "failed", "auth_wait", "rate_wait", "cancelled"] })
    .notNull()
    .default("pending"),
  error: text("error").notNull().default(""),
  genParams: text("gen_params").notNull().default(""),
  templateHash: text("template_hash").notNull().default(""),
  adopted: integer("adopted").notNull().default(0),
  adoptedAt: integer("adopted_at", { mode: "timestamp_ms" }),
  orphaned: integer("orphaned").notNull().default(0),
  startedAt: startedAtCol(),
  finishedAt: finishedAtCol(),
  createdAt: createdAtCol(),
});

// 破棄記録: 選び直しの適用で破棄した「続き」の発言を、
// 削除前に JSON 化して残す記録。適用した再生成候補（regeneration_id）と
// 対象バッチ（request_id）、破棄した発言数・バッチ数をあわせて保持する。
export const discardRecords = sqliteTable("discard_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  targetKind: text("target_kind", { enum: ["chat", "group"] }).notNull(),
  targetId: integer("target_id").notNull(),
  requestId: integer("request_id").notNull(),
  regenerationId: integer("regeneration_id").notNull(),
  discardedJson: text("discarded_json").notNull().default(""),
  messageCount: integer("message_count").notNull().default(0),
  batchCount: integer("batch_count").notNull().default(0),
  createdAt: createdAtCol(),
});

// ------------------------------------------------------- 小説機能
//
// 作品（novels）を中心に、構想の版（novel_plans）・登場キャラ（novel_plan_characters）・
// 構想レビュー（novel_plan_reviews）・章（novel_chapters）・シーン（novel_scenes）・
// 作品メモの版（novel_memos）・推敲履歴（novel_polish_records）・破棄記録
// （novel_discards）・生成条件スナップショット（novel_snapshots）・生成キュー
// （novel_work_items）を持つ。生成は既存の仲介（Muse エージェント＋分離
// Claude Code）へ novel_work_items 経由で載せ、チャット返信より低優先度で処理する。
// 表紙画像の生成（kind = "cover"）も同じキューに載せる: 仲介エージェント
// 自身が画像生成ツールで表紙を作り、completeNovelCover で書き戻す
// （分離Claude Codeは画像を作れないため、リサーチと同じく仲介自身が担う）。
// 作品の状態: planning（構想中）/ researching（リサーチ中）/ reviewing（レビュー中）/
// waiting（執筆待ち）/ writing（執筆中）/ paused（一時停止）/ polishing（推敲中）/
// done（完成）。失敗は状態にせず、novels の fail_* と needs_attention で表す。
export const novels = sqliteTable("novels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull().default(""),
  // タイトルを利用者が書き直したか（1 の時、構想の再生成では上書きしない）。
  titleEdited: integer("title_edited").notNull().default(0),
  status: text("status", {
    enum: ["planning", "researching", "reviewing", "waiting", "writing", "paused", "polishing", "done"],
  })
    .notNull()
    .default("planning"),
  // 一時停止前の状態（再開時の復帰先）。paused の時だけ意味を持つ。
  pausedFrom: text("paused_from").notNull().default(""),
  lengthTier: text("length_tier", { enum: ["scene", "short", "medium", "long"] }).notNull().default("short"),
  // 自由な文字数指定（併用可・上限なし）。null は段階の目安に従う。
  targetChars: integer("target_chars"),
  theme: text("theme").notNull().default(""),
  seed: text("seed").notNull().default(""),
  stylePreset: text("style_preset").notNull().default("objective"),
  // 作成時の視点指定（初版の構想へ渡す）。視点キャラは名前で保持する。
  viewpointName: text("viewpoint_name").notNull().default(""),
  viewpointPerson: text("viewpoint_person", { enum: ["first", "third"] }).notNull().default("third"),
  skipReview: integer("skip_review").notNull().default(0),
  skipPolish: integer("skip_polish").notNull().default(0),
  // 一度でも構想を確定したか（自動確定は初回のみ、の判定）。
  everConfirmed: integer("ever_confirmed").notNull().default(0),
  // 自動確定を無効化したか（版の復帰・「構想に戻す」を経た作品は自動確定しない）。
  autoConfirmDisabled: integer("auto_confirm_disabled").notNull().default(0),
  // 作品ごとのAI指定。"" は全体設定に従う。
  engine: text("engine").notNull().default(""),
  model: text("model").notNull().default(""),
  // 生成間隔: immediate = 都度生成 / minutes = 時間単位（interval_minutes）/
  // weekly = 曜日・時刻指定（weekly_weekdays は 0=日曜〜6=土曜の JSON 配列、
  // weekly_time は "HH:MM" JST）。シーン級は一括生成のため間隔を持たない。
  intervalKind: text("interval_kind", { enum: ["immediate", "minutes", "weekly"] }).notNull().default("immediate"),
  intervalMinutes: integer("interval_minutes"),
  weeklyWeekdays: text("weekly_weekdays").notNull().default("[]"),
  weeklyTime: text("weekly_time").notNull().default(""),
  nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
  currentPlanId: integer("current_plan_id"),
  confirmedPlanId: integer("confirmed_plan_id"),
  // 作品メモの確定前／確定後の分離: 構想確定の時点で、その
  // 時点の最新メモ版番号をここへ記録して「確定前メモ」として凍結する
  // （その版の行は以後上書きしない）。同時に全内容をコピーした次の版を
  // 「確定後メモ」とし、確定後の参照・書き換えは全て最新版（確定後メモ）
  // に対して行う。null は未凍結（確定前は単一のメモとして扱う）。
  // 0 は「確定時点でメモが無かった」ことを表す（確定前メモは空）。
  // 「構想に戻す」では確定後メモの版を削除し、この値を null へ戻す。
  frozenMemoVersion: integer("frozen_memo_version"),
  // 執筆用資料（作品メモの要約）。material_memo_version は生成元のメモ版番号。
  materialText: text("material_text").notNull().default(""),
  materialMemoVersion: integer("material_memo_version").notNull().default(0),
  // 文体見本（P2 文体アンカー）: 利用者が用意した文章を
  // シーン生成プロンプトにだけ「文体の手本」として渡す（先頭1,200字まで）。
  // 要約・構想・推敲のプロンプトには入れない。空欄が既定。
  styleDesign: text("style_design").notNull().default(""),
  styleSample: text("style_sample").notNull().default(""),
  // 完成時に生成する紹介文（本の帯・裏表紙のような売り文句を兼ねた
  // あらすじ）。完成の直後に紹介文生成の仕事（kind = "blurb"）で作り、
  // 完成済みで未生成の作品は generateBlurb で後から作れる。未生成は ""。
  blurb: text("blurb").notNull().default(""),
  // 表紙画像の実体（ctx.blobs）のキー。未設定は null。利用者が自分の
  // 画像をアップロードして設定するか、生成の仕事（kind = "cover"）で
  // 仲介が生成して設定する。一覧では Kindle のライブラリのように
  // 縦長（2:3）の表紙として並べる。
  coverBlobKey: text("cover_blob_key"),
  // 表紙の縮小版（360×540 JPEG）の実体キー。一覧と作品ページの表示は
  // こちらを使い、原寸（生成表紙は数MBになる）は保存・書き出しの時だけ
  // 読む（小説タブ高速化）。縮小版は画面側が原寸を読み込んだ
  // 時に作って setNovelCoverThumb で登録する（サーバに画像縮小の手段が
  // 無いため）。表紙を差し替えたら null に戻し、作り直させる。
  coverThumbBlobKey: text("cover_thumb_blob_key"),
  // 推敲の進み具合: polish_stage = "" / overall / style / fix / done。
  // polish_data は JSON（overall の章別進捗・問題点一覧・修正待ちシーン列）。
  polishStage: text("polish_stage").notNull().default(""),
  polishData: text("polish_data").notNull().default("{}"),
  // 失敗の記録（工程・対象・理由）。成功した時点で消す。
  failStage: text("fail_stage").notNull().default(""),
  failTarget: text("fail_target").notNull().default(""),
  failReason: failReasonCol(),
  failDetail: failDetailCol(),
  // 手動待ち（要対応）の印。自動再試行が予定されている間は 0 で、
  // 作品一覧・作品画面では fail_* と合わせて「再試行待ち／要対応」を出す。
  needsAttention: integer("needs_attention").notNull().default(0),
  isFavorite: isFavoriteCol(),
  lastViewedAt: integer("last_viewed_at", { mode: "timestamp_ms" }),
  // 最後に本文ページで開いた章の番号。作品ページの本文欄に
  // 「最後に読んだ章」を出すために、本文ページを開くたびに記録する。
  // 章の無い作品（シーン級など）や未読の作品は null。
  lastReadChapterNo: integer("last_read_chapter_no"),
  // 最後に本文ページを開いた時刻。目次ページの
  // 「続きから読む」ボタンを、一度でも章を読んだ作品にだけ出すための
  // 判定に使う（章の無い作品は last_read_chapter_no が null のままに
  // なるため、読んだ事自体はこの時刻で表す）。未読は null。
  lastReadAt: integer("last_read_at", { mode: "timestamp_ms" }),
  // 縦書きで最後に見ていたページの位置。ページ数は
  // 画面寸法・文字サイズ等で変わるため、復帰用には「そのページの
  // 始まりの文がどこだったか」を JSON で記録する
  // （{ chapter_no, item_index, char_offset, global_offset, snippet,
  // page, total_pages, progress_known }。snippet はページ先頭付近の
  // 本文の抜粋で、復帰時は本文中から snippet を探してその位置の
  // ページへ戻る。page / total_pages は一覧下部の進捗％用で、
  // 横書き等で位置が分からなくなったら progress_known=false にして
  // ％を出さない。横書きの位置自体は記録しない）。未記録は ""。
  lastReadAnchor: text("last_read_anchor").notNull().default(""),
  createdAt: createdAtCol(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  finishedAt: finishedAtCol(),
  // 完成通知の未消去の印。finishNovel で完成
  // した時に 1 にし、メインページの一覧上部に「小説「名前」が完成
  // しました！」の通知セルを出す。その小説を開いた時（作品ページ・
  // 目次・本文のいずれでも）か、通知セルの×ボタンを押した時に
  // 0 へ戻し、その後は再表示しない。小説タブを開いただけでは
  // 消えない。取り込みで完成済みとして入った作品は 0 のまま
  // （通知しない）。
  completionNotice: integer("completion_notice").notNull().default(0),
  // 小説の読み上げ設定: 本文ページの設定から
  // 選ぶ声・話し方・速さ・seed・読み辞書・感情付けのJSON
  // （voice.ts の NovelVoiceProfile）。空・声未設定なら読み上げは
  // 無効で、生成・再生ボタンは出ない。SEは指定できない。
  voiceProfileJson: text("voice_profile_json").notNull().default(""),
});

// 作品のメインキャラ（利用者が指定した登録キャラ。並び順つき）。
export const novelMainCharacters = sqliteTable(
  "novel_main_characters",
  {
    novelId: integer("novel_id").notNull(),
    characterId: integer("character_id").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.novelId, t.characterId] })],
);

// 構想（版管理）。chapters_json / scenes_json は構造化出力の JSON 文字列。
// scenes_json の各要素: { chapter: 章番号|null, purpose, characters: 名前の配列,
// place_time, turning_point, target_chars }。
export const novelPlans = sqliteTable("novel_plans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  version: integer("version").notNull(),
  titleDraft: text("title_draft").notNull().default(""),
  synopsis: text("synopsis").notNull().default(""),
  ending: text("ending").notNull().default(""),
  chaptersJson: text("chapters_json").notNull().default("[]"),
  scenesJson: text("scenes_json").notNull().default("[]"),
  viewpointName: text("viewpoint_name").notNull().default(""),
  viewpointPerson: text("viewpoint_person", { enum: ["first", "third"] }).notNull().default("third"),
  // なぜこの話にしたか: 構想生成の思考を利用者が読むための
  // 表示専用欄。シーン生成・要約・推敲のプロンプトには渡さない。
  reasoning: text("reasoning").notNull().default(""),
  // 開示時期の設計: 物語の仕組みごとの開示設計の JSON 配列。
  // 各要素: { topic, known_from, false_belief }。シーン生成が前提にできる
  // 情報の範囲を決めるため、シーン生成プロンプトへ渡す。
  disclosuresJson: text("disclosures_json").notNull().default("[]"),
  missingInfoJson: text("missing_info_json").notNull().default("[]"),
  memoVersionApplied: integer("memo_version_applied").notNull().default(0),
  promptText: text("prompt_text").notNull().default(""),
  rawResponse: text("raw_response").notNull().default(""),
  createdAt: createdAtCol(),
});

// 構想の登場キャラ一覧。kind: main = メインキャラ / added = AI追加。
// character_id は登録キャラの場合のみ（未登録の新規人物は null で、
// 簡易プロフィールを profile に持つ）。追加理由（reason）は追加キャラで必須。
export const novelPlanCharacters = sqliteTable("novel_plan_characters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  planId: integer("plan_id").notNull(),
  kind: text("kind", { enum: ["main", "added"] }).notNull(),
  characterId: integer("character_id"),
  name: text("name").notNull(),
  role: text("role").notNull().default(""),
  reason: text("reason").notNull().default(""),
  profile: text("profile").notNull().default(""),
});

// 構想レビューの履歴。kind: review = 指摘による再生成 / revert = 旧版への復帰。
// diff_json は項目単位の機械計算差分（[{item, change, before, after}]）。
export const novelPlanReviews = sqliteTable("novel_plan_reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  kind: text("kind", { enum: ["review", "revert"] }).notNull().default("review"),
  fromVersion: integer("from_version").notNull(),
  toVersion: integer("to_version"),
  feedback: text("feedback").notNull().default(""),
  intent: text("intent").notNull().default(""),
  diffJson: text("diff_json").notNull().default("[]"),
  createdAt: createdAtCol(),
});

// 完成作品へのレビュー（作品レビュー）: 完成した作品のページから登録する
// グッド／バッドの記録。グッドと、バッドでキャラを選ばなかった場合は
// ここに履歴として残るだけで改善処理は行わない。バッドで登録キャラを
// 選んだ場合は、あわせて通常のキャラ設定レビュー（reviews、
// target_kind = "novel"）を作成して linked_review_id で紐付け、そちらの
// 見直し・承認待ち・レビュー履歴の流れに乗せる（この小説限りのキャラ＝
// 登録キャラでないAI追加キャラは character_id を持たないため選択肢に
// 出さず、ここにも character_id は入らない）。
// scene_id / scene_no: どのシーンへの指摘か（任意）。未選択は作品全体への
// 指摘として null。scene_no は登録時点の番号の複写（履歴表示用）。
export const novelWorkReviews = sqliteTable("novel_work_reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  verdict: text("verdict", { enum: ["good", "bad"] }).notNull(),
  feedback: text("feedback").notNull().default(""),
  // バッドで選ばれた登録キャラ。グッド・未選択では null。
  characterId: integer("character_id"),
  // 登録時点のキャラ表示名の複写（キャラが後で削除・改名されても履歴が読めるように）。
  characterName: text("character_name").notNull().default(""),
  // 対象シーン（任意）。未選択＝作品全体への指摘では null。
  sceneId: integer("scene_id"),
  sceneNo: integer("scene_no"),
  // バッドでキャラを選んだ時に作成した通常レビュー（reviews.id）。それ以外は null。
  linkedReviewId: integer("linked_review_id"),
  createdAt: createdAtCol(),
});

// 章（構想確定時に plan から実体化する）。summary は章要約。
export const novelChapters = sqliteTable("novel_chapters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  planId: integer("plan_id").notNull(),
  chapterNo: integer("chapter_no").notNull(),
  title: text("title").notNull().default(""),
  design: text("design").notNull().default(""),
  summary: text("summary").notNull().default(""),
  createdAt: createdAtCol(),
});

// シーン（構想確定時に plan から実体化する）。design_json はシーン設計の JSON。
// memo_version / style_preset は生成時点の記録（推敲での検出用）。
export const novelScenes = sqliteTable("novel_scenes", {
  continuityJson: text("continuity_json").notNull().default(""),
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  planId: integer("plan_id").notNull(),
  sceneNo: integer("scene_no").notNull(),
  chapterId: integer("chapter_id"),
  designJson: text("design_json").notNull().default("{}"),
  body: text("body").notNull().default(""),
  summary: text("summary").notNull().default(""),
  memoVersion: integer("memo_version").notNull().default(0),
  stylePreset: text("style_preset").notNull().default(""),
  promptText: text("prompt_text").notNull().default(""),
  rawResponse: text("raw_response").notNull().default(""),
  status: text("status", { enum: ["pending", "done"] }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  createdAt: createdAtCol(),
  generatedAt: integer("generated_at", { mode: "timestamp_ms" }),
}, (t) => [
  // 小説一覧の進捗集計（作品ごとのシーン数・生成済み数・本文文字数）専用の
  // カバリング索引。索引が無いと集計のたびに novel_scenes
  // 全行（本文・プロンプト・生レスポンス込みで数十MB）を走査していた。
  // length(body) まで索引に含めることで、集計は索引だけ（数KB）で済む。
  index("novel_scenes_list_agg_idx").on(t.novelId, t.status, sql`length(${t.body})`),
]);

// 作品メモ（版管理）。items_json は [{id, heading, body, source, origin}] の
// JSON。source は出典欄: 作品ページで確認できるが、執筆用資料の作成や
// 生成プロンプトなど AI へのインプットには一切含めない（インプットになる
// のは body だけ）。出典が無い項目では空文字列で、この仕組みより前の
// 項目では欠けていることがあり、読み側で空文字列に補う。
// origin: plan（構想の提案）/ research（リサーチ）/ user（直接編集）。
// AI の提案では origin=user の項目を上書きしない。
// 確定前／確定後の分離: novels.frozen_memo_version が指す版が
// 確定前メモ（凍結・読み取り専用）、それより大きい版が確定後メモ。
// change_kind = "confirm" の版は、確定時に凍結した版の全内容をコピーして
// 作った確定後メモの初版。
export const novelMemos = sqliteTable("novel_memos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  version: integer("version").notNull(),
  itemsJson: text("items_json").notNull().default("[]"),
  changeKind: text("change_kind", {
    enum: ["plan", "research", "review", "user", "revert", "confirm"],
  })
    .notNull()
    .default("plan"),
  intent: text("intent").notNull().default(""),
  diffSummary: text("diff_summary").notNull().default(""),
  promptText: text("prompt_text").notNull().default(""),
  rawResponse: text("raw_response").notNull().default(""),
  createdAt: createdAtCol(),
});

// 推敲履歴。stage: overall / style / fix。修正はシーンと1対1で、
// before_body に修正前の本文を残す。chapter_no はその記録が対象にした章
// （章を指定した再推敲の開始記録・その章の全体チェック／文体チェック・
// 修正対象シーンの属する章）。作品全体が対象で章に紐付かない記録は null。
export const novelPolishRecords = sqliteTable("novel_polish_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  stage: text("stage", { enum: ["overall", "style", "fix"] }).notNull(),
  sceneId: integer("scene_id"),
  chapterNo: integer("chapter_no"),
  intent: text("intent").notNull().default(""),
  detail: text("detail").notNull().default(""),
  beforeBody: text("before_body").notNull().default(""),
  promptText: text("prompt_text").notNull().default(""),
  rawResponse: text("raw_response").notNull().default(""),
  createdAt: createdAtCol(),
});

// 破棄記録（「構想に戻す」・シーン再生成で破棄した本文の保存先）。
// 作品の完全削除ではあわせて削除する。
export const novelDiscards = sqliteTable("novel_discards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  kind: text("kind", { enum: ["return_to_plan", "scene_regen"] }).notNull(),
  discardedJson: text("discarded_json").notNull().default(""),
  sceneCount: integer("scene_count").notNull().default(0),
  createdAt: createdAtCol(),
});

// 生成条件スナップショット（構想確定時に取る）。settings_json は
// [{character_id, name, settings_text, relation_text}] の JSON。
export const novelSnapshots = sqliteTable("novel_snapshots", {
  novelId: integer("novel_id").primaryKey(),
  settingsJson: text("settings_json").notNull().default("[]"),
  engine: text("engine").notNull().default("muse"),
  model: text("model").notNull().default("sonnet"),
  createdAt: createdAtCol(),
});

// 小説の生成キュー。1作品につき未完了（pending / processing / auth_wait /
// rate_wait）は最大1件（投入側で保証する）。kind: plan（構想生成）/ plan_chapter（長編の
// 章別シーン割り）/ plan_review（構想の再生成）/ research（リサーチ・再リサーチ）/
// material（執筆用資料）/ scene（シーン生成）/ summary（要約の作り直し・章要約）/
// polish_overall / polish_style / polish_fix / blurb（完成時の紹介文生成。
// 作品が done になった後にも処理される唯一の仕事）/
// cover（表紙画像の生成。作品の状態によらず処理される）。
// payload_json は工程ごとの文脈（対象シーンID・章番号・指摘文など）。
export const novelWorkItems = sqliteTable("novel_work_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  kind: text("kind", {
    enum: [
      "plan",
      "plan_chapter",
      "plan_review",
      "plan_critique",
      "style_design",
      "continuity",
      "research",
      "material",
      "scene",
      "summary",
      "polish_overall",
      "polish_style",
      "polish_fix",
      "blurb",
      "cover",
    ],
  }).notNull(),
  payloadJson: text("payload_json").notNull().default("{}"),
  // rate_wait: reply_requests と同じ使用量上限の制限待ち。
  status: text("status", {
    enum: ["pending", "processing", "done", "failed", "auth_wait", "rate_wait", "cancelled"],
  })
    .notNull()
    .default("pending"),
  failReason: failReasonCol(),
  failDetail: failDetailCol(),
  // ログイン待ち・制限待ちの理由表示用: その保留を作った生成エンジン
  // （failNovelWork の engine）。保留でない時は空。列追加前の保留行は
  // 空のままなので、表示側は fail_detail の接頭辞等から補う
  // （reply-ai.ts の waitEngineOf）。
  failEngine: text("fail_engine").notNull().default(""),
  kickCount: kickCountCol(),
  lastKickAt: lastKickAtCol(),
  createdAt: createdAtCol(),
  startedAt: startedAtCol(),
  finishedAt: finishedAtCol(),
});

// 戻し下書き: リクエストが failed に確定した時、対象だった利用者発言を
// ログから削除し、その本文（時系列順・改行連結）と失敗理由を対象ごとに最大1件保持する。
// 新しい発言が投稿された時点で消去される。
export const drafts = sqliteTable(
  "drafts",
  {
    targetKind: text("target_kind", { enum: ["chat", "group"] }).notNull(),
    targetId: integer("target_id").notNull(),
    body: text("body").notNull().default(""),
    failReason: failReasonCol(),
    createdAt: createdAtCol(),
  },
  (t) => [primaryKey({ columns: [t.targetKind, t.targetId] })],
);

// 吹き出し1個＝1仕事（voice_jobs）＝1 MP3
// （voice_assets）。全体設定は meta（voice_* キー、voice.ts 参照）、
// チャット／グループ毎は characters / groups の voice_mode 等、
// キャラの声設定は characters.voice_profile_json。
// 声の実体ファイルはアプリ外（環境側の声フォルダ）に置き、voices は
// 登録簿だけを持つ。存在確認は privileged（checkVoiceAvailability）。

// 声の登録簿。デフォルトの項目は用意せず、各環境で任意に登録した
// 声だけを持つ。声自体に種類（汎用／専用／ナレーター）や性別感は
// 持たせない。どの場面でどの声を使うかは
// 別枠の役割（voice_roles）で決める。file_name は声フォルダからの
// 相対名。caption は声の説明で、声の特徴の正本（使い分けはこれを
// 読んで判断する）。出所は掲載しない
// （同意を取っていることは前提のため）。
// comma_pause_ms / period_pause_ms はチャット読み上げで読点・句点の
// 後に空ける間（ms、0〜2000、既定どちらも500）。声ごとに設定し、
// キャラ毎には設定できない。生成時は使用する声の値を
// 使い、生成済み音声は作り直さない。小説側の間には効かない。
export const voices = sqliteTable("voices", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  // 声ファイル（.voice.gguf。声フォルダからの相対名）。
  fileName: text("file_name").notNull().default(""),
  caption: text("caption").notNull().default(""),
  seed: integer("seed"),
  commaPauseMs: integer("comma_pause_ms").notNull().default(500),
  periodPauseMs: integer("period_pause_ms").notNull().default(500),
  createdAt: createdAtCol(),
});

// 声の役割: モブ（mob）／ナレーター
// （narrator）／自分の声（self。自分で打った
// テキストの読み上げ用で、全体設定のON/OFFは meta の
// voice_self_enabled、チャット毎の個別指定は characters / groups の
// self_voice_id）といった場面ごとに、使う声（voice_id）を選ぶ枠。
// 特徴の選択肢は別に作らず、声の説明文（voices.caption）が特徴の
// 正本で、使い分けはそれを読んで判断する。モブは複数用意でき、
// 話者に合う声の説明を持つ枠が選ばれる。ナレーターは1つだけ
// （サーバ側で強制する）。voice_id が空の枠は声未設定として
// 使い分けの対象にならない。未設定キャラ用の枠は無い（未設定の
// キャラは読み上げを生成しない。未設定キャラ用役割の廃止移行）。
// style・speed_x100・emotion はキャラの音声設定と同じく枠ごとに
// 指定できる（編集は別画面）。
// speed_x100 は速さ×100（既定130=1.30。読み上げの速さの既定は
// 1.00だと遅いため1.30へ変更）。emotion は感情付けで、inherit は
// 全体設定に従う。
export const voiceRoles = sqliteTable("voice_roles", {
  id: text("id").primaryKey(),
  purpose: text("purpose", { enum: ["mob", "narrator", "self"] }).notNull().default("mob"),
  voiceId: text("voice_id").notNull().default(""),
  style: text("style").notNull().default(""),
  speedX100: integer("speed_x100").notNull().default(130),
  emotion: text("emotion", { enum: ["inherit", "off", "weak", "standard"] })
    .notNull()
    .default("inherit"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAtCol(),
});

// 音声仕事: 優先度は manual（利用者が押して待っている。返信の直後）
// と auto（自動生成。再生成の後・小説の前）の2分割。状態は
// pending / running / succeeded / failed / cancelled。取得権
// （claim_token）と取得期限（claimed_at）を持ち、期限切れの running
// は見張りが pending へ戻す（試行上限あり）。payload_json には投入
// 時点で固定した合成入力（正規化済み文・style・speed・seed・感情
// 設定等）を入れ、本文・声設定が後から変わっても仕事の中身は
// 変わらない。body_hash は投入時点の本文ハッシュで、完了書き戻し
// 時に現在の本文と照合し、古い結果を拒否するために使う。
export const voiceJobs = sqliteTable("voice_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // dm = 1対1（messages）、group = グループ（group_messages）、
  // novel = 小説の読み上げ（章本文を小分けした塊。message_id は
  // 作品ID・章番号・塊番号を畳んだ識別子で、voice.ts 参照）。
  targetType: text("target_type", { enum: ["dm", "group", "novel"] }).notNull(),
  targetId: integer("target_id").notNull(),
  messageId: integer("message_id").notNull(),
  requestId: integer("request_id"),
  priority: text("priority", { enum: ["manual", "auto"] }).notNull().default("manual"),
  status: text("status", { enum: ["pending", "running", "succeeded", "failed", "cancelled"] })
    .notNull()
    .default("pending"),
  attempts: integer("attempts").notNull().default(0),
  claimToken: text("claim_token").notNull().default(""),
  claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
  bodyHash: text("body_hash").notNull().default(""),
  voiceId: text("voice_id").notNull().default(""),
  speakerLabel: text("speaker_label").notNull().default(""),
  payloadJson: text("payload_json").notNull().default("{}"),
  // 失敗の種類: tool_missing / voice_missing / synth_error /
  // transfer_error / timeout 等（表示の出し分け用）。
  errorKind: text("error_kind").notNull().default(""),
  errorDetail: text("error_detail").notNull().default(""),
  createdAt: createdAtCol(),
  finishedAt: finishedAtCol(),
}, (t) => [
  index("voice_jobs_status_priority_idx").on(t.status, t.priority, t.id),
  index("voice_jobs_target_message_idx").on(t.targetType, t.targetId, t.messageId, t.id),
]);

// 生成済み音声: 吹き出しごとに現在の1件だけを持つ（再生成で置換）。
// 実体は blobs（blob_key は voice/<target_type>/<message_id>/
// <cache_hash>.mp3 の形で冪等）。保持は生成日時から14日（全体設定）
// ＋総量上限で、期限切れ・対象消滅分は見張りが blob ごと掃除する。
export const voiceAssets = sqliteTable("voice_assets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  targetType: text("target_type", { enum: ["dm", "group", "novel"] }).notNull(),
  targetId: integer("target_id").notNull(),
  messageId: integer("message_id").notNull(),
  blobKey: text("blob_key").notNull(),
  cacheHash: text("cache_hash").notNull().default(""),
  bodyHash: text("body_hash").notNull().default(""),
  // 生成時の前処理の版（voice.ts の VOICE_PREPROCESS_VERSION）。
  // 版が古い音声は stale として手動で再生成できる（自動では作り直さない）。
  preprocessVersion: integer("preprocess_version").notNull().default(1),
  voiceId: text("voice_id").notNull().default(""),
  durationMs: integer("duration_ms").notNull().default(0),
  byteSize: integer("byte_size").notNull().default(0),
  mime: text("mime").notNull().default("audio/mpeg"),
  engine: text("engine").notNull().default(""),
  engineVersion: text("engine_version").notNull().default(""),
  // 生成時の感情付け設定と、効いたルールの記録（再現・表示用）。
  emotionLevel: text("emotion_level").notNull().default("weak"),
  styleLabel: text("style_label").notNull().default(""),
  createdAt: createdAtCol(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => [
  uniqueIndex("voice_assets_message_idx").on(t.targetType, t.messageId),
]);

// モブ（過去の未照合ゲスト発言を含む）の声の初回割当（グループ＋表示名で固定する。
// 役割の追加で声が変わらないようにするため。明示上書きは
// groups.voice_overrides_json が優先する）。role_id は割り当てた
// モブ役割で、役割の声を変えれば追随する。voice_id は割当時点の
// 声（役割が無い旧割当ではこちらをそのまま使う）。
export const mobVoiceAssignments = sqliteTable(
  "mob_voice_assignments",
  {
    groupId: integer("group_id").notNull(),
    speakerName: text("speaker_name").notNull(),
    voiceId: text("voice_id").notNull(),
    roleId: text("role_id").notNull().default(""),
    createdAt: createdAtCol(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.speakerName] })],
);

// 声ごとのサンプル音源: キャラ音声設定で
// 選んだ声をその場で聴けるよう、固定文「ボイスのサンプルです」を
// 声ごとに1回だけ合成して blobs に固定保存する（保持期限なし。
// voice_assets の14日掃除の対象にしない）。voice_file は合成時の
// 声ファイル名で、登録簿の file_name と食い違ったら作り直す。
export const voiceSamples = sqliteTable("voice_samples", {
  voiceId: text("voice_id").primaryKey(),
  blobKey: text("blob_key").notNull(),
  voiceFile: text("voice_file").notNull().default(""),
  mime: text("mime").notNull().default("audio/mpeg"),
  durationMs: integer("duration_ms").notNull().default(0),
  byteSize: integer("byte_size").notNull().default(0),
  createdAt: createdAtCol(),
});

// 声ごとの速度別サンプル音源: キャラ音声
// 設定の速さ（0.70〜1.40、0.05刻み）で選べる全速度について、
// 「速度nの読み上げです」をその速度で合成して blobs に固定保存する
// （保持期限なし）。speed_x100 は浮動小数の誤差を避けるため速度を
// 100倍した整数。voice_file と seed は合成時の声設定で、現在の登録
// 内容と食い違うサンプルは使わず、不足分として作り直す。
export const voiceSpeedSamples = sqliteTable(
  "voice_speed_samples",
  {
    voiceId: text("voice_id").notNull(),
    speedX100: integer("speed_x100").notNull(),
    blobKey: text("blob_key").notNull(),
    voiceFile: text("voice_file").notNull().default(""),
    seed: integer("seed").notNull(),
    mime: text("mime").notNull().default("audio/mpeg"),
    durationMs: integer("duration_ms").notNull().default(0),
    byteSize: integer("byte_size").notNull().default(0),
    createdAt: createdAtCol(),
  },
  (t) => [primaryKey({ columns: [t.voiceId, t.speedX100] })],
);

// SE（効果音）の登録簿: キャラの音声設定で
// 読み上げの代わりにSE再生モードを選べるようにするためのもの。SEの
// 追加は全体設定の音声で読み上げとは別枠で行い、実体ファイルは
// blobs（sound-effect/<id>.<ext>）に置く（保持期限なし）。キャラ毎の
// 指定（どのSEか・一回だけか台詞の文字数分か・SE同士の再生間隔）は
// characters.voice_profile_json の mode / se に入る。音声の重複再生は
// SEごとの設定で、overlap_playback=1 なら間隔ごとに重ねて鳴らし、
// 0 なら次のSEが始まる時に前のSEを停止する（既定は重複なし）。
export const soundEffects = sqliteTable("sound_effects", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  blobKey: text("blob_key").notNull(),
  mime: text("mime").notNull().default("audio/mpeg"),
  byteSize: integer("byte_size").notNull().default(0),
  overlapPlayback: integer("overlap_playback").notNull().default(0),
  createdAt: createdAtCol(),
});

// キャラクター自動作成の下書き: 「自動で作成する」で名前・説明・任意の
// 画像を入れて「後はMuseに任せる」を押すと1件登録され、生成キューに
// 入る。生成は常に仲介（Muse）自身が行い（画像を見て外見の特徴へ
// 反映するため。全体設定「返信を考えるAI」には従わない）、生成後に
// 全体設定「返信を考えるAI」が既存の設定見直し（設定全体レビューと
// 同じ材料・出力形式）で下書き設定を見直してから確認待ちにする。
// 状態は pending / processing / auth_wait / rate_wait /
// awaiting_approval（完成・確認待ち）/ failed で、phase が生成
// （create）と生成後の見直し（review）のどちらかを表す。見直しが
// ログイン切れ・使用量上限で止まった場合は保留して自動再開し、
// それ以外の失敗は同じ工程を1度だけ自動で再試行してから、それでも
// 失敗した見直しでは生成直後の設定のまま確認待ちにして理由を残す
// （確認画面から見直しだけ再実行もできる）。
// 承認までは characters
// 行を作らず、一覧・カテゴリ・グループ候補・スケジュール抽選のいずれ
// にも出さない。承認時に characters 行を作り（カテゴリは未分類）、
// 画像を blobs へ移し、作成・再レビューの履歴を reviews
// （review_kind = "auto_create"）へ残して下書きは削除する。破棄・
// キャンセルでも下書きごと削除する。失敗時は入力（名前・説明・画像）
// を残し、再実行・入力を直して再投入・破棄ができる。
// image_base64 はトリミング済み画像（JPEG）の base64。承認前は
// blobs へ入れずここに持つ。生成時はサーバ側推論（ctx.inference の
// 画像入力）で外見要点を抽出して image_appearance へ保存し、生成
// プロンプトの材料にする（特権側・仲介側へファイルやURLでは画像を
// 渡せない実測のため。privileged.ts 冒頭参照）。
// history_json は作成・再レビューの往復の記録
// （[{feedback, intent, status, created_at}]。feedback は初回が説明、
// 再レビューが修正指示）。確認画面で辿れ、承認時にキャラ側の
// レビュー履歴へ移す。
export const characterCreateDrafts = sqliteTable("character_create_drafts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // 「一から作り直す」の対象キャラID。null は新規の自動作成。
  // 非null の下書きは、承認時に新規登録ではなく対象キャラの設定を
  // 置き換える（承認までは旧設定が有効）。
  targetCharacterId: integer("target_character_id"),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  imageBase64: text("image_base64").notNull().default(""),
  imageMime: text("image_mime").notNull().default(""),
  // 指定画像から抽出した外見要点（生成材料）。画像が差し替わったら空へ戻す。
  imageAppearance: text("image_appearance").notNull().default(""),
  status: text("status", {
    enum: ["pending", "processing", "auth_wait", "rate_wait", "awaiting_approval", "failed", "approved"],
  })
    .notNull()
    .default("pending"),
  // 工程: create = 設定の生成（仲介自身）、review = 生成後の設定見直し
  // （全体設定のAI）。生成が終わると review へ進み、見直しが終わって
  // 初めて awaiting_approval になる。再レビュー・入力の直しでは
  // create へ戻る。
  phase: text("phase", { enum: ["create", "review"] }).notNull().default("create"),
  // 今回の生成への修正指示（再レビュー時）。初回生成では空。見直しの
  // 材料にも使うため、見直しが終わるまで保持してから消す。
  feedback: text("feedback").notNull().default(""),
  // 生成された設定JSON（avatar-profile）全文。確認待ちの間ここに保持し、
  // 確認画面での手編集もここへ書き戻す。未生成・失敗時は前回の結果が
  // あれば残る（再レビュー失敗時に入力と前回結果を失わないため）。
  profileJson: text("profile_json").notNull().default(""),
  // 作成の意図（生成出力の「===作成の意図===」以降）。
  intent: text("intent").notNull().default(""),
  // 見直しの意図（見直し出力の「===改訂の意図===」以降。変更なしの
  // 場合は変更しなかった理由）。見直し前・見直し失敗時は空。
  reviewIntent: text("review_intent").notNull().default(""),
  historyJson: text("history_json").notNull().default("[]"),
  // 生記録: 送ったプロンプト全文と返ってきたレスポンス全文
  // （レビューの prompt_text / response_text と同じ考え方）。
  promptText: text("prompt_text").notNull().default(""),
  responseText: text("response_text").notNull().default(""),
  // JSON形式の自動修正（reviews.json_fix_json と同じ）。
  jsonFixJson: text("json_fix_json").notNull().default(""),
  // 現在の工程（生成／見直し）での自動再試行の回数。形式修正後も
  // 直らない・タイムアウト・通常の生成エラー等で失敗が確定する前に、
  // 同じ工程を1度だけ自動で再試行するために数える。工程が進む時
  // （生成→見直し）と、手動の再実行・再レビュー・入力の直し・
  // 見直しの再実行では0へ戻す。ログイン待ち・制限待ちは数えない。
  attemptId: text("attempt_id").notNull().default(""),
  autoRetryCount: integer("auto_retry_count").notNull().default(0),
  // 自動再試行の材料: 前回の失敗理由を次回のプロンプトへ伝えるための
  // メモ（文字化け・形式違反などの再発防止）。工程が進む・手動で
  // やり直す時は空へ戻す。失敗表示用の fail_reason とは別に持つ
  // （fail_reason は確認待ちでの見直し再実行可否の判定に使うため）。
  retryNote: text("retry_note").notNull().default(""),
  failReason: failReasonCol(),
  failDetail: failDetailCol(),
  kickCount: kickCountCol(),
  lastKickAt: lastKickAtCol(),
  createdAt: createdAtCol(),
  startedAt: startedAtCol(),
  finishedAt: finishedAtCol(),
});

// workId が null の行はインポートした参照専用の履歴。実行キューとは独立。
export const novelGeneration = sqliteTable("novel_generation", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  novelId: integer("novel_id").notNull(),
  workId: integer("work_id"),
  requestJson: text("request_json").notNull(),
  response: text("response"),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
}, (t) => [index("novel_generation_work").on(t.novelId, t.workId)]);
