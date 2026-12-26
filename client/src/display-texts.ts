// 表示文専用ファイル
//
// このアプリの画面に表示される静的な文章は、全てこのファイルに名前付きの
// 定数として集約する。画面側（App.tsx 等）はこのファイルだけを参照し、
// 文言を直接書かない。文言を変えたい時はこのファイルだけを編集すればよい。
//
// 対象外: キャラ名・発言本文・日付などの動的データそのもの、生成プロンプト、
// サーバ側で組み立てる通知文。動的な値を埋め込む文は、値を引数に取る
// 関数として置く（例: characterSettingsTitle）。
//
// 構成は画面・部品ごとに名前空間を分けてある。同じ文言が複数箇所で使われる
// 場合は common などへ寄せて一本化してある。

// 複数の名前空間にまたがって使う同一文言は、表記のずれを防ぐため定数へ
// 寄せて参照する。
const GENERATION_FAILED = "生成に失敗しました";
const IMPORT_DONE = "取り込みが完了しました。";
const IMPORT_FAILED = "取り込みに失敗しました。";
const GROUP_DELETE_DESC =
  "このグループを削除します。履歴に加え、生成・再生成記録、関連する全体ログ、レビュー履歴、関連する音声も消えます。元には戻せません。";
const SCHEDULE_CREATE = "スケジュールを作成";
// アバター管理連携の導線（一括取り込み・カテゴリ反映）を、連携先が
// 未設定の時にグレーアウト表示する時の理由文。
const AVATAR_TOOL_REQUIRED = "アバター管理ツールが必要です";
// レビューまわりで名前空間をまたいで使う同一文言（通常レビュー・設定全体
// レビュー・レビュー履歴・自動レビューの結果で共通）。
const REVIEW_REGISTERED =
  "レビューを登録しました。見直しで変更が出たら、メインページに確認待ちが表示されます。承認すると設定へ反映されます。";
const REVIEW_FAILED = "レビューの送信に失敗しました";
const REVIEW_REQUIRED = "指摘を入力してください。";
const REVIEW_SUBMIT = "レビューを送る";
const REVIEW_SENDING = "送信中…";
// 送信中表示（画面を覆う表示）の注記。キャラ作成・レビュー送信などで共通。
const SENDING_NOTE = "完了するまでこの画面を離れないでください。";
const REVIEW_GOOD_REGISTERED =
  "グッドとして記録しました。設定の見直しは行いません。";
const REVIEW_NO_CHANGE_NOTE = "見直しの結果、設定の変更はありませんでした。";
const REVIEW_FAILED_NOTE_SUFFIX = "（設定は変更されていません）";
const REVIEW_INTENT_HEADING = "改訂の意図";
const REVIEW_DIFF_HEADING = (n: number) => `設定の差分（${n}件）`;
// 承認待ちの表示で、差分（完了後の設定）の下に置く折りたたみ群の見出し。
const REVIEW_DETAIL_HEADING = "詳細";
// グループ名の表示（スケジュール一覧と「自動」シートで共通）。
const GROUP_TARGET_NAME = (name: string) => `グループ「${name}」`;
// 「自動」の設定まわりの見出し（メニュー・シート・グループメニューで共通）。
const AUTO_TOPIC_SETTINGS = "自動設定";
// GitHub Copilot のモデル選択肢（全体設定・再生成・小説のAI指定で共用。
// サーバ側 reply-ai.ts の COPILOT_MODEL_LABELS と値・表示名を揃えること）。
export const COPILOT_MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "自動（auto）" },
  { value: "claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
  { value: "claude-sonnet-5", label: "Claude Sonnet 5" },
  { value: "claude-haiku-5.5", label: "Claude Haiku 5.5" },
  { value: "claude-haiku-4.5", label: "Claude Haiku 4.5" },
  { value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { value: "gpt-6-luna", label: "GPT-6 Luna" },
  { value: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { value: "mai-code-2", label: "MAI Code 2" },
  { value: "grok-4.7", label: "Grok 4.7" },
  { value: "gpt-5.3-codex", label: "GPT-5.3-Codex" },
];

// Codex CLI のモデル選択肢（全体設定・再生成・小説のAI指定で共用。
// サーバ側 reply-ai.ts の CODEX_MODEL_LABELS と値・表示名を揃えること。
// 実生成で確認できたモデルだけを載せている）。
export const CODEX_MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "自動（auto）" },
  { value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
  { value: "gpt-6-astra", label: "GPT-6 Astra" },
  { value: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
  { value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
];

// Gemini（APIキー方式）のモデル選択肢（全体設定・再生成・小説のAI指定で共用。
// サーバ側 reply-ai.ts の GEMINI_MODEL_LABELS と値・表示名を揃えること。
// 2026-12時点で公式価格ページに記載のある現行IDだけを載せている。
// 「自動」はアダプタ側の既定モデル（gemini-3.8-flash）を使う）。
export const GEMINI_MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "自動（auto）" },
  { value: "gemini-4-argon", label: "Gemini 4 Argon" },
  { value: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  { value: "gemini-4-neon", label: "Gemini 4 Neon" },
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { value: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  { value: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
  { value: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
  { value: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
  { value: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview" },
];

// Antigravity CLI のモデル選択肢（全体設定・再生成・小説のAI指定で
// 共用。サーバ側 reply-ai.ts の ANTIGRAVITY_MODEL_LABELS と値・
// 表示名を揃えること。モデル名は努力量込みのスラッグで、契約で
// 使えるモデルはプランにより異なる。「自動」は --model を付けず
// CLI 側の既定モデルに任せる）。
export const ANTIGRAVITY_MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: "auto", label: "自動（auto）" },
  { value: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { value: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { value: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
  { value: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
  { value: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { value: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { value: "gemini-helium-high", label: "Gemini Helium (High)" },
  { value: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
];

// Claude のモデル選択肢（全体設定・再生成・小説のAI指定で共用。
// サーバ側 reply-ai.ts の CLAUDE_MODEL_LABELS と値・表示名を揃えること。
// sonnet / opus / haiku はエイリアスで、その時点の最新版を指す）。
export const CLAUDE_MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: "sonnet", label: "Sonnet" },
  { value: "opus", label: "Opus" },
  { value: "haiku", label: "Haiku" },
  { value: "auto", label: "自動（auto）" },
];

export const TEXTS = {
  // ------------------------------------------------------------ 共通
  common: {
    cancel: "キャンセル",
    close: "閉じる",
    save: "保存する",
    saving: "保存中…",
    loading: "読み込み中…",
    loadingList: "一覧を読み込み中…",
    loadingChat: "チャットを読み込み中…",
    loadingNovel: "小説を読み込み中…",
    loadFailed: "読み込みに失敗しました。",
    renderFailed: "表示に失敗しました。",
    reload: "再読み込み",
    delete: "削除",
    deleteConfirm: "削除する",
    deleteFailed: "削除に失敗しました",
    change: "変更する",
    edit: "編集",
    backToList: "一覧へ戻る",
    saveFailed: "保存に失敗しました",
    changeFailed: "変更に失敗しました",
    selected: "選択中",
    on: "ON",
    off: "OFF",
    all: "すべて",
    uncategorized: "未分類",
    category: "カテゴリ",
    memberCount: (n: number) => `${n}人`,
    selectedCount: (n: number) => `選択中 ${n}人`,
    categoryEmpty: "このカテゴリのキャラクターはいません。",
    noCategoriesYet:
      "まだカテゴリが登録されていません。「設定」メニューの「カテゴリ管理」からカテゴリを追加してください。",
    categoryAria: (name: string) => `カテゴリ「${name}」`,
    categoryFilterGroupAria: "カテゴリの選択（複数選択可）",
    // キャラ選択を使う作成・編集画面のステップ分けと上部固定バー。
    // 一覧をスクロールしても戻る／次へ／保存などの操作は上部に残る。
    next: "次へ",
    back: "戻る",
    stepIndicator: (current: number, total: number) => `${current} / ${total}`,
    stepCharacters: "キャラクター選択",
    stepSettings: "設定",
    stepOutput: "出力の設定",
    // 開閉できる枠（CollapsibleFrame）の見出しボタンの読み上げ名。
    sectionToggleAria: (title: string, open: boolean) => `「${title}」を${open ? "閉じる" : "開く"}`,
    // 送信中表示の注記（SendingOverlay）。
    sendingNote: SENDING_NOTE,
  },

  // ------------------------------------------------------------ 失敗通知（setFailureNoticeText）
  notice: {
    inputCheck: "入力内容を確認してください。",
    genericFailure: "うまくいきませんでした。もう一度お試しください。",
  },

  // ------------------------------------------------------------ 生成の失敗理由
  failReasons: {
    timeout: "タイムアウト（10分以内に生成が終わりませんでした）",
    pendingTimeout: "返信の生成が始まらないまま時間切れになりました。時間をおいて再度お試しください",
    rateLimited: "生成AIの利用上限に達しました。時間をおいて再度お試しください",
    quotaExhausted: "Gemini APIのクレジット不足・クォータ枯渇（使用制限）です。クレジットを増やすか上限・課金設定を見直してください。",
    authError: "生成に使うAIのログインセッションが切れています。再ログインしてください。",
    generationError: GENERATION_FAILED,
    fallback: GENERATION_FAILED,
    withDetail: (reason: string) => `生成に失敗しました（${reason}）`,
  },

  // ------------------------------------------------------------ 経過時間の表記
  elapsed: {
    seconds: (n: number) => `${n}秒`,
    minutes: (n: number) => `${n}分`,
    hoursMinutes: (h: number, m: number) => `${h}時間${m}分`,
  },

  // ------------------------------------------------------------ 一覧の状態バッジ
  status: {
    pending: "返信待ち",
    processing: "生成中",
    polishing: "推敲中",
    voiceGenerating: "音声生成中",
    failed: "失敗",
    unreplied: (n: number) => `未返信 ${n}`,
  },

  // ------------------------------------------------------------ 返信リクエストのバナー
  requestBanner: {
    replyWord: "返信",
    groupWord: "掛け合い",
    failedSuffix: "。送った文章は入力欄に戻してあります。",
    generating: (word: string, elapsed: string) => `${word}を生成中です…（${elapsed}経過）`,
    waiting: (word: string, elapsed: string) =>
      `${word}待ちです（発言から${elapsed}）。生成には数分かかることがあります。`,
    voiceGenerating: "音声生成中です…",
    showWithoutVoice: "音声を待たずに表示",
  },

  // ------------------------------------------------------------ 区切り表示
  divider: {
    newMessages: "新着",
    newMessagesAria: "ここから新着の返信です",
  },

  // ------------------------------------------------------------ 区間（履歴の区切り・フレーム表示）
  segment: {
    bandAria: (date: string | null) =>
      date
        ? `ここからは過去の履歴を参照せずに生成された会話です（この区間の最初の生成は${date}）`
        : "ここからは過去の履歴を参照せずに生成された会話です",
  },

  // ------------------------------------------------------------ 全文出力シート
  exportSheet: {
    closeAria: "全文出力を閉じる",
    description:
      "このチャットの全発言のテキストです。",
    textLabel: "チャット全文",
    copyFailed:
      "コピーできませんでした。上のテキストを全選択してコピーしてください。",
    copy: "全文をコピー",
    copied: "コピーしました",
    showNames: "キャラ名表示",
    showNamesOn: "キャラ名表示 ON",
    showNamesOff: "キャラ名表示 OFF",
    chatTitle: (name: string) => `${name}とのチャット全文`,
    groupTitle: (name: string) => `グループ「${name}」の全文`,
  },

  // ------------------------------------------------------------ 画像変更シート
  imageEdit: {
    title: (name: string) => `${name}の画像を変更`,
    description:
      "画像ファイルを選ぶか、画像URLを指定して取得して保存します。",
    fileInputAria: "画像ファイルを選ぶ",
    chooseFile: "画像ファイルを選ぶ",
    chooseAnother: "別の画像を選ぶ",
    urlLabel: "画像URLから取得",
    urlPlaceholder: "https://…",
    urlInputAria: "画像URL",
    fetchFromUrl: "URLから取得",
    fetchingFromUrl: "URLから取得中…",
    fetchedFromUrlName: "URLから取得した画像",
    fetchFromUrlFailed: "URLから画像を取得できませんでした。",
    urlEmpty: "画像URLを入力してください。",
    cropAreaAria: "トリミング範囲。ドラッグで位置、二本指やマウスホイールで拡大・縮小できます",
    croppingAlt: "トリミング中の画像",
    zoom: "拡大・縮小",
    previewNote: "ドラッグで位置、二本指やマウスホイールで拡大・縮小できます。",
    currentAlt: (name: string) => `${name}の現在の画像`,
    currentNote: "現在の画像です。新しい画像を選ぶと差し替わります。",
    saveCropped: "トリミングして保存",
    notImageFile: "画像ファイルを選んでください。",
    loadImageFailed: "画像を読み込めませんでした。別のファイルをお試しください。",
    processFailed: "画像の処理に失敗しました。",
    cropTitle: "トリミング",
    decideCrop: "この範囲で決定",
    removeImage: "画像を取り外す",
    selectedAlt: "選択中の画像",
    // 作成フォームの画像選択欄: ボタン1つから別ウィンドウを開き、
    // その中でファイル選択とURL入力・取得を行う。
    specifyImage: "画像を指定する",
    chooseFromFile: "ファイルから選ぶ",
  },

  // ------------------------------------------------------------ キャラ設定メニュー
  characterMenu: {
    menuAria: (name: string) => `${name}の設定メニュー`,
    title: (name: string) => `${name}の設定`,
    editSettings: "設定を編集する",
    editSettingsDesc: "概要の確認と、項目ごとの入力欄での設定の書き換えをします",
    editImage: "画像を変更",
    editImageDesc: "画像を選んでトリミングして差し替えます",
    rename: "表示名を変更",
    renameDesc: "表示される名前だけを変えます",
    setCategory: "カテゴリを設定",
    setCategoryDesc: "カテゴリを選んで分類します（複数選択可）",
    deleteCharacter: "キャラを削除する",
    deleteCharacterDesc: "このキャラクターと会話・生成記録・音声を削除します。元には戻せません",
  },

  // ------------------------------------------------------------ キャラ設定の閲覧シート
  characterSettings: {
    displayName: "表示名",
    originalName: "元の名前",
    sourceProfileId: "取り込み元ID",
    createdAt: "登録日時",
    updatedAt: "更新日時",
    settingsTextHeading: "設定本文（生成に使われる内容）",
    reviewHeading: "設定全体へのレビュー",
    reviewDesc:
      "このキャラクターの設定全体に対する指摘を送れます。送信するとAIが設定全体を見直します。変更が出たら確認して承認すると適用されます。",
    reviewLabel: "設定全体への指摘",
    reviewPlaceholder: "例: 一人称は「オレ」のはずが「ボク」になっている",
    reviewRequired: REVIEW_REQUIRED,
    reviewSubmit: REVIEW_SUBMIT,
    reviewSending: REVIEW_SENDING,
    reviewFailed: REVIEW_FAILED,
    reviewOpenHistory: "レビュー履歴を見る",
    // 指示書に沿って整理: 結果は他のレビューと同じく承認待ちにする。
    tidyHeading: "指示書に沿って整理",
    tidyDesc:
      "設定の作り方の指示書に沿って、全欄の整理（不要な情報の削除・欄の移動・圧縮・重複の排除）を行います。",
    tidyGuideShow: "指示書を見る",
    tidyGuideHide: "指示書を閉じる",
    tidyButton: "整理を実行する",
    tidySending: "登録中…",
    tidyFailed: "整理の登録に失敗しました",
    awaitingNote: "承認待ちのレビュー結果があります。メインページの確認待ちセルかレビュー履歴で差分を確認してください。",
    tidyOpenHistory: "レビュー履歴で確認する",
  },

  // ------------------------------------------------------------ 設定の編集フォーム
  settingsEdit: {
    sheetAria: (name: string) => `${name}の設定を編集する`,
    title: "設定を編集する",
    notEditable:
      "このキャラクターは設定データ（avatar-profile形式）を保持していないため、ここからは編集できません。",
    saveNote:
      "保存すると、このアプリ内の設定が書き換わり、次の返信から反映されます。",
    sectionOverview: "概要",
    showOutput: "出力を確認する",
    hideOutput: "出力を閉じる",
    reviewButton: "レビュー",
    reviewTitle: "レビュー",
    reviewAria: (name: string) => `${name}のレビュー`,
    reviewBack: "設定の編集に戻る",
    reviewIntro: "ここでの変更は、この画面でそのまま保存されます。",
    nameRequired: "名前を入力してください。",
    sectionBasic: "基本情報",
    sectionBackground: "人物設定",
    sectionSpeech: "話し方",
    sectionAppearance: "外見の特徴",
    sectionFlavor: "反応・振る舞い",
    sectionDetail: "参考資料",
    tagNotForGeneration: "会話・小説生成対象外",
    supplementExists: "補足あり",
    appearanceNote: "会話や行動に関わる外見の特徴",
    foldCount: (n: number) => `${n}件`,
    labelName: "名前",
    placeholderName: "会話で使う名前",
    labelSummary: "人物概要",
    placeholderSummary: "何者で、どんな人物かを1〜2文で",
    labelGreeting: "挨拶の例",
    placeholderGreeting: "この人物らしい第一声を台詞で",
    labelAvatarMemory: "過去の出来事・思い出",
    placeholderAvatarMemory: "会話で振り返れる具体的なエピソード",
    labelBackgroundText: "人物設定",
    placeholderBackgroundText: "生い立ち、立場、価値観、現状、人間関係など。外見や話し方は別欄へ",
    labelLinks: "参考リンク",
    placeholderLinks: "設定の参考にしたページのURLを1行に1件",
    labelLinkSummary: "参考リンクのまとめ",
    placeholderLinkSummary: "参考リンク先の内容のまとめ",
    labelPortrayalFocus: "演じる時期・状況",
    labelVideoUrls: "参考動画URL",
    placeholderVideoUrls: "口調や振る舞いの参考にした動画のURLを1行に1件",
    labelSpeechStyle: "話し方",
    placeholderSpeechStyle: "口調、語尾、特徴的な言い回しや、それが出る相手・場面",
    labelFirstPerson: "一人称",
    placeholderFirstPerson: "例：私、僕、俺",
    labelSecondPerson: "一般的な二人称",
    placeholderSecondPerson: "相手全般への呼び方。例：あなた、君、お前",
    labelSpeechMemo: "話し方の補足規則",
    placeholderSpeechMemo: "話し方に書いていない言葉遣いのルール",
    labelThemeColor: "テーマカラー",
    themeColorUnset: "未設定",
    themeColorClear: "未設定に戻す",
    themeColorPickAria: "テーマカラーを選ぶ",
    themeColorHexAria: "テーマカラー（16進数）",
    themeColorInvalid: "テーマカラーは #rrggbb 形式で入力してください。",
    labelFlavorLevel: "特徴の出やすさ",
    flavorLevelNote: "頻度を個別に指定していない特徴に適用されます。",
    traitsExampleNote: "例：褒められると照れて話題をそらす",
    flavorLevelDescriptions: [
      "出さない",
      "ここぞの場面だけ（ごく控えめ）",
      "ここぞの場面だけ",
      "節目に自然に（既定）",
      "頻繁に出す",
      "頻繁に出す（強め）",
    ] as readonly string[],
    traitDisabled: "無効",
    traitFrequencyLabel: "頻度",
    traitFrequencyFollow: "全体に従う",
    traitFrequencyCustom: "全体に従わない",
    traitFrequencyAria: (i: number, v: string) => `反応・振る舞いの特徴${i + 1}の頻度を${v}にする`,
    traitFrequencySliderAria: (i: number) => `反応・振る舞いの特徴${i + 1}の頻度（0〜5）`,
    traitScenesLabel: "出る場面",
    traitSceneAria: (i: number, scene: string, active: boolean) =>
      `反応・振る舞いの特徴${i + 1}の出る場面「${scene}」を${active ? "外す" : "加える"}`,
    traitSceneInputPlaceholder: "場面を自由入力",
    traitSceneInputAria: (i: number) => `反応・振る舞いの特徴${i + 1}の出る場面を自由入力`,
    traitSceneAdd: "追加",
    traitSceneAddAria: (i: number) => `反応・振る舞いの特徴${i + 1}の出る場面を追加`,
    traitScenesLimit: "場面は10件までです。",
    labelVideoNotes: "行動・態度の補足",
    placeholderVideoNotes: "他の欄に書いていない行動や態度の特徴",
    placeholderPortrayalFocus: "例：学生時代、旅に出た直後（空欄なら指定なし）",
    elementKeyAria: (i: number) => `外見の特徴${i + 1}の項目名`,
    elementValueAria: (i: number) => `外見の特徴${i + 1}の内容`,
    elementDeleteAria: (i: number) => `外見の特徴${i + 1}を削除`,
    elementKeyPlaceholder: "項目名（例：髪）",
    elementValuePlaceholder: "内容",
    addElement: "＋ 特徴を追加",
    sectionRelations: "他キャラとの関係",
    relationsNote: "特定の相手に対する関係性・呼び方・接し方を設定します。既定では同席するグループチャットや小説でのみ反映されます。",
    relationsGroupQuickLabel: "このグループの相手からすぐ追加",
    relationsSelectPlaceholder: "登録キャラから選ぶ（または下で自由入力）",
    relationsTargetNamePlaceholder: "相手の名前（自由入力も可）",
    relationsTargetNameAria: (i: number) => `他キャラとの関係${i + 1}の相手名`,
    relationsSelectAria: (i: number) => `他キャラとの関係${i + 1}の登録キャラ選択`,
    relationsAttitudePlaceholder: "関係性・呼び方・接し方・口調の違い（例：敬愛する主君。「殿」と呼び、常に敬語で話す）",
    relationsAttitudeAria: (i: number) => `他キャラとの関係${i + 1}の接し方`,
    relationsAlwaysInclude: "相手が不在でも設定に含める（重要な相手）",
    relationsAlwaysIncludeNote: "主君・家族・相棒など、その場に居なくても常に前提としたい相手向け",
    // 承認画面・差分表示で使う短い表記（生成への入り方は同じ）。
    relationsAlwaysIncludeShort: "不在でも常に含める",
    relationsSameSeatOnly: "同席時のみ",
    relationsTargetLabel: "相手",
    relationsAttitudeLabel: "関係性・呼び方・接し方",
    relationsUnlinkedNote: "名前で照合します",
    relationsDeleteAria: (i: number) => `他キャラとの関係${i + 1}を削除`,
    relationsMoveUpAria: (i: number) => `他キャラとの関係${i + 1}を上へ移動`,
    relationsMoveDownAria: (i: number) => `他キャラとの関係${i + 1}を下へ移動`,
    addRelation: "＋ 関係を追加",
    traitNameAria: (i: number) => `反応・振る舞いの特徴${i + 1}の名前`,
    traitDeleteAria: (i: number) => `反応・振る舞いの特徴${i + 1}を削除`,
    traitNamePlaceholder: "特徴名",
    traitExamplesLabel: "発話例（1行に1件）",
    traitExamplesPlaceholder: "表れたときの台詞",
    traitEnabled: "この特徴を有効にする",
    addTrait: "＋ 特徴を追加",
  },

  // ------------------------------------------------------------ 表示名の変更シート
  renameCharacter: {
    title: "表示名を変更",
    description: "一覧やチャットで表示される名前を変えます。",
    label: "表示名",
    nameRequired: "表示名を入力してください。",
  },

  // ------------------------------------------------------------ カテゴリ管理シート
  categoryManage: {
    title: "カテゴリ管理",
    closeAria: "カテゴリ管理を閉じる",
    description:
      "カテゴリを設定する事で絞り込みが可能になります。",
    newNameLabel: "新しいカテゴリ名",
    namePlaceholder: "例: ゲーム",
    parentLabel: "親カテゴリ",
    topLevelOption: "Root",
    add: "追加",
    adding: "追加中…",
    empty: "まだカテゴリがありません。",
    nameLabel: "カテゴリ名",
    parentNote: "自分自身と自分の子カテゴリは親に選べません。",
    parentDisplay: (name: string | null) => (name != null ? `親: ${name}` : "最上位"),
    unknownParent: "（不明）",
    deleteConfirmPrefix: "削除しますか？",
    deleteChildMoveNote: (dest: string) => `子カテゴリは${dest}の下へ移動します。`,
    deleteDestTop: "最上位",
    deleteDestNamed: (name: string) => `「${name}」`,
    cancelDelete: "やめる",
    editAria: (name: string) => `カテゴリ「${name}」を編集`,
    deleteAria: (name: string) => `カテゴリ「${name}」を削除`,
    nameRequired: "カテゴリ名を入力してください。",
    addFailed: "追加に失敗しました",
  },

  // ------------------------------------------------------------ カテゴリ割り当てシート
  categoryAssign: {
    sheetAria: (name: string) => `${name}のカテゴリを設定`,
    title: (name: string) => `${name}のカテゴリ`,
    description:
      "複数のカテゴリを選べます。",
    blockedByChild: (name: string) => `子カテゴリ「${name}」を選択中のため選べません`,
    currentlyUncategorized: "現在は未分類です（カテゴリ未選択）。",
    setFailed: "設定に失敗しました",
  },

  // ------------------------------------------------------------ 一括取り込みのステータス
  importStatus: {
    running: "取り込み中…",
    runningBanner: (elapsed: string) =>
      elapsed ? `アバター管理から一括取り込み中です…（${elapsed}経過）` : "アバター管理から一括取り込み中です…",
    runningNote: "取り込み中です。完了するまでしばらくお待ちください。この画面を離れても取り込みは続きます。",
    doneBanner: (note: string) => (note ? `${IMPORT_DONE}${note}` : IMPORT_DONE),
    failedBanner: (note: string) => (note ? `${IMPORT_FAILED}${note}` : IMPORT_FAILED),
    doneNote: (note: string) => (note ? note : IMPORT_DONE),
    failedNote: (note: string) => (note ? note : IMPORT_FAILED),
    dismissAria: "取り込み結果の表示を閉じる",
  },

  // ------------------------------------------------------------ 取り込み待ちの承認
  importApproval: {
    stale: "現在の設定と取り込み時の設定が一致するか確認できません。再度取り込んで差分を確認してください。",
    cellText: (count: number) => `取り込み待ちのキャラが${count}人います`,
    cellButton: "確認",
    cellAria: (count: number) => `取り込み待ちのキャラ${count}人の変更を確認する`,
    sheetTitle: "取り込み待ちの確認",
    sheetAria: "取り込み待ちの確認",
    closeAria: "取り込み待ちの確認を閉じる",
    note: "名前を押すと差分が見られます。承認すると変更を取り入れ、却下すると変更しません。",
    approveAll: "全て承認",
    rejectAll: "全て却下",
    approveAllTopAria: "全て承認（上部）",
    rejectAllTopAria: "全て却下（上部）",
    approveAllBottomAria: "全て承認（下部）",
    rejectAllBottomAria: "全て却下（下部）",
    approvingAll: "承認中…",
    rejectingAll: "却下中…",
    approve: "承認",
    reject: "却下",
    approving: "承認中…",
    rejecting: "却下中…",
    itemAria: (name: string) => `${name}の差分を見る`,
    approveAria: (name: string) => `${name}の変更を承認する`,
    rejectAria: (name: string) => `${name}の変更を却下する`,
    loadFailed: "差分を読み込めませんでした",
    approveFailed: "承認に失敗しました",
    rejectFailed: "却下に失敗しました",
    imageFailedNote: (name: string) =>
      `「${name}」は設定を取り入れましたが、画像を取得できませんでした。次回の一括取り込みで付け直しを試みます。`,
    allImageFailedNote: (count: number) =>
      `${count}人は設定を取り入れましたが、画像を取得できませんでした。次回の一括取り込みで付け直しを試みます。`,
    allFailedNote: (names: string[]) => `処理できなかったキャラがいます（${names.join("、")}）。`,
  },

  // ------------------------------------------------------------ カテゴリのアバター管理への反映
  categoryPush: {
    button: "カテゴリをアバター管理へ反映",
    desc: "このアプリで登録したカテゴリ割り当てをアバター管理の同名プロファイルへ適用します。",
    toolRequired: AVATAR_TOOL_REQUIRED,
    running: "反映中…",
    runningBanner: (elapsed: string) =>
      elapsed ? `カテゴリをアバター管理へ反映中です…（${elapsed}経過）` : "カテゴリをアバター管理へ反映中です…",
    runningNote: "反映中です。完了するまでしばらくお待ちください。このシートを閉じても反映は続きます。",
    doneBanner: (note: string) => (note ? `カテゴリの反映が完了しました。${note}` : "カテゴリの反映が完了しました。"),
    failedBanner: (note: string) => (note ? `カテゴリの反映に失敗しました。${note}` : "カテゴリの反映に失敗しました。"),
    started: "反映を開始しました。完了まで少し時間がかかります。",
  },

  // ------------------------------------------------------------ お気に入り
  favorite: {
    add: "お気に入りに登録",
    remove: "お気に入りを解除",
    addDesc: "お気に入り登録をすると、一覧で優先して表示されます",
    removeDesc: "お気に入り登録を解除します",
    saveFailed: "お気に入りの切り替えに失敗しました",
  },

  // ------------------------------------------------------------ レビュー
  review: {
    statusLabels: {
      pending: "処理待ち",
      processing: "見直し中",
      done: "完了（適用済み）",
      no_change: "変更なし",
      failed: "失敗",
      cancelled: "取りやめ",
      good: "グッド",
      auth_wait: "ログイン待ち",
      rate_wait: "制限待ち",
      awaiting_approval: "承認待ち",
      rejected: "却下",
    } as Record<string, string>,
    failReasons: {
      timeout: "タイムアウト（10分以内に見直しが終わりませんでした）",
      pending_timeout: "見直しが始まらないまま時間切れになりました",
      auth_error: "生成に使うAIのログインセッションが切れています。再ログインすると直ります",
      rate_limited: "生成AIの利用上限に達しました",
      quota_exhausted: "Gemini APIのクレジット不足・クォータ枯渇（使用制限）です。クレジットを増やすか上限・課金設定を見直してください",
      generation_error: "生成に失敗しました",
      invalid_json: "見直し結果がJSONとして読み取れませんでした",
      invalid_format: "見直し結果の形式が avatar-profile ではありませんでした",
      name_mismatch: "見直し結果のキャラクター名が対象と一致しませんでした",
      id_mismatch: "見直し結果のプロファイルIDが元のものと変わっていました",
      invalid_profile: "見直し結果から設定を構築できませんでした",
      garbled: "見直し結果に文字化けが含まれていました",
      no_source_json: "元の設定JSONが保持されていないため、見直しできませんでした",
      character_not_found: "キャラクターが見つかりませんでした",
    } as Record<string, string>,
    failFallback: "見直しに失敗しました",
    failWithDetail: (reason: string) => `見直しに失敗しました（${reason}）`,
    mode: "レビューモード",
    panelAria: "レビューの指摘を書く",
    targetLabel: (speakerName: string) => `レビュー対象（${speakerName}の発言）`,
    cancelSelectionAria: "レビューの選択をやめる",
    feedbackLabel: "設定と異なっている点",
    feedbackPlaceholder: "例: 一人称は「私」のはずが「ボク」になっている",
    feedbackRequired: REVIEW_REQUIRED,
    sending: REVIEW_SENDING,
    submit: REVIEW_SUBMIT,
    // バッド選択時の送信ボタンは「要望を送る」と表示する。
    badSubmit: "要望を送る",
    // グッド／バッドの二択: レビュー入力の前に選ばせる。
    verdictPrompt: "この発言はどうでしたか？",
    goodButton: "グッド",
    badButton: "バッド",
    goodButtonAria: "良かった（グッド）として送る",
    badButtonAria: "悪い点がある（バッド）として送る",
    // グッドの理由はプルダウンで選ばせる: 選ぶまで送信できない。
    // 「自分で入力」を選んだ時だけ自由記入欄を出す。
    goodReasonLabel: "良かった理由",
    goodReasonUnselected: "理由を選んでください",
    goodReasonOptions: ["面白い", "素晴らしい", "このキャラっぽい", "丁度いい", "期待を超えた", "自分で入力"],
    goodReasonCustomOption: "自分で入力",
    goodReasonCustomLabel: "良かった点",
    goodReasonPlaceholder: "例: 語尾や一人称が設定通りで、らしさが出ていた",
    goodReasonRequired: "良かった理由を選んでください。",
    goodNote:
      "送信すると良かった点として記録されます。",
    goodRegisteredNotice: REVIEW_GOOD_REGISTERED,
    openHistoryForChar: "このキャラのレビュー履歴",
    panelNote:
      "送信するとAIがキャラ設定を見直します。変更が出たら確認待ちになり、承認すると適用されます。結果と差分、改訂の意図はレビュー履歴に残ります。",
    selectMessageAria: (excerpt: string) => `この発言をレビュー対象に選ぶ: ${excerpt}`,
    registeredNotice: REVIEW_REGISTERED,
    submitFailed: REVIEW_FAILED,
    reviewModeSaveFailed: "レビューモードの切り替えを保存できませんでした。表示を元の状態に戻しました。",
    chatBanner: "レビューモード中です。キャラの発言をタップして選ぶと、設定と違う点を指摘できます。",
    groupBanner:
      "レビューモード中です。キャラの発言をタップして選ぶと設定への指摘ができます。",
    historyButton: "レビュー履歴",
  },

  // ------------------------------------------------------------ レビュー履歴シート
  reviewHistory: {
    title: (name: string) => `${name}のレビュー履歴`,
    closeAria: "レビュー履歴を閉じる",
    description:
      "指摘を受けてAIが見直した結果です。差分があった見直しは承認待ちになり、承認するまで設定に適用されません。",
    empty:
      "まだレビューはありません。レビューモードで指摘をするとここに記録されます。",
    revertFailed: "取り消しに失敗しました",
    articleAria: (date: string) => `レビュー ${date}`,
    revertedBadge: "取り消し済み",
    autoBadge: "自動",
    goodBadge: "グッド",
    badBadge: "バッド",
    goodFeedbackHeading: "良かった理由",
    goodNoReason: "（良かった理由の記入なし）",
    goodNote: "グッドとして記録されました。設定の見直しは行われていません。",
    groupMessage: "グループでの発言",
    chatMessage: "1対1での発言",
    settingsMessage: "設定全体へのレビュー",
    novelMessage: "小説作品からのレビュー",
    novelTargetBody: (body: string) => body || "（対象作品）",
    targetHeading: "対象の発言",
    autoTargetHeading: "今回の利用者のメッセージ",
    autoFeedbackHeading: "自動レビューの方針",
    settingsTargetBody: "（特定の発言ではなく、設定全体へのレビューです）",
    feedbackHeading: "指摘",
    intentHeading: REVIEW_INTENT_HEADING,
    failedNoteSuffix: REVIEW_FAILED_NOTE_SUFFIX,
    failDetailLabel: (detail: string) => `詳細: ${detail}`,
    noChangeNote: REVIEW_NO_CHANGE_NOTE,
    diffHeading: REVIEW_DIFF_HEADING,
    diffEmpty: "（なし）",
    diffDeleted: "（削除）",
    diffBefore: "変更前: ",
    diffAfter: "変更後: ",
    diffChangedPart: "変わった部分",
    diffFullSummary: "変更前・変更後の全文",
    beforeJsonSummary: "変更前の設定JSON全文",
    fullJsonSummary: "再出力された設定JSON全文（変更後）",
    copyJson: "JSONをコピー",
    copied: "コピーしました",
    revertConfirm:
      "この改訂を取り消して、変更前の設定に戻しますか？（この改訂より後の見直しも上書きされます）",
    revertCancel: "やめる",
    revertDo: "取り消す",
    revertButton: "この改訂を取り消す",
    revertedNote: (date: string) => `${date} に取り消され、変更前の設定に戻っています。`,
    rereviewBadge: "再レビュー",
    tidyBadge: "指示書整理",
    autoCreateBadge: "自動作成",
    autoCreateFeedbackHeading: "説明・修正指示",
    tidyFeedbackHeading: "整理の内容",
    awaitingNote:
      "見直しが終わりました。差分と改訂の意図を確認して、承認すると設定に適用されます。",
    // 承認待ちでは差分を一番上に出し、対象・指摘・改訂の意図・生成記録は
    // この見出しの下に折りたたみ（初期状態は閉）で置く。
    detailSectionHeading: REVIEW_DETAIL_HEADING,
    promptResponseHeading: "生成記録",
    approveButton: "承認して適用",
    rejectButton: "却下",
    approveConfirm: "このレビュー結果を設定に適用しますか？",
    rejectConfirm: "このレビュー結果を却下しますか？（設定は変更されません）",
    approveDo: "適用する",
    rejectDo: "却下する",
    approvalCancel: "やめる",
    approveFailed: "承認に失敗しました",
    rejectFailed: "却下に失敗しました",
    rejectedNote: "却下されました。設定は変更されていません。",
    // ------------------------------------------------ 再レビュー欄
    rereviewFeedbackHeading: "再レビューの要望",
    rereviewOpen: "再レビューする",
    rereviewHeading: "再レビュー",
    rereviewDesc:
      "前回の結果が意図通りでなかった時に、前回のレスポンス・改訂の意図・変更内容と対象の発言だけを材料にもう一度見直しを求めます。",
    rereviewFeedbackLabel: "どう直してほしいか",
    rereviewPlaceholder: "例: 一人称は直ったが、語尾まで変わってしまった。語尾は元のままにしてほしい",
    rereviewRequired: "どう直してほしいかを書いてください",
    rereviewSubmit: "再レビューを送る",
    rereviewSending: REVIEW_SENDING,
    rereviewRegistered: "再レビューを登録しました。見直しが終わると、この履歴に結果が追加されます。",
    rereviewFailed: "再レビューの登録に失敗しました",
    revertBeforeButton: "変更前に戻す",
    revertBeforeConfirm:
      "このレビューの変更前に戻しますか？（このレビューより後の見直しも上書きされます）",
  },

  // ------------------------------------------------------------ 発言ごとのレビュー履歴シート
  conversationReviews: {
    messageTitle: "この発言のレビュー履歴",
    messageCloseAria: "この発言のレビュー履歴を閉じる",
    messageDescription:
      "この発言に対して行ったレビューとその結果です。再レビューや変更前に戻す操作もここから行えます。",
    messageEmpty: "この発言に対するレビューはまだありません。",
    messageButtonAria: "この発言のレビュー履歴を見る",
  },

  // ------------------------------------------------------------ レビュー結果の確認待ち（メインページ）
  reviewApproval: {
    cellText: (name: string) => `${name}のレビュー結果の確認待ちです`,
    // 進行中レビュー（見直しが終わるまで）のセル。自動作成の作成中セルと
    // 同じく青地で、承認待ちの赤セルと区別する。種別ごとに何をしているか
    // を示し、ログイン待ち・制限待ちは理由を添える（自動作成セルと同じ
    // 文面の形）。
    reviewingCell: (name: string) => `「${name}」をレビュー中です`,
    reviewingCellAuthWait: (name: string) => `「${name}」をレビュー中です（ログイン待ち）`,
    reviewingCellRateWait: (name: string) => `「${name}」をレビュー中です（制限待ち）`,
    settingsReviewingCell: (name: string) => `「${name}」の設定全体をレビュー中です`,
    settingsReviewingCellAuthWait: (name: string) => `「${name}」の設定全体をレビュー中です（ログイン待ち）`,
    settingsReviewingCellRateWait: (name: string) => `「${name}」の設定全体をレビュー中です（制限待ち）`,
    novelReviewingCell: (name: string) => `小説レビューで「${name}」の設定を見直し中です`,
    novelReviewingCellAuthWait: (name: string) => `小説レビューで「${name}」の設定を見直し中です（ログイン待ち）`,
    novelReviewingCellRateWait: (name: string) => `小説レビューで「${name}」の設定を見直し中です（制限待ち）`,
    rereviewingCell: (name: string) => `「${name}」を再レビュー中です`,
    rereviewingCellAuthWait: (name: string) => `「${name}」を再レビュー中です（ログイン待ち）`,
    rereviewingCellRateWait: (name: string) => `「${name}」を再レビュー中です（制限待ち）`,
    tidyingCell: (name: string) => `「${name}」の設定を指示書に沿って整理中です`,
    tidyingCellAuthWait: (name: string) => `「${name}」の設定を指示書に沿って整理中です（ログイン待ち）`,
    tidyingCellRateWait: (name: string) => `「${name}」の設定を指示書に沿って整理中です（制限待ち）`,
    cellButton: "確認",
    cellAria: (name: string) => `${name}のレビュー結果を確認する`,
    sheetTitle: (name: string) => `${name}のレビュー結果`,
    sheetAria: (name: string) => `${name}のレビュー結果の確認`,
    closeAria: "レビュー結果の確認を閉じる",
    note: "承認するとこの変更が設定に適用されます。",
    approveButton: "承認して適用",
    rejectButton: "却下",
    // 承認ボタンはウィンドウの上下に置くため、読み上げ名で区別する。
    // 却下は下部にだけ置く。
    approveButtonTopAria: "承認して適用（上部）",
    approveButtonBottomAria: "承認して適用（下部）",
    rejectButtonBottomAria: "却下（下部）",
    approving: "適用中…",
    rejecting: "却下中…",
    approveFailed: "承認に失敗しました",
    rejectFailed: "却下に失敗しました",
    feedbackHeading: "指摘",
    tidyFeedbackHeading: "整理の内容",
    targetHeading: "対象の発言",
    settingsTargetBody: "（特定の発言ではなく、設定全体へのレビューです）",
    novelTargetBody: (body: string) => body || "（対象作品）",
  },

  // ------------------------------------------------------------ 小説の完成通知（メインページ）
  novelCompletion: {
    cellText: (title: string) => `小説「${title}」が完成しました！`,
    cellButton: "開く",
    cellAria: (title: string) => `小説「${title}」を開く`,
    dismissAria: (title: string) => `小説「${title}」の完成通知を閉じる`,
  },

  // ------------------------------------------------------------ 自動レビューの結果（会話画面）
  autoReview: {
    resultButton: "レビュー結果",
    resultButtonAria: "この回の自動レビューの結果を見る",
    resultTitle: "自動レビューの結果",
    closeAria: "自動レビューの結果を閉じる",
    statusLabels: {
      pending: "実行待ち",
      processing: "実行中",
      done: "変更あり",
      no_change: "変更なし",
      failed: "失敗",
      cancelled: "取りやめ",
      awaiting_approval: "承認待ち",
      rejected: "却下",
    } as Record<string, string>,
    waitingNote: "まだ見直しが終わっていません。終わると結果がここに表示されます。",
    noChangeNote: REVIEW_NO_CHANGE_NOTE,
    failedNoteSuffix: REVIEW_FAILED_NOTE_SUFFIX,
    intentHeading: REVIEW_INTENT_HEADING,
    diffHeading: REVIEW_DIFF_HEADING,
    revertedNote: "この改訂はレビュー履歴から取り消されています。",
    historyHint: "差分の詳細と取り消しは、各キャラのレビュー履歴から行えます。",
  },

  // ------------------------------------------------------------ 再生成（レビューモード）
  regen: {
    button: "再生成",
    buttonAria: (hasHistory: boolean) => (hasHistory ? "この生成を再生成する" : "この生成を再生成する"),
    historyButton: "再生成履歴",
    runningLabel: "再生成中…",
    sheetTitle: "再生成",
    sheetAria: "再生成の設定",
    sheetDesc:
      "今のキャラクター設定を使い、元の生成の時と同じ条件でもう一度生成します。結果は再生成履歴に保存されます。",
    countLabel: "再生成の回数",
    countAria: "再生成の回数",
    countSuffix: (n: number) => `${n}回`,
    slotHeading: (i: number) => `${i + 1}回目の生成`,
    engineLabel: "AI",
    engineAria: (i: number) => `${i + 1}回目の生成で使うAI`,
    modelLabel: "モデル",
    modelAria: (i: number) => `${i + 1}回目の生成で使うモデル`,
    engineClaude: "Claude",
    engineMuse: "Muse",
    engineCopilot: "GitHub Copilot",
    engineCodex: "Codex CLI",
    engineGemini: "Gemini",
    engineAntigravity: "Antigravity CLI",
    start: "生成",
    starting: "開始中…",
    startFailed: "再生成を開始できませんでした",
    historyTitle: "再生成履歴",
    historyAria: "再生成履歴",
    historyDesc:
      "1回目の生成と、再生成されたテキストの一覧です。「選び直す」を押すと、そのテキストがこの生成として反映されます。",
    originalLabel: "1回目の生成",
    regenLabel: (n: number) => `再生成 ${n}回目`,
    adoptedBadge: "採用中",
    orphanedBadge: "対象が破棄済み",
    failedLabel: "失敗",
    pendingLabel: "生成待ち",
    processingLabel: "生成中",
    authWaitLabel: "ログイン待ち（生成AIのログイン切れで保留中。再ログイン後に自動で再開します）",
    rateWaitLabel: "制限待ち（生成AIの使用量上限で保留中。リセット後に自動で再開します）",
    cancelledLabel: "キャンセル",
    nonIsolatedNote: "（分離されていない生成）",
    contextSnapshot: "文脈: スナップショット",
    contextLog: "文脈: ログから復元",
    choicesHeading: "次の返事の候補",
    adopt: "選び直す",
    adopting: "反映中…",
    adoptFailed: "選び直しに失敗しました",
    empty: "まだ再生成の履歴がありません。",
    loadFailed: "再生成履歴の読み込みに失敗しました。",
    confirmTitle: "続きのテキストは破棄されます",
    confirmBody: (messages: number, batches: number) =>
      `この生成より後の続き（${messages}件の発言・${batches}件の生成分）は破棄されます。破棄した内容は元に戻せません。`,
    confirmActiveNote: "続きの範囲で処理中・待機中の生成は取り消されます。",
    confirmDo: "破棄して選び直す",
    confirmCancel: "やめる",
    deleteButton: "削除",
    deleteAria: "この生成とその後の会話を削除する",
    deleteTitle: "この生成とその後の会話を削除",
    deleteBody: (messages: number, batches: number) =>
      `この生成と、その後の会話（${messages}件の発言・${batches}件の生成分）をすべて削除します。削除した内容は元に戻せません。`,
    deleteActiveNote: "処理中・待機中の生成は取り消されます。",
    deleteDo: "削除する",
    deleting: "削除中…",
    deleteFailed: "削除に失敗しました",
  },

  // ------------------------------------------------------------ ホーム（一覧）
  home: {
    tabListAria: "チャットの種類",
    tabPersonal: "個人",
    tabGroup: "グループ",
    tabNovel: "小説",
    charactersSectionAria: "個人チャット",
    addCharacter: "追加",
    other: "設定",
    otherMenuAria: "設定メニュー",
    otherMenuTitle: "設定",
    exportCharacters: "キャラ情報を出力",
    exportCharactersDesc: "キャラクターを選んで、設定JSONをファイルに書き出します",
    categoryManageDesc: "カテゴリの追加・名前変更・削除と、親子関係の設定をします",
    sortLabel: "並び替え",
    searchLabel: "キャラ名で検索",
    searchPlaceholder: "キャラ名で検索",
    searchEmpty: "検索に一致するキャラクターはいません。",
    sortNewest: "更新順",
    sortGojuon: "五十音順",
    sortCategory: "カテゴリ順",
    openChatAria: (name: string, unread: number, autoRemaining: number = 0) =>
      `${name}とのチャットを開く${unread > 0 ? `（未読の返信${unread}件）` : ""}${autoRemaining > 0 ? `（自動投稿の残り${autoRemaining}回）` : ""}`,
    favoriteMarkAria: "お気に入り",
    settingsAria: (name: string) => `${name}の設定`,
    noCharacters:
      "まだキャラクターがいません。「キャラクターを追加」から作成するか、アバター管理から一括取り込みできます。",
    bulkImport: "アバター管理から一括取り込み",
    bulkImportDesc: "アバター総合管理の現在のプロファイルをまとめて取り込みます。新規キャラは登録され、既存キャラの変更は取り込み待ちになります",
    bulkImportToolRequired: AVATAR_TOOL_REQUIRED,
    importStarted:
      "取り込みを開始しました。反映まで少し時間がかかります。この画面は自動で更新されます。",
    importStartedShort: "取り込みを開始しました。反映まで少し時間がかかります。",
    // キャラが居ない時の大きな追加ボタン。行き先は上部の「追加」と同じ。
    addCharacterFull: "キャラクターを追加",
    categoryFilterEmpty:
      "このカテゴリのキャラクターはいません。キャラの設定メニュー「カテゴリを設定」から分類できます。",
    groupsSectionAria: "グループチャット",
    createGroup: "追加",
    noGroups:
      "グループはまだありません。",
    favoritesOnly: "お気に入りのみ",
    favoritesOnlyEmpty:
      "お気に入りのグループはまだありません。一覧の「⋯」やグループの設定からお気に入りに登録できます。",
    favoritesOnlyEmptyCharacters:
      "お気に入りのキャラクターはまだありません。一覧の「⋯」やキャラの設定からお気に入りに登録できます。",
    openGroupAria: (name: string, unread: number, autoRemaining: number = 0, scheduled: boolean = false) =>
      `グループ「${name}」を開く${unread > 0 ? `（未読の返信${unread}件）` : ""}${autoRemaining > 0 ? `（自動投稿の残り${autoRemaining}回）` : ""}${scheduled ? "（スケジュールが設定されています）" : ""}`,
    groupMenuAria: (name: string) => `グループ「${name}」のメニュー`,
    groupMenuTitle: (name: string) => `グループ「${name}」`,
    groupDelete: "削除",
    groupDeleteDesc: GROUP_DELETE_DESC,
    groupDeleteFailed: "グループの削除に失敗しました",
    groupDissolved: "解散済み（ログの閲覧のみ）",
    // 一覧（個人・グループ共通）で「自動設定」が有効で、自動投稿の
    // 残り回数が1回以上ある行に付ける表示。文字ではなくリピート
    // アイコンと残り回数の数字で示すため、これは読み上げ・
    // ツールチップ用の文言。残りが0になった行にはバッジも枠色も
    // 付けず、通常表示に戻す。
    autoBadgeAria: (remaining: number) => `自動投稿の残り${remaining}回`,
    // グループ一覧で、そのグループを対象にするスケジュールが1個以上ある
    // グループの行に付ける表示。文字ではなく青い時計アイコンで示すため、
    // これは読み上げ・ツールチップ用の文言。自動のバッジと併記できる。
    scheduleBadgeAria: "スケジュールが設定されています",
    prevPage: "前のページ",
    nextPage: "次のページ",
    pageIndicator: (page: number, count: number, total: number) =>
      `${page} / ${count} ページ（全${total}件）`,
    footerNote:
      "発言を送るとAIが自動で返信を書きます（数分かかることがあります）。",
    globalSettingsAria: "全体設定",
    globalSettingsHeading: "全体設定",
    notifyReply: "返信が届いたらMuseに通知する",
    notifyReplyDesc:
      "ONにするとキャラからの返信が届いた時に、Museからメッセージが送られます。",
    notifyError: "エラーが出た時にMuseに通知する",
    notifyErrorDesc:
      "ONにすると、ログイン切れや形式エラーなどで処理が止まり、確認が必要になった時に、Museからメッセージが送られます。自動で再試行・修正している間は送られません。",
    advanced: "上級者向け",
    promptsButton: "プロンプトを見る",
    replyEngine: "返信を考えるAI",
    replyEngineDesc:
      "すべてのチャットの返信生成・小説の生成に使うAIです。自動の議題作成には影響しません。",
    polishAfterGeneration: "生成後に推敲する",
    polishAfterGenerationDesc:
      "ONにすると、返信の生成後にフォーマットや文章の破綻、キャラ設定との矛盾などをチェックして補正します。生成に時間がかかります。",
    engineClaude: "Claude",
    engineMuse: "Muse",
    engineCopilot: "GitHub Copilot",
    engineCodex: "Codex CLI",
    engineGemini: "Gemini",
    engineAntigravity: "Antigravity CLI",
    claudeModel: "Claudeのモデル",
    copilotModel: "Copilotのモデル",
    codexModel: "Codexのモデル",
    geminiModel: "Geminiのモデル",
    antigravityModel: "Antigravity CLIのモデル",
    engineClaudeCaution:
      "Claudeの契約とClaude Codeへのログインが必要です。普段の会話とは別に、キャラ設定と会話履歴を分けて渡します。長文の生成では契約の利用枠を多く消費し、上限に達すると枠が回復するまで生成が止まります。",
    engineMuseCaution:
      "現在のMuseが直接生成するため、別のサービスへのログインやAPIキーの設定は不要です。キャラ設定や会話履歴が要約されて伝わる場合があり、細かな口調や関係性の再現に影響することがあります。",
    engineCopilotCaution:
      "Copilot CLIにログインすると、契約に応じてGPT・Claude・Geminiなどを選べます。キャラ設定と会話履歴はまとめて渡します。長文の生成では月ごとのAIクレジットを多く消費します。",
    engineCodexCaution:
      "Codex CLIにログインすると、ChatGPTの契約枠でGPT系モデルを使えます。キャラ設定と会話履歴は分けて渡します。長文の生成では利用枠を多く消費し、上限に達すると枠が回復するまで生成が止まります。",
    engineAntigravityCaution:
      "Antigravity CLIにログインすると、Google AI Proなどの契約枠でGemini系モデルを使えます。キャラ設定と会話履歴はまとめて渡します。利用枠は5時間ごとに回復し、週の上限もあります。超過分の有料クレジットは使いません。",
    engineGeminiCaution:
      "Gemini APIへの接続設定が必要です。キャラ設定と会話履歴を分けて渡します。従量課金では思考トークンも料金に含まれ、無料枠では入力と返答が製品改善に使われる場合があります。Web検索はAPIキーを直接使う場合のみ有効です。",
    globalSettingsSaveFailed: "設定の保存に失敗しました。もう一度お試しください。",
    // 連携先が未設定の時だけ、全体設定にこの見出しと依頼文を出す
    // （連携のON/OFFは無く、設定済みなら何も出さない）。
    avatarLink: "アバター管理との連携",
    avatarToolRequired: AVATAR_TOOL_REQUIRED,
    // 未接続時のMuseへの依頼文は全体設定のこの表示だけに出す。
    // 一括取り込み・カテゴリ反映など他の導線は短い理由文のまま。
    // 依頼文は、そのままMuseへ送っても誤解されない形にする
    // （連携先の特定と設定、見つからない場合の提案まで含める）。
    avatarLinkToolRequired:
      "アバター管理ツールがこの環境に接続されていません。Museに「キャラクターチャットのアバター管理との連携が使えるよう、この環境のアバター管理Spaceを特定して連携先として設定して。見つからない場合はどうすればよいか提案して」と頼んでください。",
    groupAutoDelete: "古いグループチャットを自動削除",
    groupRetention: "チャット保持期間",
    groupRetentionPeriod: "保持期間",
    groupRetentionDesc:
      "設定した期間を過ぎたグループは、会話・生成記録・関連する全体ログ・音声も含めて削除されます。お気に入りは消えません。",
    groupRetentionDays: (days: number) => `${days}日`,
    themeColor: "テーマカラー",
    themeColorDesc: "システム全体の色を変更します。",
    themeColorDefault: "デフォルト",
    themeColorLight: "ライト1",
    themeColorLight2: "ライト2",
    themeColorDark: "ダーク1",
    themeColorDark2: "ダーク2",
    logsLink: "履歴（全体ログ）",
    deleteCharacterTitle: (name: string) => `${name}を削除しますか？`,
    deleteCharacterBody:
      "1対1の会話、生成・再生成記録、関連する全体ログ、レビュー履歴、音声も削除されます。参加グループからは除外され、過去の発言は名前を残して保持されます。",
  },

  // ------------------------------------------------------------ 生成AIの選択（全体設定・小説・再生成で共用）
  // モデル名の自由入力と、未導入・未ログイン・ログイン切れの赤色警告。
  // 警告文は engine-picker.tsx が engine_status から
  // 選んで出す。選択自体は禁止しないため、文言も警告に留める。
  enginePicker: {
    modelLabel: "モデル",
    customOption: "その他（モデル名を直接入力）",
    customPlaceholder: "モデル名を直接入力",
    customAria: "モデル名（自由入力）",
    customRequired: "モデル名を入力してください。",
    customInvalid: "使えるのは英数字と . _ - / : @ + だけです（100文字まで、先頭は英数字）。",
    // 警告文の依頼文は、そのままMuseへ送っても誤解されない形にする。
    // 「○○を設定して」だけだと、アプリ側でそのAIを選択する依頼と
    // 取り違えられるため、何が足りないか（導入／ログイン／再ログイン／
    // APIキー）と目的（キャラクターチャットの生成に使う）を明記する。
    engineNames: {
      claude: "Claude Code",
      copilot: "GitHub Copilot CLI",
      codex: "Codex CLI",
      gemini: "Gemini",
      antigravity: "Antigravity CLI",
    } as Record<string, string>,
    notInstalled: (name: string) =>
      `${name}がこの環境に導入されていません。Museに「キャラクターチャットの生成に使えるよう、${name}を導入してログインまで済ませて」と頼んでください。`,
    notLoggedIn: (name: string) =>
      `${name}にログインしていません。Museに「キャラクターチャットの生成に使えるよう、${name}へログインして設定して」と頼んでください。`,
    authExpired: (name: string) =>
      `${name}のログインが切れています。Museに「キャラクターチャットの生成に使えるよう、${name}へ再ログインして」と頼んでください。`,
    // Gemini はログインではなくAPIキー方式のため、警告文を分ける。
    geminiNotSet:
      "Gemini APIキーが設定されていません。Museに「キャラクターチャットの生成に使えるよう、Gemini APIキーを設定して」と頼んでください。",
    geminiAuthExpired:
      "Gemini APIキーが無効です。Museに「キャラクターチャットの生成に使えるよう、Gemini APIキーを設定し直して」と頼んでください。",
  },

  // ------------------------------------------------------------ スケジューリング
  schedule: {
    weekdayLabels: ["日", "月", "火", "水", "木", "金", "土"],
    freqDaily: "毎日",
    freqWeekly: (days: string) => `毎週 ${days}`,
    targetExisting: GROUP_TARGET_NAME,
    targetMissing: "（対象グループなし）",
    targetNew: "毎回新規チャット",
    drawFromCategories: (min: number, max: number) => `カテゴリから${min}〜${max}人を抽選`,
    drawFromAll: (min: number, max: number) => `全キャラから${min}〜${max}人を抽選`,
    mobsOn: "モブあり",
    narrationOn: "ナレーションあり",
    searchOn: "Web検索あり",
    topicStartOn: "冒頭に議題を自動投稿",
    sectionAria: "スケジューリング",
    heading: "スケジューリング",
    create: SCHEDULE_CREATE,
    description:
      "決まった時刻になると、対象のグループチャットで会話が始まります。",
    loadFailed: "スケジュールの読み込みに失敗しました。",
    empty: "まだスケジュールがありません。「スケジュールを作成」から追加できます。",
    enabledAria: (name: string) => `スケジュール「${name}」の有効・無効`,
    enabled: "有効",
    disabled: "無効",
    toggleFailed: "切り替えに失敗しました",
    deleteTitle: (name: string) => `スケジュール「${name}」を削除しますか？`,
    deleteBody: "このスケジュールでの自動生成は止まります。作成済みのグループや履歴は残ります。",
  },

  // ------------------------------------------------------------ スケジュール作成・編集シート
  scheduleEdit: {
    titleEdit: "スケジュールを編集",
    titleCreate: SCHEDULE_CREATE,
    nameLabel: "スケジュール名（必須）",
    namePlaceholder: "例: 朝の雑談",
    enableLabel: "このスケジュールを有効にする",
    frequencyHeading: "生成スケジュール",
    frequencyAria: "頻度",
    freqDaily: "毎日",
    freqWeekly: "毎週",
    weekdaysAria: "曜日（複数選択可）",
    weekdayAria: (label: string) => `曜日: ${label}`,
    timesHeading: "生成時刻（複数選択可）",
    timeAria: (i: number) => `生成時刻${i + 1}`,
    timeDeleteAria: (i: number) => `生成時刻${i + 1}を削除`,
    addTime: "＋ 時刻を追加",
    targetHeading: "対象",
    targetTypeAria: "対象の種類",
    targetExistingLabel: "既存のグループチャット",
    targetExistingDesc:
      "選んだグループの設定を使って、その中で会話を生成します",
    targetNewLabel: "毎回新規チャット",
    targetNewDesc: "実行のたびに新しいグループを作り、カテゴリから抽選したキャラで会話を生成します",
    targetGroupLabel: "対象のグループチャット",
    targetGroupPlaceholder: "選んでください",
    targetGroupNote:
      "なりきり設定が有効なグループでも選べます。スケジュールによる会話ではなりきり設定を無視します。",
    targetGroupUnavailable: (name: string) => `${name}（現在は対象に選べません）`,
    unknownGroup: "（不明なグループ）",
    drawCategoriesTitle: "抽選するカテゴリ",
    gaugesTitle: "友好度・トーン",
    drawCategoriesNote:
      "指定なしでは全キャラが対象です。カテゴリを選んだ場合は、そのカテゴリ（子カテゴリを含む）に属するキャラクターの中から抽選します。",
    noCategorySelected: "指定なし＝全キャラが対象です",
    membersLabel: "人数",
    minMembersAria: "人数の最小",
    maxMembersAria: "人数の最大",
    autoTopicStartLabel: "冒頭に議題を自動投稿",
    autoTopicStartNote:
      "オンにすると、会話の冒頭で自動ボタンが押されたときと同じ様に議題を生成して投稿します。",
    automationSettingsButton: "自動化の設定",
    mobNarrationTitle: "モブ・ナレーション・Web検索",
    mobNarrationNote: "作成されるグループに引き継がれます。",
    flavorsTitle: "フレーバー",
    flavorsNote:
      "ここで指定したフレーバー一式が、作成されるグループへそのまま引き継がれます。",
    nameRequired: "スケジュール名を入力してください。",
    timeRequired: "生成時刻を1つ以上入れてください。",
    weekdayRequired: "曜日を1つ以上選んでください。",
    targetGroupRequired: "対象のグループチャットを選んでください。",
    membersRangeError: "人数の最小は最大以下にしてください。",
    create: "作成する",
  },

  // ------------------------------------------------------------ 小説
  novel: {
    sectionAria: "小説",
    createButton: "新規作成",
    sortLabel: "並び替え",
    sortNewest: "新しい順",
    sortOldest: "古い順",
    sortRecentlyRead: "最近読んだ順",
    sortGojuon: "五十音順",
    empty: "まだ作品がありません。「新規作成」から最初の作品を作れます。",
    // キャラが居ない間は「新規作成」をグレーアウトするため、案内も差し替える。
    emptyNoCharacters: "まだ作品がありません。先にキャラクターを追加してください。",
    listLoadFailed: "作品一覧の読み込みに失敗しました。",
    statusLabels: {
      planning: "構想中",
      researching: "リサーチ中",
      reviewing: "レビュー中",
      waiting: "執筆待ち",
      writing: "執筆中",
      paused: "一時停止",
      polishing: "推敲中",
      done: "完成",
    } as Record<string, string>,
    workLabels: {
      plan: "構想生成",
      plan_chapter: "構想生成（章別シーン割り）",
      plan_critique: "構想の批評",
      style_design: "作品の文体設計",
      continuity: "状態記録・整合性検査",
      plan_review: "構想の再生成",
      research: "リサーチ",
      pre_research: "事前リサーチ",
      material: "執筆用資料の生成",
      scene: "シーン生成",
      summary: "要約生成",
      polish_overall: "推敲（全体チェック）",
      polish_style: "推敲（文体チェック）",
      polish_fix: "推敲（修正）",
      blurb: "紹介文の生成",
      cover: "表紙画像の生成",
    } as Record<string, string>,
    workStatus: (label: string) => `生成中: ${label}`,
    // ログイン待ち・制限待ちは、止まっている理由（どのAIの認証／
    // 使用量上限か）まで出す。Gemini はログインではなくAPIキー方式の
    // ため「APIキー認証待ち」と言い分ける。engineName が空の時は
    // 従来の汎用表示に倒す。
    workAuthWait: (label: string, engineName: string, gemini: boolean) =>
      gemini
        ? `APIキー認証待ち: ${label}（GeminiのAPIキーを設定し直すと自動で再開します）`
        : engineName
          ? `ログイン待ち: ${label}（${engineName}へ再ログインすると自動で再開します）`
          : `ログイン待ち: ${label}（再ログイン後に自動で再開します）`,
    workRateWait: (label: string, when: string, engineName: string) =>
      engineName
        ? when
          ? `制限待ち: ${label}（${engineName}の使用量上限のため、${when}に自動で再開します）`
          : `制限待ち: ${label}（${engineName}の使用量上限のリセット後に自動で再開します）`
        : when
          ? `制限待ち: ${label}（${when}に自動で再開します）`
          : `制限待ち: ${label}（使用量上限のリセット後に自動で再開します）`,
    workPending: (label: string) => `生成待ち: ${label}`,
    authWaitList: (engineName: string, gemini: boolean) =>
      gemini ? "Gemini APIキー認証待ち" : engineName ? `${engineName} ログイン待ち` : "ログイン待ち",
    rateWaitList: (when: string, engineName: string) =>
      engineName
        ? when
          ? `${engineName}の使用量上限で制限待ち（${when} 再開予定）`
          : `${engineName}の使用量上限で制限待ち`
        : when
          ? `制限待ち（${when} 再開予定）`
          : "制限待ち",
    progress: (done: number, total: number) => `${done} / ${total} シーン`,
    // 完成した作品では全シーンが揃っているため、進捗ではなくシーン数
    // だけを示す（一覧・作品ページの本文欄で使う）。
    progressDone: (total: number) => `${total} シーン`,
    nextRun: (label: string) => `次回生成: ${label}`,
    needsAttention: "要対応",
    retryWait: "再試行待ち",
    // 構想が出来上がり、利用者の確認・操作を待っている作品にだけ付ける
    // 目立つバッジ（チャット一覧の未読バッジ相当）。生成中（未完了の仕事が
    // ある間）や要対応の作品には付けない。判定はサーバ側の
    // awaiting_confirmation（status=reviewing かつ未完了の仕事なし かつ
    // 要対応でない）が正。
    awaitingConfirmation: "確認待ち",
    openNovelAria: (title: string, awaiting: boolean) =>
      awaiting ? `${title}を開く（確認待ち）` : `${title}を開く`,
    favoriteAria: (title: string, fav: boolean) => `「${title}」を${fav ? "お気に入りから外す" : "お気に入りにする"}`,
    untitled: "（タイトル未定）",
    // 作成画面
    createTitle: "小説を新規作成",
    createHeading: "新規作成",
    mainCharacters: "メインの登場人物",
    mainCharactersDesc: "登録キャラクターから選びます（最大16人）。他に物語に必要な人物は、構想の時にAIが追加します。",
    mainCharactersEmpty: "キャラクターがまだ登録されていません。",
    charactersLoading: "キャラクターを読み込み中…",
    discardInputConfirm: "復帰した入力途中の内容をすべて消しますか？",
    selectedCount: (n: number) => `${n}人選択中（最大16人）`,
    searchCharacters: "キャラ名で検索",
    length: "長さ",
    lengthTiers: {
      scene: "シーン級",
      short: "短編",
      medium: "中編",
      long: "長編",
    } as Record<string, string>,
    // 作成フォームの長さ選択肢に添える目標文字数の目安。区分ごとの既定の
    // 目標（サーバ側の区分ラベルと同値）。長編は下限と構想方式を併記する。
    // 概要など区分名だけを出す場所では使わない。
    lengthTierTargets: {
      scene: "〜2,000字",
      short: "〜10,000字",
      medium: "〜30,000字",
      long: "30,000字～ シーン別構想",
    } as Record<string, string>,
    // 完成した作品では、区分名の後ろに本文の実文字数（生成済みシーンの
    // 本文合計）を付けて表示する（例: 中編（12,345文字））。
    lengthTierWithChars: (label: string, chars: number) => `${label}（${chars.toLocaleString("ja-JP")}文字）`,
    targetChars: "目標文字数（任意・上限なし）",
    targetCharsPlaceholder: "例: 15000",
    theme: "テーマ",
    themeUnspecified: "未指定（AIに任せる）",
    seed: "物語の種（任意）",
    seedPlaceholder: "舞台、描きたい出来事など。未入力の場合はメインキャラとテーマからAIが提案します",
    style: "文体",
    stylePresets: {
      objective: { label: "客観的", desc: "感情表現を抑え、事実と状況を正確に伝える文章。出来事の経緯や設定の説明が明快で、誰の目線にも寄りすぎない" },
      emotional: { label: "叙情的", desc: "情景描写と感情の機微を豊かに描く文章。比喩や感覚的な表現が多く、余韻のある読み味になる" },
      subjective: { label: "主観的", desc: "視点キャラの内面と感覚に密着した文章。そのキャラがどう感じ、どう受け取ったかを中心に進む" },
      minimal: { label: "ミニマル", desc: "短い文で描写を削ぎ落とした文章。説明を最小限にし、行間と余白で見せる" },
    } as Record<string, { label: string; desc: string }>,
    viewpoint: "視点",
    viewpointCharacter: "視点キャラ",
    viewpointUnspecified: "特定しない",
    viewpointMissing: "視点キャラを選び直してください",
    styleRecommended: "おすすめ",
    personFirst: "一人称",
    personThird: "三人称",
    interval: "生成間隔",
    intervalImmediate: "都度生成（前のシーンが終わったらすぐ次へ）",
    intervalMinutes: "時間単位",
    intervalWeekly: "曜日・時刻指定",
    intervalMinutesOptions: { "5": "5分", "30": "30分", "60": "1時間", "360": "6時間", "720": "12時間", "1440": "24時間" } as Record<string, string>,
    weekdays: ["日", "月", "火", "水", "木", "金", "土"],
    intervalNotNeeded: "シーン級は一括生成のため、生成間隔は指定しません",
    skipPolish: "推敲をカットする",
    skipPolishDesc: "本文を書き終えたら推敲を省いて完成にします。トークン消費は減りますが文章の正確さが下がることがあります。",
    autoPolish: "自動推敲",
    polishSkipped: "自動推敲をカットして完成しました。",
    skipReview: "構想レビューをスキップ",
    skipReviewDesc: "構想が揃った時点で、確認を待たず自動で確定して執筆へ進みます。",
    aiSetting: "生成に使うAI",
    aiFollowGlobal: "全体設定に従う",
    aiClaude: "Claude",
    aiMuse: "Muse",
    aiCopilot: "GitHub Copilot",
    aiCodex: "Codex CLI",
    aiGemini: "Gemini",
    aiAntigravity: "Antigravity CLI",
    createSubmit: "構想を作る",
    creating: "作成中…",
    errNoCharacter: "メインの登場人物を1人以上選んでください",
    errTooManyCharacters: "メインの登場人物は最大16人です",
    errWeekly: "曜日を1つ以上と時刻を指定してください",
    createFailed: "作成に失敗しました",
    // 作品画面
    backToList: "一覧へ戻る",
    detailLoadFailed: "作品の読み込みに失敗しました。",
    // 作品ページの段階表示（上部を先に表示し、残りは読み込み次第表示）。
    detailSectionsLoading: "続きを読み込み中…",
    detailSectionsLoadFailed: "続きの読み込みに失敗しました。",
    titleEditAria: "タイトルを書き直す",
    titleSave: "保存",
    titleCancel: "やめる",
    failBanner: (stage: string, reason: string) => `生成が止まっています（${stage}）。${reason}`,
    retryButton: "再試行する",
    skipButton: "スキップして先へ進む",
    skipConfirmTitle: "この工程をスキップしますか",
    skipConfirmBody: "スキップした範囲は推敲履歴・履歴に記録されます。本文は変更されません。推敲のチェックは後から再点検できます。",
    skipDo: "スキップする",
    missingCharactersTitle: "確定前に削除されたキャラクターが含まれています",
    missingCharactersBody: "この作品は停止しています。作品の設定から該当キャラを外す／差し替えてください。AI追加キャラの場合は、構想レビューで削除や差し替えを指摘しても復帰できます。",
    confirmPlanButton: "構想を確定する",
    confirming: "確定中…",
    generateNowButton: "続きを今すぐ生成",
    pauseButton: "一時停止",
    resumeButton: "生成を再開",
    planHeading: "構想",
    planOverviewHeading: "概要",
    planVersion: (v: number, when: string) => `第${v}版（${when}）`,
    planTitleDraft: "タイトル案",
    synopsis: "あらすじ",
    ending: "結末",
    viewpointLabel: "視点",
    planCharacters: "登場キャラ一覧",
    charMain: "メイン",
    charAdded: "AI追加",
    charReason: (r: string) => `追加理由: ${r}`,
    charDeleted: "（削除済み）",
    chaptersHeading: "章立て",
    // 章タイトル自体に「第N章」の表記が含まれている場合は二重になるため、
    // 表示時にタイトル先頭の章数表記を取り除く（「第1章「第1章 名前」」→
    // 「第1章「名前」」）。漢数字の「第一章」のようなタイトル自体は対象外。
    // 取り除いた結果が空になる場合は元のタイトルをそのまま使う。
    chapterDesign: (no: number, title: string) => {
      const stripped = title.replace(/^第[0-9０-９]+章[\s　]*[：:]?[\s　]*/, "").trim();
      return `第${no}章「${stripped || title}」`;
    },
    planReasoningHeading: "なぜこの話にしたか",
    planDisclosuresHeading: "開示の設計",
    disclosureKnownFrom: (s: string) => `語り手が知る時期: ${s}`,
    disclosureFalseBelief: (s: string) => `それまでの誤った理解: ${s}`,
    scenesHeading: "シーン割り",
    sceneDesign: (no: number) => `シーン${no}`,
    scenePurpose: (p: string) => `目的: ${p}`,
    scenePlaceTime: (p: string) => `場所と時間: ${p}`,
    sceneTurning: (p: string) => `転換点: ${p}`,
    sceneTargetChars: (n: number) => `目安 ${n}字`,
    sceneTimeline: (s: string) => `時間軸: ${s}`,
    sceneSourceFacts: (s: string) => `採用資料の事実: ${s}`,
    sceneBelief: (s: string) => `語り手が信じていること: ${s}`,
    sceneErrand: (s: string) => `まだ済んでいない用事: ${s}`,
    styleDesignHeading: "作品の文体設計",
    sceneDrive: (v: string) => `動機・葛藤：${v}`,
    sceneShift: (v: string) => `感情や関係の変化：${v}`,
    scenePace: (v: string) => `緩急：${v}`,
    sceneSurroundings: (s: string) => `今、目の前にあるもの: ${s}`,
    // シーン生成の対象範囲。
    sceneRange: (nos: number[]) =>
      nos.length === 0 ? "" : nos.length === 1 ? `（シーン${nos[0]}）` : `（シーン${nos[0]}〜${nos[nos.length - 1]}）`,
    missingInfo: "不足情報",
    planVersionsLabel: "構想の版",
    currentVersionBadge: "現在の版",
    diffHeading: "前版との差分",
    diffEmpty: "前版との差分はありません。",
    reviewHeading: "構想レビュー",
    reviewDesc: "指摘を送るとAIが構想全体を練り直します。",
    reviewPlaceholder: "例: 結末を変える、シーンを増やす、特定キャラの出番を増やす",
    reviewSubmit: "指摘を送る",
    reviewLocked: "生成中は指摘できません",
    reviewHistoryHeading: "レビュー履歴",
    reviewKindReview: "レビュー",
    reviewKindRevert: "版の復帰",
    reviewToVersion: (v: number) => `第${v}版へ`,
    reviewFailed: "再生成に失敗しました",
    reviewIntent: "修正の意図",
    revertButton: "この版に戻す",
    revertConfirmTitle: "構想を前の版に戻しますか",
    revertConfirmBody: "戻した版が現在の構想になります。戻した版の不足情報について再リサーチを行います。",
    memoReviewHeading: "作品メモへの指摘（再リサーチ）",
    memoReviewDesc: "不足や誤りがあれば、調べ直してほしい事を書いてください。AIがWeb検索で調べ直し作品メモを更新します。執筆中の場合は、次のシーンの生成は再リサーチの完了まで待たせます。",
    memoReviewPlaceholder: "例: 舞台になる駅の構造を調べてほしい",
    memoReviewSubmit: "再リサーチを依頼する",
    memoHeading: "作品メモ",
    memoVersion: (v: number) => `第${v}版`,
    memoTotalChars: (n: number) => `合計 約${n}文字（上限の目安 約2,000文字）`,
    memoEmpty: "作品メモはまだありません。",
    memoOriginLabels: { plan: "構想の提案", research: "リサーチ", user: "直接編集" } as Record<string, string>,
    memoEditButton: "作品メモを編集する",
    memoEditTitle: "作品メモの編集",
    memoEditDesc: "編集内容は新しい版として記録されます。執筆用資料は次の生成前に作り直されます。出典は本文とは別の「出典」欄に書いてください。出典欄は確認用で、執筆用資料や生成には使われません。",
    memoItemHeading: "見出し",
    memoItemBody: "本文",
    memoItemSource: "出典",
    memoItemSourcePlaceholder: "出典（サイト名・記事名など）",
    memoSourceLabel: "出典",
    memoItemAdd: "項目を追加",
    memoItemDelete: "削除",
    memoHistoryHeading: "作品メモの履歴",
    memoChangeKinds: { plan: "構想の提案", research: "リサーチ", review: "レビュー経由", user: "直接編集", revert: "版の復帰", confirm: "構想確定" } as Record<string, string>,
    memoViewLabel: "表示するメモ",
    memoViewAfter: "確定後",
    memoViewBefore: "確定前",
    frozenMemoDesc: "構想を確定した時点の作品メモです。読み取り専用で、生成には使われません。",
    frozenMemoEmpty: "確定時のメモはありません。",
    materialHeading: "執筆用資料",
    styleSample: "文体見本（任意）",
    styleSampleDesc: "文章を貼ると、シーン生成の時の文体の手本として渡します。参考にするのは文の長さと文体だけです。文字の目安は1,200字以内です。",
    styleSamplePlaceholder: "手本にしたい文章（原作の試し読みなど）",
    styleSampleHeading: "文体見本",
    styleSampleEmpty: "文体見本は未設定です。「作品の設定」から設定できます。",
    blurbHeading: "紹介文",
    blurbGenerateButton: "紹介文を生成する",
    blurbEmpty: "紹介文はまだ生成されていません。",
    // 表紙画像（Kindle風の一覧グリッドと作品ページの表紙設定）
    coverAlt: (title: string) => `${title}の表紙`,
    // 作品ページの表紙をタップして原寸を大きく表示する拡大表示用。
    coverExpandAria: (title: string) => `${title}の表紙を大きく表示`,
    coverExpandLoadFailed: "表紙画像を読み込めませんでした。",
    coverSetButton: "表紙を設定",
    coverSheetTitle: "表紙の設定",
    coverUploadButton: "画像を選んで設定",
    coverUploading: "設定中…",
    coverUploadNote: "選んだ画像は、切り取る範囲を指定してから縦長（2:3）で設定します。",
    coverCropConfirm: "この範囲で設定",
    coverRemoveButton: "表紙を外す",
    coverGenerateHeading: "表紙の生成をリクエスト",
    coverGenerateDesc: "作品の概要とリクエストを一緒に送り、表紙が生成されます。",
    coverRequestLabel: "どういう画像にしたいか（任意）",
    coverRequestPlaceholder: "例: 雨の駅で傘を差す少女、青を基調に静かな雰囲気で",
    coverGenerateButton: "生成をリクエスト",
    coverGenerating: "表紙の生成を依頼済みです。生成が終わると自動で差し替わります。",
    coverLoadFailed: "画像を読み込めませんでした。別の画像でお試しください。",
    coverExportFailed: "表紙画像を取得できなかったため、JSON出力を中止しました。もう一度お試しください。",
    coverSaveButton: "表紙画像を保存",
    coverSaving: "保存中…",
    coverSaveFailed: "表紙画像を保存できませんでした。もう一度お試しください。",
    bodyHeading: "本文",
    bodyEmpty: "本文はまだ生成されていません。",
    readBodyButton: "本文を読む",
    lastReadChapter: (title: string) => `最後に読んだ章："${title}"`,
    readerBackToNovel: "作品ページに戻る",
    // 目次ページ・本文ページ（章単位の閲覧）
    tocHeading: "目次",
    tocBackToToc: "目次へ戻る",
    tocWholeTitle: "全体",
    tocNotGenerated: "未生成",
    tocChapterProgress: (done: number, total: number) => `${done} / ${total} シーン生成済み`,
    tocOpenChapterAria: (label: string) => `${label}を読む`,
    // 目次ページ上部の「続きから読む」ボタン（一度でも章を読んだ時だけ表示）
    tocContinueReading: "続きから読む",
    tocContinueReadingAria: (label: string) => `続きから読む（${label}）`,
    // 一覧ページ下部の「最後に読んだ小説」セル
    lastReadNovelOpenAria: (title: string, chapter: string) => `「${title}」の続きを読む（${chapter}）`,
    lastReadNovelDismissAria: "最後に読んだ小説の表示を閉じる",
    // 章タイトルの横に出す進捗％（割り出せない時は出さない）
    lastReadNovelProgress: (percent: number) => `· ${percent}%`,
    lastReadNovelChapterWithProgress: (chapter: string, percent: number) =>
      `${chapter} · ${percent}%`,
    tocSummaryToggleAria: (expanded: boolean) => (expanded ? "要約を閉じる" : "要約を全文表示する"),
    prevChapterButton: "前の章に戻る",
    nextChapterButton: "次の章に進む",
    // 縦書きのヘッダーで章タイトルを押すと出る章一覧の吹き出し
    readerChapterListTitle: "章一覧",
    readerChapterListButtonAria: (title: string) => `${title}（章一覧を開く）`,
    readerCurrentChapter: "現在の章",
    generateNextSceneButton: "続きを生成する",
    generatingScene: "生成中…",
    // 本文ページの設定（表示オプション）
    readerSettingsButton: "設定",
    readerSettingsTitle: "設定",
    readerDisplayOption: "表示オプション",
    readerDisplayNormal: "通常",
    readerDisplayDetail: "詳細",
    readerDisplayJson: "JSON",
    readerSceneHeading: (no: number) => `シーン${no}`,
    // 縦書きの章の始まりに出す見出し（横書きでは出さない）
    readerChapterHeading: (no: number) => `第${no}章`,
    readerDisplaySaveFailed: "表示オプションを保存できませんでした。",
    // 本文ページ上部の小さいボタンと、文字の向き（縦書きページ送り）
    readerTocButton: "目次",
    readerOrientationOption: "文字の向き",
    readerOrientationHorizontal: "横書き",
    readerOrientationVertical: "縦書き",
    readerOrientationSaveFailed: "文字の向きを保存できませんでした。",
    // 改行時の空き（生成AIによる空行の有無を表示側でそろえる。
    // 2行以上空いている所はどの選択でもそのまま）
    readerBlankLineOption: "改行の空き",
    readerBlankLineAsIs: "そのまま",
    readerBlankLineSpaced: "一行空ける",
    readerBlankLineCompact: "詰める",
    readerBlankLineSaveFailed: "改行の空きを保存できませんでした。",
    readerNextPageAria: "次のページへ",
    readerPrevPageAria: "前のページへ",
    readerPageIndicator: (page: number, total: number) => `${page} / ${total}`,
    // スライダーを押している間だけ上に出る吹き出しのページ表示
    readerPageBubble: (page: number, total: number) => `${page} / ${total} ページ`,
    readerPageSliderAria: "ページ移動",
    readerFontOption: "フォント",
    readerTypographyFor: (orientationLabel: string) => `（${orientationLabel}用）`,
    readerFontShipporiMincho: "しっぽり明朝",
    readerFontBizUdMincho: "BIZ UD明朝",
    readerFontKleeOne: "クレー One",
    readerFontGothic: "ゴシック",
    readerFontMaru: "丸ゴシック",
    readerFontStandard: "標準",
    readerFontSaveFailed: "フォントを保存できませんでした。",
    readerFontSizeOption: "文字サイズ",
    readerFontSizeValue: (size: number) => `${size}px`,
    readerFontSizeSaveFailed: "文字サイズを保存できませんでした。",
    readerLineHeightOption: "行間",
    readerLineHeightValue: (value: number) => value.toFixed(1),
    readerLineHeightSaveFailed: "行間を保存できませんでした。",
    readerChromeToggleAria: (visible: boolean) => (visible ? "メニューを隠す" : "メニューを表示する"),
    // 生成設定（生成間隔とAIだけを後から変更するシート）
    genSettingsButton: "生成設定",
    genSettingsTitle: "生成設定",
    genSettingsDesc: "生成間隔と生成に使うAIを変更できます。推敲の開始前は、自動推敲の設定も変更できます。変更は次の生成から反映されます。",
    completedSettingsNote: "完成した作品では、生成間隔・文体・生成に使うAIは変更できません。",
    sectionToggleAria: (title: string, open: boolean) => `「${title}」を${open ? "閉じる" : "開く"}`,
    polishHeading: "推敲",
    polishStageLabels: { overall: "全体チェック", style: "文体チェック", fix: "修正" } as Record<string, string>,
    polishStageNow: (s: string) => `現在の段: ${s}`,
    polishEmpty: "推敲はまだ始まっていません。",
    polishIntent: "意図",
    polishDetail: "内容",
    polishBeforeBody: "修正前の本文",
    polishScene: (no: number) => `シーン${no}`,
    polishChapter: (no: number) => `第${no}章`,
    // 再推敲（完成後に指示を添えて推敲をやり直す。章の指定もできる）
    rePolishHeading: "再推敲",
    rePolishDesc: "直してほしい点を書いて送信すると、その指示を踏まえて全体チェックから推敲をやり直します。章を選ぶとその章だけが推敲の対象になります。",
    rePolishPlaceholder: "例: 終盤の会話が説明的になっているので、もっと自然なやり取りにしてほしい",
    rePolishSubmit: "この指示で再推敲する",
    rePolishSubmitChapterOnly: "この章だけ再推敲する",
    rePolishChapterLabel: "対象の章",
    rePolishChapterAll: "作品全体",
    rePolishChapterOption: (no: number, title: string) => `第${no}章「${title}」`,
    // 未完了の生成仕事がある間は再推敲を開始できない。その理由を
    // 再推敲フォームの中に表示する（ボタンも無効化する）。
    rePolishBlocked: (label: string) => `${label}中です。終わってから再推敲できます。`,
    rePolishBlockedAuthWait: (label: string, engineName: string, gemini: boolean) =>
      gemini
        ? `${label}がGeminiのAPIキー認証待ちです。APIキーを設定し直して、その作業が終わってから再推敲できます。`
        : engineName
          ? `${label}が${engineName}のログイン待ちです。再ログインして、その作業が終わってから再推敲できます。`
          : `${label}がログイン待ちです。再ログインして、その作業が終わってから再推敲できます。`,
    rePolishBlockedRateWait: (label: string, when: string, engineName: string) =>
      engineName
        ? when
          ? `${label}が${engineName}の使用量上限で制限待ちです。${when}に再開して、その作業が終わってから再推敲できます。`
          : `${label}が${engineName}の使用量上限で制限待ちです。再開して、その作業が終わってから再推敲できます。`
        : when
          ? `${label}が制限待ちです。${when}に再開して、その作業が終わってから再推敲できます。`
          : `${label}が制限待ちです。再開して、その作業が終わってから再推敲できます。`,
    // 完成作品へのレビュー（作品レビュー）
    workReviewHeading: "作品レビュー",
    workReviewDesc: "完成した作品へのレビューを残せます。これにより作品内容が書き換わる事はありません。",
    workReviewVerdictPrompt: "この作品はどうでしたか？",
    workReviewGoodButton: "グッド",
    workReviewBadButton: "バッド",
    workReviewGoodButtonAria: "良かった（グッド）として送る",
    workReviewBadButtonAria: "悪い点がある（バッド）として送る",
    workReviewCharacterLabel: "対象の登場キャラ（任意）",
    workReviewCharacterNone: "選ばない（作品へのレビューとして残す）",
    workReviewCharacterNote: "選ぶと、そのキャラの設定に対する指摘として見直しが行われます",
    workReviewNovelOnlyNote: "この小説限りのキャラは選べません。",
    workReviewSceneLabel: "対象のシーン（任意）",
    workReviewSceneNone: "選ばない",
    workReviewSceneNote: "どのシーンへの指摘か選べます。キャラを選んだ場合、選んだシーンの情報も設定見直しの材料に含めます。",
    workReviewSceneOption: (no: number, purpose: string) => purpose ? `シーン${no}（${purpose}）` : `シーン${no}`,
    workReviewSceneHistory: (no: number) => `シーン${no}`,
    workReviewSceneWhole: "作品全体",
    workReviewFeedbackGoodLabel: "良かった点",
    workReviewFeedbackBadCharLabel: "設定に対する指摘",
    workReviewFeedbackBadWorkLabel: "作品へのレビュー内容",
    workReviewFeedbackPlaceholder: "例: 終盤の盛り上がりが良かった",
    workReviewFeedbackCharPlaceholder: "例: 一人称は「私」のはずが「ボク」になっている",
    workReviewFeedbackRequired: "レビュー内容を入力してください。",
    workReviewSubmit: "レビューを送る",
    workReviewSubmitting: "送信中…",
    workReviewRegistered: "レビューを記録しました。",
    workReviewRegisteredChar: "レビューを記録しキャラ設定の見直しを開始しました。結果は履歴で確認できます。",
    workReviewHistoryHeading: "作品レビューの履歴",
    workReviewEmpty: "まだ作品レビューはありません。",
    workReviewRecordOnlyNote: "記録のみ（改善は行いません）",
    workReviewLinkedNote: (status: string) => `キャラ設定の見直し: ${status}`,
    workReviewTargetHeading: "対象作品",
    settingsHeading: "作品の設定",
    settingsEditButton: "設定を変更する",
    settingsTitle: "作品の設定",
    settingsStructuralNote: "長さ・テーマ・物語の種・メインキャラの変更は、構想のレビュー中だけできます。変更すると構想を作り直します。",
    settingsRebuildPlanNote: "保存すると構想が作り直されます。",
    snapshotLabel: (engine: string, names: string) => `生成条件スナップショット: ${engine}／キャラ: ${names}`,
    returnToPlanButton: "構想に戻す",
    returnToPlanTitle: "構想に戻しますか",
    returnToPlanBody: "生成済みの本文・章要約・推敲履歴は破棄記録へ保存してから削除します。作品メモは保持します。再確定の時に生成条件スナップショットを取り直します。",
    duplicateForRewriteButton: "執筆前に戻して複製",
    duplicateForRewriteTitle: "執筆前に戻して複製しますか",
    duplicateForRewriteBody: "この作品のコピーを作り一覧に加えます。コピー側は構想のレビュー中の状態に戻ります。元の作品はそのまま残ります。",
    exportHeading: "ファイル出力",
    exportTxt: "txtで出力",
    exportMd: "mdで出力",
    exportJson: "JSONで出力",
    exportJsonIncludeCover: "JSONに表紙画像を埋め込む",
    exportJsonDesc: "本文・設定・構想・作品メモなどを保存します。小説一覧から取り込めます。",
    exportJsonDevelopment: "JSONに開発向け情報を含む",
    exportJsonWarning: "プロンプト、キャラ設定、AIの応答、修正前の本文なども保存します。共有前に内容をご確認ください。",
    // 小説JSONの取り込み（一覧から）
    importButton: "作品を取り込む",
    importTitle: "小説JSONを取り込む",
    importDesc: "作品のjsonファイルを取り込むと完成済みの作品として再現されます。",
    importFileButton: ".jsonファイルを選ぶ",
    importJsonLabel: "書き出しJSON",
    importJsonPlaceholder: '{"format": "chara-chat-novel/1.0", ...}',
    importSubmit: "取り込む",
    importImporting: "取り込み中…",
    importRequired: "JSONを貼るか、ファイルを選んでください。",
    importFileReadFailed: "ファイルの読み取りに失敗しました",
    importFailed: "取り込みに失敗しました",
    deleteButton: "この作品を削除する",
    deleteTitle: "作品を完全に削除しますか",
    deleteBody: "すべての情報を削除します。元に戻せません。",
    saveSettings: "保存する",
    actionFailed: "操作に失敗しました",
  },

  // ------------------------------------------------------------ 全体ログ
  logs: {
    kindLabels: {
      user_send: "送信",
      generation: "生成",
      regeneration: "再生成",
      review: "レビュー",
      settings: "設定変更",
      auto: "自動生成",
      import: "取り込み",
      novel: "小説",
    } as Record<string, string>,
    bodyLoadFailed: "本文の読み込みに失敗しました。",
    bodyEmpty: "（本文なし）",
    requestHeading: "リクエスト（AIへ送った内容）",
    responseHeading: "レスポンス（AIから貰った返信）",
    requestHeadingJsonFix: "リクエスト（JSON形式の修正指示）",
    responseHeadingJsonFix: "レスポンス（JSON形式の修正指示の返信）",
    filterGroupAria: "ログの種別で絞り込む",
    filterAll: "すべて",
    filterAria: (label: string) => `「${label}」のログだけ表示`,
    title: "履歴（全体ログ）",
    description:
      "あなたの送信、生成・再生成・小説の各工程に使ったプロンプトと生レスポンス、レビュー、キャラクター設定の変更、自動生成、取り込みの記録です。新しい順に最大500件まで残ります。",
    empty:
      "まだログがありません。チャットで送信したり、設定を変更したりすると、ここに記録されます。",
    emptyForKind: (label: string) => `「${label}」のログはまだありません。`,
    toggleAria: (title: string, open: boolean) => `ログ「${title}」の本文を${open ? "閉じる" : "開く"}`,
    exportButton: "全てのログをファイルでダウンロード",
    exportFailed: "ログファイルの作成に失敗しました",
    exportHeading: (count: number, when: string) => `全体ログ（全${count}件、${when} 時点）`,
    exportFallbackNote:
      "この端末ではファイルとして保存できませんでした。下の本文をコピーして保存してください。",
    exportTextAria: "ダウンロードできなかったログ本文",
    exportCopyButton: "本文をコピーする",
    exportCopied: "コピーしました。",
    exportCopyFailed: "コピーできませんでした。本文を長押し（または選択）してコピーしてください。",
    exportClose: "閉じる",
    queueButton: "生成待ちキューを見る",
  },

  // ------------------------------------------------------------ 生成待ちキュー
  queue: {
    title: "生成待ちキュー",
    description:
      "いま生成を待っている・生成の途中のものの一覧です。古い順に並びます。終わったものは自動で消えます。「ログイン待ち」は生成AIのログイン切れで止まっているもので、再ログイン後に自動で再開します（GeminiはAPIキー方式のため「APIキー認証待ち」と出ます）。「制限待ち」は生成AIの使用量上限で止まっているもので、表示の時刻に自動で再開します。各項目はキャンセルできます。",
    empty: "いま生成待ちのものはありません。",
    kindLabels: {
      reply: "返信生成",
      review: "レビュー",
      regen: "再生成",
      topic: "議題作成",
      novel: "小説生成",
      voice: "音声生成",
      character_create: "キャラ自動作成",
    } as Record<string, string>,
    statusLabels: {
      pending: "待機中",
      processing: "処理中",
      auth_wait: "ログイン待ち",
      rate_wait: "制限待ち",
    } as Record<string, string>,
    originLabels: {
      manual: "手動",
      auto: "自動",
      schedule: "スケジュール",
    } as Record<string, string>,
    originLabel: (origin: string) => `由来: ${origin}`,
    queuedAtLabel: (when: string) => `投入: ${when}`,
    resumeAtLabel: (when: string) => `再開予定: ${when}`,
    // ログイン待ち・制限待ちの理由（どのAIの認証／使用量上限か）。
    authWaitBadgeGemini: "APIキー認証待ち",
    authWaitReason: (engineName: string, gemini: boolean) =>
      gemini ? "GeminiのAPIキー認証待ち" : `${engineName}のログイン待ち`,
    rateWaitReason: (engineName: string) => `${engineName}の使用量上限`,
    scheduleDetail: (name: string) => `スケジュール「${name}」`,
    polishDetail: "推敲中",
    polishScheduleDetail: (name: string) => `推敲中・スケジュール「${name}」`,
    regenDetail: (seq: number) => `候補 ${seq}`,
    settingsReviewNote: "設定全体のレビュー",
    tidyReviewNote: "指示書に沿って整理",
    cancelButton: "キャンセル",
    cancelAllButton: "全てキャンセル",
    cancelConfirmTitle: "全てキャンセルしますか",
    cancelConfirmBody: (count: number) =>
      `生成待ちの${count}件を全てキャンセルします。返信生成をキャンセルすると、対象の発言は下書きに戻ります。この操作は取り消せません。`,
    cancelConfirmDo: "全てキャンセルする",
    cancelConfirmBack: "戻る",
  },

  // ------------------------------------------------------------ キャラクターを追加ページ
  importSheet: {
    title: "キャラクターを追加",
    autoButton: "自動で作成する",
    autoButtonNote: "簡単な説明を入れるだけで、Museが設定を作ります。",
    manualButton: "手動で作成する",
    manualButtonNote: "設定の項目を自分で入力して作成します。",
    importHeading: "取り込んで作成",
    description:
      "書き出しJSONを貼るか、端末の .json ファイルを選ぶとキャラクターを追加できます。ファイルは複数選べます。",
    jsonLabel: "書き出しJSON",
    addedNotice: (name: string) => `「${name}」を追加しました。`,
    updatedNotice: (name: string) =>
      `「${name}」の設定を更新しました（会話履歴は保持されています）。`,
    pendingNotice: (name: string) =>
      `「${name}」は既に登録されているため、取り込み待ちに追加しました。一覧の通知から差分を確認できます。`,
    unchangedNotice: (name: string) => `「${name}」に変更はありませんでした。`,
    importFailed: "取り込みに失敗しました",
    jsonRequired: "JSONを貼ってください。",
    importButton: "取り込む",
    fileButton: "ファイルから選ぶ（.json・複数可）",
    fileImporting: "ファイルを取り込んでいます…",
    fileReadFailed: "ファイルを読み取れませんでした。",
    fileNoCharacters: "ファイルに取り込めるキャラクターが含まれていません。",
    multiDone: (added: number, pending: number, unchanged: number) =>
      `ファイルから取り込みました（追加 ${added}件・取り込み待ち ${pending}件・変更なし ${unchanged}件）。`,
    multiPartial: (added: number, pending: number, unchanged: number, failedNames: string[]) =>
      `追加 ${added}件・取り込み待ち ${pending}件・変更なし ${unchanged}件でしたが、${failedNames.length}件は取り込めませんでした（${failedNames.join("、")}）。`,
    // 入力途中の控えの復帰
    restoredNotice: "前回の入力を復帰しました。",
    draftLoading: "入力途中の控えを確認しています…",
    draftLoadFailed: "入力途中の控えを読み込めませんでした。読み込めるまで、入力は保存されません。",
    discardInput: "入力を消す",
    discardInputConfirmTitle: "入力を消す",
    discardInputSectionNames: {
      auto: "自動作成",
      manual: "手動作成",
      importJson: "取り込みJSON",
    },
    discardInputConfirm: (sectionName: string) =>
      `${sectionName}の入力途中の内容を消しますか？`,
    discardInputDo: "消す",
  },

  // ------------------------------------------------------------ キャラ手動作成
  createCharacter: {
    title: "手動で作成する",
    sheetAria: "キャラクターを手動で作成する",
    intro:
      "名前だけ必須で他は全て埋める必要はありません。入力した内容に応じて喋り方が変化します",
    submit: "作成する",
    submitting: "作成中…",
    imageHeading: "画像",
    imageNote: "選ぶと、作成と同時にキャラクターの画像になります。",
  },

  // ------------------------------------------------------------ キャラ自動作成
  characterAutoCreate: {
    title: "自動で作成する",
    intro:
      "名前と説明を入れると、Museがキャラクター設定を作ります。終わったら内容を見て承認してください。",
    nameLabel: "名前",
    namePlaceholder: "キャラクター名",
    nameRequired: "名前を入力してください。",
    descriptionLabel: "説明",
    descriptionPlaceholder:
      "どんなキャラクターか書いてください。性格・口調・特徴など、思いつく限りで構いません。",
    descriptionRequired: "説明を入力してください。",
    // 見出しに「関係性」は含めない（関係・呼び方項目は廃止済み）。
    tipsButton: "入力のコツ",
    tipsTitle: "入力のコツ",
    tipsCloseAria: "入力のコツを閉じる",
    tipsIntro:
      "細かい設定が決まっていない場合は概要だけ書き、残りの設定はおまかせと書くと補完してくれます。\nまた作成後に内容をレビューして直してもらう事も出来ます。",
    tipsItems: [
      {
        heading: "1. 箇条書き・メモ書きでOK",
        body: "きれいな文章に整える必要はありません。思いついた要素を箇条書きで並べるだけで良いです。",
      },
      {
        heading: "2. 口調・セリフ例があると精度が上がる",
        body: "一人称や喋り方(敬語・タメ語など)に加えて、具体的なセリフ例を入れると話し方がぶれにくくなります。性格は「優しい」だけでなく「困っている人を見ると放っておけない」のように行動で書くと特徴が活きます。",
      },
      {
        heading: "3. 設定資料や参考URLがあれば貼る",
        body: "手元に設定メモやプロフィール資料、参考になるページのURLなどがある場合は、そのまま貼り付けると具体的な情報を拾いやすくなります。",
      },
      {
        heading: "4. 画像を入れる",
        body: "画像を指定すると、髪型や服装など見た目の特徴も読み取って設定へ反映されます。",
      },
    ],
    tipsExamplesHeading: "記入例",
    tipsExamples: [
      {
        label: "AIにおまかせする例",
        body: "バスケ部主将の男子高校生。身長は191cmで明るく隔ての無い性格。\nだが一度怒ると殺戮衝動に目覚め、止められなくなる。\n後は適当に考えといて。",
      },
      {
        label: "具体的に書く例",
        body: "文芸部に所属する物静かな女子高校生。普段は無口でミステリアスな雰囲気を持つが、自分の好きな本の事になると夢中になって喋り続ける一面を持つ。\n一人称は「わたし」。喋りは端的で短い言葉で喋る「……何？」「……用が無いなら話しかけないで」\n実は無口なのはただ恥ずかしがり屋なだけであり、家族に対しては明るく接している。",
      },
      {
        label: "参考資料を添える例",
        body: "以下の資料を参考にキャラ付けを行う。\n参考資料URL: https:……\n",
      },
    ],
    imageHeading: "画像（任意）",
    imageNote: "入れると、見た目のヒントとして作成に使われ、承認後はキャラクターの画像になります。",
    submit: "後はMuseに任せる",
    submitting: "登録中…",
    submittingNote: SENDING_NOTE,
    submitFailed: "登録に失敗しました",
    // 一覧上部の状態セル
    creatingCell: (name: string) => `「${name}」を作成中です`,
    creatingCellAuthWait: (name: string) => `「${name}」を作成中です（ログイン待ち）`,
    creatingCellRateWait: (name: string) => `「${name}」を作成中です（制限待ち）`,
    reviewingCell: (name: string) => `「${name}」の設定を見直し中です`,
    reviewingCellAuthWait: (name: string) => `「${name}」の設定を見直し中です（ログイン待ち）`,
    reviewingCellRateWait: (name: string) => `「${name}」の設定を見直し中です（制限待ち）`,
    readyCell: (name: string) => `「${name}」が完成しました。確認待ちです`,
    failedCell: (name: string) => `「${name}」の作成に失敗しました`,
    cellButton: "確認",
    cellAria: (name: string) => `「${name}」の自動作成を確認する`,
    // 詳細・確認画面
    sheetTitle: (name: string) => `「${name}」の自動作成`,
    sheetAria: (name: string) => `「${name}」の自動作成の確認`,
    closeAria: "自動作成の確認を閉じる",
    statusCreating: "作成中です。生成後に設定を見直してから、確認待ちになります。",
    statusReviewing: "生成が終わり、全体設定のAIが設定を見直しています。終わると確認待ちになります。",
    statusAuthWait: "ログイン待ちです。再ログイン後に自動で再開します。",
    statusRateWait: (when: string) => `制限待ちです。${when}に自動で再開します。`,
    statusReady: "完成しました。内容を確認して承認すると、キャラ一覧へ登録されます。",
    statusFailed: "作成に失敗しました。入力は残っているので、再実行するか、入力を直して再投入できます。",
    inputHeading: "入力した内容",
    descriptionHeading: "説明",
    intentHeading: "作成の意図",
    reviewIntentHeading: "見直しの意図",
    reviewFailedNote: (reason: string) =>
      `設定の見直しに失敗したため、生成直後の設定で確認待ちにしています（理由: ${reason}）。見直しだけやり直すか、再レビューで作り直せます。`,
    reviewRetryButton: "見直しを再実行",
    reviewRetrySending: "見直しの再実行を登録中…",
    reviewRetryFailed: "見直しの再実行に失敗しました",
    detailHeading: "キャラクター設定",
    backgroundTextTruncatedNote: "人物設定は生成時、先頭4,000字までが使われます。",
    detailSectionHeading: "詳細",
    historyHeading: "作成・再レビューの履歴",
    historyDone: "生成完了",
    historyFailed: "生成失敗",
    approveButton: "承認して登録",
    approveButtonTopAria: "承認して登録（上部）",
    approveButtonBottomAria: "承認して登録（下部）",
    approving: "登録中…",
    approveFailed: "承認に失敗しました",
    discardButton: "破棄",
    discardConfirm: "この下書きを破棄しますか？入力と生成結果は削除され、キャラクターは登録されません。",
    discardDo: "破棄する",
    discardCancel: "やめる",
    discardFailed: "破棄に失敗しました",
    cancelButton: "作成をキャンセル",
    cancelConfirm: "作成をキャンセルしますか？入力と画像は削除されます。",
    cancelDo: "キャンセルする",
    editButton: "手で直す",
    editTitle: (name: string) => `「${name}」を手で直す`,
    editSave: "下書きへ保存",
    editSaving: "保存中…",
    editSaved: "下書きへ保存しました。承認するとこの設定で登録されます。",
    editFailed: "保存に失敗しました",
    rereviewHeading: "再レビュー",
    rereviewDesc: "違っている所があれば、修正指示を書いて作り直せます。",
    rereviewLabel: "どう直してほしいか",
    rereviewPlaceholder: "例: 一人称は「オレ」のはずが「ボク」になっている",
    rereviewRequired: "修正指示を入力してください。",
    rereviewSubmit: "再レビューを送る",
    rereviewSending: "送信中…",
    rereviewFailed: "再レビューの登録に失敗しました",
    retryButton: "再実行する",
    retryFailed: "再実行に失敗しました",
    editInputButton: "入力を直して再投入",
    editInputSubmit: "直して再投入する",
    editInputFailed: "再投入に失敗しました",
    failReasonLabel: (reason: string) => `理由: ${reason}`,
    loadFailed: "読み込みに失敗しました。",
    // 作成直後の続けて作成ウィンドウ（手動は登録完了、自動は作成受付）
    registeredTitle: (name: string) => `「${name}」を登録しました！`,
    submittedTitle: (name: string) => `「${name}」の作成を受け付けました！`,
    registeredContinue: "続けて作成",
    // 一から作り直す
    rebuildButton: "一から作り直す",
    rebuildTitle: "一から作り直す",
    rebuildIntro:
      "名前・説明・画像だけから設定を作り直します。今の設定は使いません。承認するまで今の設定のままで、承認すると新しい設定に置き換わります。",
    rebuildSubmitFailed: "作り直しの登録に失敗しました",
    rebuildingCell: (name: string) => `「${name}」を作り直し中です`,
    rebuildingCellAuthWait: (name: string) => `「${name}」を作り直し中です（ログイン待ち）`,
    rebuildingCellRateWait: (name: string) => `「${name}」を作り直し中です（制限待ち）`,
    rebuildReviewingCell: (name: string) => `「${name}」の作り直した設定を見直し中です`,
    rebuildReviewingCellAuthWait: (name: string) => `「${name}」の作り直した設定を見直し中です（ログイン待ち）`,
    rebuildReviewingCellRateWait: (name: string) => `「${name}」の作り直した設定を見直し中です（制限待ち）`,
    rebuildReadyCell: (name: string) => `「${name}」の作り直しが完成しました。確認待ちです`,
    rebuildFailedCell: (name: string) => `「${name}」の作り直しに失敗しました`,
    rebuildCellAria: (name: string) => `「${name}」の作り直しを確認する`,
    rebuildSheetTitle: (name: string) => `「${name}」の作り直し`,
    rebuildSheetAria: (name: string) => `「${name}」の作り直しの確認`,
    rebuildStatusReady: "完成しました。内容を確認して承認すると、今の設定が新しい設定に置き換わります。",
    rebuildStatusFailed: "作り直しに失敗しました。入力は残っているので、再実行するか、入力を直して再投入できます。今の設定はそのままです。",
    rebuildApproveButton: "承認して置き換える",
    rebuildApproveButtonTopAria: "承認して置き換える（上部）",
    rebuildApproveButtonBottomAria: "承認して置き換える（下部）",
    rebuildDiscardConfirm: "この下書きを破棄しますか？入力と生成結果は削除され、今の設定はそのままです。",
    rebuildCancelButton: "作り直しをキャンセル",
    rebuildCancelConfirm: "作り直しをキャンセルしますか？入力と画像は削除され、今の設定はそのままです。",
  },

  // ------------------------------------------------------------ キャラ情報の出力シート
  characterExport: {
    title: "キャラ情報を出力",
    description:
      "選んだキャラクターの設定JSONを書き出します。「画像も書き出す」がオンの場合は、画像も出力します。",
    selectAll: "全て選択",
    clearAll: "選択を解除",
    includeImages: "画像も書き出す",
    includeImagesDesc:
      "オンにすると、各キャラクターのフォルダにJSONとキャラ画像ファイルが入ります。",
    noImageNote: "（画像なし）",
    selectRequired: "キャラクターを1人以上選んでください。",
    failed: "出力に失敗しました",
    saveFailed: "ファイルを保存できませんでした。",
    exportFallbackNote:
      "この端末ではファイルとして保存できませんでした。下のJSONをコピーして保存してください。",
    exportTextAria: "保存できなかったキャラ情報のJSON",
    exportCopyButton: "JSONをコピーする",
    exportCopied: "コピーしました。",
    exportCopyFailed: "コピーできませんでした。本文を長押し（または選択）してコピーしてください。",
    preparing: "出力中…",
    exportButton: (n: number) => (n > 0 ? `${n}人を出力する` : "出力する"),
    selectAria: (name: string) => `${name}を出力対象にする`,
  },

  // ------------------------------------------------------------ グループ作成シート
  createGroup: {
    title: "グループを作る",
    nameLabel: "グループ名（任意）",
    namePlaceholder: "空欄なら参加キャラ名から自動で付けます",
    autoTitleLabel: "グループ名はおまかせ",
    membersHeading: "参加キャラクター（1〜8人）",
    joinAria: (name: string) => `${name}を参加させる`,
    maxMembersError: "グループは最大8人までです。",
    selectRequired: "キャラクターを1人以上選んでください。",
    randomConfirmTitle: "今表示されているキャラでランダムに選択しますか？",
    randomConfirmBody: (visible: number) =>
      `表示中の${visible}人から、最低人数〜最大人数の範囲で人数をランダムに決めて選びます。`,
    randomMinLabel: "最低人数",
    randomMaxLabel: "最大人数",
    randomMemberCount: (n: number) => `${n}人`,
    randomYes: "はい",
    randomNoVisible: "表示されているキャラクターがいません。",
    createFailed: "作成に失敗しました",
    create: "作成する",
    overallSettingsHeading: "グループ全体の設定",
    memberSettingsHeading: "メンバー別の設定",
  },

  // ------------------------------------------------------------ モブ・ナレーション許可の共通ラベル
  mobNarration: {
    allowMobsAria: "モブを許可する",
    allowNarrationAria: "ナレーションを許可する",
    allowWebSearchAria: "Web検索を許可する",
  },

  // ------------------------------------------------------------ Web検索
  webSearch: {
    button: "Web検索",
    saveFailed: "Web検索の切り替えに失敗しました",
    desc: "分からない事があった時、生成するAIが必要に応じてWeb検索して調べます。返信が遅くなり、使用量枠も余分に消費します。",
    inputNoteEnabled: "Web検索機能が有効です",
    inputNoteCopilot: "Web検索機能はGitHub Copilotでは使えません",
  },

  // ------------------------------------------------------------ 「自動」（議題の自動投下・自動投稿）
  autoTopic: {
    sourceLabels: {
      news: "時事ネタ",
      interest: "キャラの興味",
      profile: "プロフィール",
      muse: "Museの出来事",
      context: "会話の流れ",
      season: "季節・今日は何の日",
      hypothetical: "もしも・二択",
      contrast: "キャラ対比",
    } as Record<string, string>,
    hint: "トークの前ならランダムな議題、トーク中なら会話にちなんだ議題を出します。たまに無関係な話も出ます。",
    cardHeading: (label: string | undefined) => (label ? `自動（${label}）` : "自動"),
    sheetAria: AUTO_TOPIC_SETTINGS,
    sheetTitle: AUTO_TOPIC_SETTINGS,
    sheetIntro: (hint: string) =>
      `「自動」は、話題を自動で出してくれる機能です。${hint}出所は、時事ネタ・キャラのプロフィールや興味・季節や今日は何の日・キャラ同士の対比などです。`,
    sheetAutoPostDesc:
      "自動投稿をオンにすると、あなたの入力待ちのまま30分動きがなかった時に議題が自動で投稿されてキャラクターが反応します。あなたの発言がないままの自動投稿は連続3回までで止まります。",
    autoPostToggleAria: "自動の自動投稿をオンにする",
    autoPostLabel: "自動投稿",
    autoPostDesc: "入力待ちが30分続いたら、議題を自動で投稿します。",
    unrelatedLabel: "関係ない話題",
    unrelatedAria: "関係ない話題の頻度",
    unrelatedLevels: ["無し", "時々", "多い", "常に"],
    requestLabel: "リクエスト",
    requestAria: "リクエスト",
    requestPlaceholder: "例: 旅行の話をしてほしい",
    requestDesc: "自動で生成する文章について、どういう物を生成してほしいかを書けます。",
    automationSettingsButton: "自動化の設定",
    automationSettingsTitle: "自動化の設定",
    automationSettingsAria: "自動化の設定",
    postFailed: "議題の投下に失敗しました",
    pendingBanner: "議題を準備中です…少し待つと議題が投稿されます。",
    buttonAria: "自動で議題を投下する",
    buttonLabel: "自動",
    // 上部の表示: 自動設定が有効な時だけ「自動」と出す。
    headerBadge: "自動",
    chatTargetName: (name: string) => `${name}とのチャット`,
    groupTargetName: GROUP_TARGET_NAME,
  },

  // ------------------------------------------------------------ 1対1チャット
  chat: {
    settings: "設定",
    settingsAria: "チャット設定",
    export: "全文出力",
    historyToggleAria: "過去の履歴を使うかどうかを切り替える",
    history: "履歴",
    historyOn: "履歴 ON",
    historyOff: "履歴 OFF",
    historyOffNote: "履歴がオフのため、生成では過去の会話を参照しません。",
    emptyLine1: "まだ会話がありません。下の入力欄から話しかけてみてください。",
    emptyLine2: "送信すると、自動で返信が届きます。",
    cancelSend: "送信を取り消す",
    cancelSendAria: "この送信を取り消す",
    closeNoticeAria: "通知を閉じる",
    inputLabel: "メッセージ",
    typingAria: "返信を生成中",
    voiceTypingAria: "音声を生成中",
    waitingPlaceholder: "返信待ちです（返信が来るまで送信できません）",
    voiceWaitingPlaceholder: "音声生成中です（表示されるまで送信できません）",
    inputPlaceholder: "メッセージを書く",
    send: "送信",
    cancelDoneNotice: "送信を取り消しました。文章を入力欄に戻しました。",
    cancelTooLateNotice: "生成が始まっているため、取り消せませんでした。",
    sendFailed: "送信に失敗しました",
    cancelFailed: "取り消しに失敗しました",
    historyChangeFailed: "履歴設定の変更に失敗しました",
    waitingError: "返信が来るまで送信できません。",
    voiceWaitingError: "音声生成が終わって返信が表示されるまで送信できません。",
    emptyMessageError: "メッセージを入力してください。",
    clearConfirmTitle: "履歴をクリアしますか？",
    clearConfirmBody:
      "チャット内の履歴に加え、生成・再生成記録、関連する全体ログ、レビュー履歴、関連する音声も消えます。元には戻せません。",
    clearConfirm: "クリアする",
  },

  // ------------------------------------------------------------ 1対1チャットの設定メニュー
  chatMenu: {
    menuAria: "チャット設定メニュー",
    title: (name: string) => `${name}の設定`,
    autoTopic: AUTO_TOPIC_SETTINGS,
    autoTopicDesc:
      "トークの前ならランダム、トーク中なら会話にちなんだ議題を自動で出します。入力待ちが30分続いた時の自動投稿もここで設定します",
    exportDesc: "このチャットとの全履歴をプレーンテキストで表示し、全文コピーできます",
    clearHistory: "チャット履歴を削除",
    clearHistoryDesc: "会話・生成記録・関連する全体ログ・音声を消します（設定は残ります）",
  },

  // ------------------------------------------------------------ なりきり設定シート
  roleplay: {
    title: "なりきり設定",
    description:
      "自分がなりきるキャラクターを選ぶと、あなたの送信がそのキャラクター自身の発言になります。",
    characterHeading: "なりきるキャラクター",
    noneAria: "なりきらない",
    noneLabel: "なりきらない（未選択）",
    asAria: (name: string) => `${name}になりきる`,
    linesHeading: "なりきりキャラの台詞",
    aiAlsoLabel: "AIも演じる",
    aiAlsoDesc:
      "続きのなりきりキャラの台詞もAIが考えて続けます。",
    selfOnlyLabel: "自分だけが演じる",
    selfOnlyDesc:
      "なりきりキャラの台詞をAIは書きません。",
    selfJoinLabel: "自分も会話に入る",
    selfJoinAria: "自分も会話に入る",
    selfJoinDesc: "あなた自身が参加者の一人として会話に入ります",
    selfJoinDisabledNote:
      "なりきるキャラクターを選んでいる間は使えません。",
    selfNameLabel: "あなたの名前",
    selfNamePlaceholder: "名前（空欄なら名前なし）",
    selfProfileLabel: "あなたの設定",
    selfProfilePlaceholder: "設定（空欄なら設定なし）",
    apply: "設定する",
  },

  // ------------------------------------------------------------ グループ設定メニュー
  groupMenu: {
    menuAria: "グループ設定メニュー",
    title: (name: string) => `${name}の設定`,
    rename: "名前を変える",
    renameDesc: "このグループの表示名を変更します",
    editMembers: "参加者を変える",
    editMembersDesc:
      "参加キャラクターを1〜8人の間で増やしたり減らしたりできます",
    friendliness: "友好度設定",
    friendlinessDesc: "グループの友好度を設定します",
    tone: "雰囲気設定",
    toneDesc: "グループのトーン(シリアス⇔コメディ)を設定します",
    options: "オプション設定",
    optionsDesc:
      "会話生成のルールを設定します。",
    autoTopic: AUTO_TOPIC_SETTINGS,
    autoTopicDesc:
      "トーク前ならランダム、トーク中なら会話にちなんだ議題を自動で出します。",
    exportDesc: "このグループの全履歴をプレーンテキストで表示し、全文コピーできます",
    deleteGroup: "グループを削除",
    deleteGroupDesc: GROUP_DELETE_DESC,
  },

  // ------------------------------------------------------------ 生成内容の設定シート（モブ・ナレーション）
  groupOptions: {
    title: "オプション設定",
    intro: "生成される会話に細かい設定を組み込む事が出来ます。",
    mobLabel: "モブ",
    mobDesc: "名前のない人々が会話に入ることがあります。",
    narrationLabel: "ナレーション",
    narrationDesc:
      "背景説明や時間経過の説明が、誰の台詞でもない形で入ることがあります。",
  },

  // ------------------------------------------------------------ 友好度
  friendliness: {
    labels: { 1: "殺伐", 2: "ピリピリ", 3: "ふつう(未指定)", 4: "和やか", 5: "和気あいあい" } as Record<number, string>,
    indicatorLabel: (level: number, label: string) => `友好度 ${level} ${label}`,
    indicatorAria: (level: number, label: string) =>
      `現在の友好度はレベル${level}（${label}）です。設定から変更できます`,
    meterAria: (level: number) => `友好度メーター: 5段階中の${level}`,
    segmentAria: (level: number, label: string) => `友好度レベル${level}（${label}）`,
    overallHeading: "友好度（全体）",
    overallDesc: "グループの友好度を設定します",
    overallAria: "グループ全体の友好度",
    memberHeading: "メンバー別の友好度",
    memberDesc:
      "メンバーごとに上書きできます。「未設定」のメンバーは全体の友好度に従います。実効レベルがそのメンバーへの実際の効き方です。",
    unsetOption: "未設定（全体に従う）",
    levelOption: (level: number, label: string) => `${level} ${label}`,
    memberOverrideAria: (name: string) => `${name}の友好度の上書き`,
    effectiveLabel: (level: number, label: string) => `実効: ${level} ${label}`,
    saveFailed: "友好度の保存に失敗しました",
    // 現在値のラベルはスライダーの横に常時出す。
    currentLabel: (level: number, label: string) => `${level} ${label}`,
    unsetButton: "未設定に戻す",
    unsetState: "未設定（全体に従う）",
    createHeading: "友好度",
    createDesc: "グループの友好度を設定します",
    createAria: "作成するグループの友好度",
    randomButton: "🎲 ランダム",
    randomAria: "友好度のランダムを有効／解除する",
    randomBadge: "ランダム",
    randomEffectiveLabel: "実効: ランダム",
    scheduleRandomSummary: "友好度 ランダム",
    createMemberHeading: "メンバー別の友好度",
    createMemberDesc:
      "未設定のメンバーは全体の友好度に合わせます。",
    createMemberUnset: "未設定（全体に合わせる）",
    createMemberOverrideAria: (name: string) => `${name}の友好度の上書き（作成時）`,
    sheetTitle: "友好度設定",
    sheetDesc: "グループの友好度を設定します",
    sheetOverallAria: "グループ全体の友好度（友好度設定）",
    scheduleHeading: "友好度（作成されるグループ全体）",
    scheduleDesc: "グループの友好度を設定します",
    scheduleAria: "スケジュールが作るグループの友好度",
    scheduleSummary: (level: number, label: string) => `友好度 ${level} ${label}`,
  },

  // ------------------------------------------------------------ トーン
  // 友好度とは独立した第2のゲージ（シリアス⇔コメディ）。文言の構成は
  // friendliness 名前空間と対称にし、ラベルだけが異なる。
  tone: {
    labels: { 1: "シリアス", 2: "ややシリアス", 3: "ふつう(未指定)", 4: "ややコメディ", 5: "コメディ" } as Record<number, string>,
    indicatorLabel: (level: number, label: string) => `トーン ${level} ${label}`,
    indicatorAria: (level: number, label: string) =>
      `現在のトーンはレベル${level}（${label}）です。設定から変更できます`,
    meterAria: (level: number) => `トーンメーター: 5段階中の${level}`,
    segmentAria: (level: number, label: string) => `トーンレベル${level}（${label}）`,
    overallHeading: "トーン（全体）",
    overallDesc: "グループのトーン(シリアス⇔コメディ)を設定します",
    overallAria: "グループ全体のトーン",
    memberHeading: "メンバー別のトーン",
    memberDesc:
      "メンバーごとに上書きできます。「未設定」のメンバーは全体のトーンに従います。実効レベルがそのメンバーへの実際の効き方です。",
    unsetOption: "未設定（全体に従う）",
    levelOption: (level: number, label: string) => `${level} ${label}`,
    memberOverrideAria: (name: string) => `${name}のトーンの上書き`,
    effectiveLabel: (level: number, label: string) => `実効: ${level} ${label}`,
    saveFailed: "トーンの保存に失敗しました",
    currentLabel: (level: number, label: string) => `${level} ${label}`,
    unsetButton: "未設定に戻す",
    unsetState: "未設定（全体に従う）",
    createHeading: "トーン",
    createDesc: "グループのトーン(シリアス⇔コメディ)を設定します",
    createAria: "作成するグループのトーン",
    randomButton: "🎲 ランダム",
    randomAria: "トーンのランダムを有効／解除する",
    randomBadge: "ランダム",
    randomEffectiveLabel: "実効: ランダム",
    scheduleRandomSummary: "トーン ランダム",
    createMemberHeading: "メンバー別のトーン",
    createMemberDesc:
      "未設定のメンバーは全体のトーンに合わせます。",
    createMemberUnset: "未設定（全体に合わせる）",
    createMemberOverrideAria: (name: string) => `${name}のトーンの上書き（作成時）`,
    sheetTitle: "雰囲気設定",
    sheetDesc: "グループのトーン(シリアス⇔コメディ)を設定します",
    sheetOverallAria: "グループ全体のトーン（雰囲気設定）",
    scheduleHeading: "トーン（作成されるグループ全体）",
    scheduleDesc: "グループのトーン(シリアス⇔コメディ)を設定します",
    scheduleAria: "スケジュールが作るグループのトーン",
    scheduleSummary: (level: number, label: string) => `トーン ${level} ${label}`,
  },

  // ------------------------------------------------------------ メンバー別ゲージの簡潔表示

  memberGauge: {
    badge: (friendliness: string, tone: string) => `[友:${friendliness} ト:${tone}]`,
    badgeFriendlinessOnly: (friendliness: string) => `[友:${friendliness}]`,
    badgeToneOnly: (tone: string) => `[ト:${tone}]`,
    aria: (name: string, parts: string[]) => `${name}の実効レベル: ${parts.join("、")}`,
    friendlinessRandomPart: "友好度はランダム",
    toneRandomPart: "トーンはランダム",
  },

  // ------------------------------------------------------------ フレーバー（旧「背景情報」）
  flavors: {
    button: "フレーバー",
    buttonWithCount: (n: number) => `フレーバー：${n}`,
    buttonAria: "フレーバーを選ぶ",
    title: "フレーバー",
    description:
      "このチャットの生成のルールを加えます。過去の会話が内容に沿っていなくても、今後は必ず内容が優先されます。",
    currentHeading: "指定中のフレーバー",
    empty: "まだフレーバーは指定されていません。",
    remove: "外す",
    removeAria: (title: string) => `フレーバー「${title}」を外す`,
    showText: "本文を見る",
    hideText: "本文を隠す",
    addHeading: "フレーバーを追加",
    pasteLabel: "フレーバーのテキスト",
    pastePlaceholder: "生成のルールを入力する",
    addButton: "追加する",
    emptyPasteError: "フレーバーのテキストを貼ってください。",
    alreadyAddedError: "そのフレーバーはすでに指定されています。",
    saveFailed: "フレーバーの保存に失敗しました",
    historyHeading: "フレーバー履歴",
    historyNote:
      "新しく指定したフレーバーが、アプリ全体で最大10件まで残ります。",
    historyEmpty: "履歴はまだありません。",
    historyAddAria: (title: string) => `履歴から「${title}」を追加`,
    historyAdded: "指定中",
  },

  // ------------------------------------------------------------ グループ名変更シート
  renameGroup: {
    title: "グループチャットの名前を変える",
    description: "一覧やグループ画面で表示される名前を変えます。",
    label: "グループ名",
    nameRequired: "グループ名を入力してください。",
    autoTitleLabel: "名前はおまかせ",
    autoTitleDesc:
      "オンにすると、返信が生成されるたびに自動でタイトルが付きます。",
  },

  // ------------------------------------------------------------ 参加者変更シート
  groupMembers: {
    title: "グループチャットの参加者を変える",
    description:
      "参加キャラクターは1〜8人です。外したキャラクターは会話に参加しなくなりますが、過去の発言は名前と画像つきで会話履歴にそのまま残ります。",
    membersHeading: (n: number) => `参加キャラクター（現在 ${n}人）`,
    charactersLoadFailed: "キャラクター一覧の読み込みに失敗しました。",
    inGroupBadge: "参加中",
    roleplayRemovedWarning: (name: string) =>
      `なりきり中の「${name}」を外すと、なりきりは解除され未選択に戻ります。`,
    roleplayClearedNotice:
      "参加者を変更しました。なりきり中のキャラクターが外れたため解除されました。",
    minMembersError: "参加者は1人以上選んでください。",
    overMembersError: "参加者は8人までです。",
  },

  // ------------------------------------------------------------ グループチャット
  group: {
    fallbackName: "グループ",
    settingsAria: "グループ設定",
    settings: "設定",
    historyTab: (on: boolean) => `履歴 ${on ? "ON" : "OFF"}`,
    export: "全文出力",
    roleplayButton: "なりきり",
    deletedSuffix: "（削除済み）",
    roleplayChip: (name: string, mode: string) => `なりきり中: ${name}（${mode}）`,
    selfJoinChip: (name: string) => `参加中: ${name}（あなた）`,
    selfJoinChipAnon: "参加中: あなた",
    dissolvedNote: "このグループは解散済みです。過去の会話を閲覧できます。",
    empty: "まだ掛け合いがありません。下の入力欄に話題や指示を書いて投稿すると、自動で掛け合いが始まります。",
    topicTime: (clock: string) => `話題 ${clock}`,
    rawHeading: "分割できなかった出力",
    historyOffNote: "履歴がオフのため、生成では過去の会話を参照しません。",
    inputLabel: "話題・指示",
    choicesLabel: "次の返事の候補（タップでそのまま送信）",
    waitingPlaceholder: "掛け合い待ちです（届くまで投稿できません）",
    voiceWaitingPlaceholder: "音声生成中です（表示されるまで投稿できません）",
    roleplayPlaceholder: (name: string) => `${name}として発言する`,
    selfJoinPlaceholder: "参加者として発言する",
    inputPlaceholder: "話題や指示を書く",
    post: "投稿",
    speak: "発言",
    waitingError: "掛け合いが来るまで投稿できません。",
    voiceWaitingError: "音声生成が終わって掛け合いが表示されるまで投稿できません。",
    emptySpeechError: "発言を入力してください。",
    emptyTopicError: "話題や指示を入力してください。",
    deleteConfirmTitle: "グループを削除しますか？",
    deleteConfirmBody:
      "グループの全履歴に加え、生成・再生成記録、関連する全体ログ、レビュー履歴、関連する音声も消えます。元には戻せません。",
  },

  // ------------------------------------------------------------ 音声読み上げ
  voice: {
    heading: "音声読み上げ",
    settingsPageButton: "音声設定",
    groupVoice: "音声設定",
    groupPlayback: "再生方法",
    groupDetail: "細かい設定",
    backToGlobalSettings: "全体設定に戻る",
    enabled: "音声読み上げを使う",
    enabledDesc: "吹き出しごとに音声を生成して読み上げます。オフの間は何も表示しません。",
    toolRequired:
      "音声生成ツールがこの環境に導入されていません。Museに「キャラクターチャットの音声読み上げに使えるよう、音声生成ツール（irodori-cpu）を導入して設定して」と頼んでください。",
    defaultMode: "デフォルトの音声設定",
    defaultModeDesc:
      "チャット毎の音声設定が「全体に従う」の時にこの設定になります。自動では、返信が生成された時に音声を自動で生成します。",
    autoTiming: "自動生成のタイミング: 返信が生成された時",
    autoTargetCount: (n: number) => `自動生成の対象になるチャット: ${n}件`,
    emotion: "感情付け",
    emotionOff: "オフ",
    emotionWeak: "弱",
    emotionStandard: "標準",
    commaPause: (sec: string) => `読点の間: ${sec}秒`,
    commaPauseAria: "読点の間",
    periodPause: (sec: string) => `句点の間: ${sec}秒`,
    periodPauseAria: "句点の間",
    pauseDesc: "次に生成する音声から反映されます。",
    autoplay: "新しい返信を自動再生する",
    autoplayDesc: "この端末で、音声を自動生成するチャットの新しい返信を自動再生しながら表示します。声が無い発言は文字送りで表示します。",
    autoplaySkipConfirm: "再生確認画面を出さない",
    autoplaySkipConfirmDesc: "自動再生の前に「音声を再生しますか？」を確認しません。",
    autoplayConfirmTitle: "音声を再生しますか？",
    autoplayConfirmYes: "はい",
    autoplayConfirmNo: "いいえ",
    autoplayConfirmNeverAsk: "今後は確認画面を出さずに再生する",
    novelPlaybackUnit: "小説の再生表示",
    novelPlaybackUnitDesc: "番号と「次へ」の単位です。",
    novelPlaybackScene: "シーン分け",
    novelPlaybackChunk: "塊分け",
    voicesHeading: "声の一覧",
    voiceListCount: (n: number) => `${n}件`,
    openVoiceList: "開く",
    openVoiceListAria: "声の一覧を開く",
    openSeListAria: "SEの一覧を開く",
    listErrorDismissAria: "エラーの表示を閉じる",
    voiceAvailable: "使えます",
    voiceUnavailable: "声ファイルがありません",
    saveFailed: "音声設定を保存できませんでした",
    settingsButton: "音声",
    chatSettingsTitle: "音声の設定",
    mode: "音声モード",
    modeInherit: (current: string) => `全体に従う（現在: ${current}）`,
    modeOff: "オフ",
    modeManual: "手動",
    modeAuto: "自動",
    mobVoice: "モブの読み上げ",
    narrationVoice: "ナレーションの読み上げ",
    selfVoice: "自分のテキスト",
    selfVoiceDesc: "自分で打ったテキストも読み上げます。なりきり発言は、そのキャラの声で読み上げます。",
    selfVoiceEnabled: "自分のテキストを読み上げる",
    selfVoiceUse: "使う声",
    selfVoiceInherit: (current: string) => `全体に従う（現在: ${current}）`,
    selfVoiceCustom: "個別に変更する",
    selfVoiceChatVoice: "このチャットの声",
    actionDesc: "括弧内の動作描写",
    overrideInherit: (current: string) => `全体に従う（現在: ${current}）`,
    overrideInheritRole: "声の設定に従う（未設定なら読まない）",
    overrideRead: "読む",
    overrideSkip: "読まない",
    readingHeading: "読み辞書（このグループ）",
    readingDesc: "表記と読みを1行に1つ、「表記=よみ」の形で書きます。",
    generate: "音声を生成",
    generating: "生成中…",
    queued: "生成待ち…",
    play: "再生",
    stop: "停止",
    retry: "再試行",
    regenerate: "再生成",
    regenerateAria: (name: string) => `${name}の音声を再生成`,
    nowPlayingAria: (name: string) => `${name}の音声を再生中`,
    nowPlayingPausedAria: (name: string) => `${name}の音声を一時停止中`,
    nowPlayingPause: "一時停止する",
    nowPlayingResume: "再生を再開する",
    nowPlayingNext: "連続再生の次の会話を再生",
    nowPlayingNextStop: "最後の会話のため再生を止める",
    nowPlayingNextScene: "次のシーンを再生",
    nowPlayingNextChunk: "次の塊を再生",
    nowPlayingNextChapter: "次の章へ進む",
    nowPlayingSeek: "再生位置",
    nowPlayingMinimize: "再生セルを小さくする",
    nowPlayingExpand: (name: string) => `${name}の再生セルを大きくする（ドラッグで移動）`,
    nowPlayingOpen: (name: string) => `${name}を開く`,
    nowPlayingStop: (name: string) => `${name}の音声の再生を止める`,
    expired: "期限切れ・再生成できます",
    stale: "設定変更あり・再生成できます",
    failed: "音声の生成に失敗しました",
    noVoice: "使える声がありません",
    seMissing: "SEがありません",
    generateAria: (name: string) => `${name}の音声を生成`,
    playAria: (name: string) => `${name}の音声を再生`,
    stopAria: (name: string) => `${name}の音声を停止して最初に戻る`,
    batchPlay: "連続再生",
    batchGenerate: "まとめて生成",
    batchStop: "停止",
    batchAria: "この生成分を連続再生",
    batchPlayWaitingAria: "音声生成の完了後にこの生成分を連続再生する予約を取り消す",
    batchGenerateAria: "この生成分の音声をまとめて生成",
    allPlay: "最初から全て連続再生",
    allPlayAria: "チャットの最初から最後まで連続再生",
    allPlayWaitingAria: "音声生成の完了後にチャットの最初から最後まで連続再生する予約を取り消す",
    playAfterGeneration: "生成完了後に再生",
    allGenerate: "全て生成",
    allGenerateAria: "チャットの全部の音声を生成",
    nowPlayingPosition: (index: number, total: number) => `${index}/${total}`,
    requestFailed: "音声生成を依頼できませんでした",
    characterSettings: "音声設定",
    characterTitle: (name: string) => `${name}の音声設定`,
    backToChatSettings: "音声の設定に戻る",
    voiceAssign: "声の割当",
    voiceUnset: "未設定",
    voiceUnsetNotice: "音声設定がありません",
    samplePlay: "サンプルを聴く",
    samplePreparing: "サンプルを用意中…",
    sampleAria: (name: string) => `${name}のサンプル「ボイスのサンプルです」を再生`,
    sampleFailed: "サンプルを用意できませんでした",
    voiceAutoAssigned: (name: string) => `自動割当: ${name}（変更可）`,
    styleLabel: "話し方（言葉で指定）",
    stylePlaceholder: "例: 落ち着いた低めの声で、ゆっくり",
    speedLabel: "速さ",
    speedSamplesGenerate: "全サンプル生成",
    speedSamplesGenerating: "生成中…",
    speedSamplesGenerated: "全サンプル生成済み",
    speedSamplesFailed: "速度サンプルを生成できませんでした",
    speedSamplesPartialFailed: "速度サンプルを一部生成できませんでした",
    speedSamplePlay: (speed: string) => `速度${speed}のサンプル`,
    speedSampleAria: (name: string, speed: string) =>
      `${name}の速度${speed}のサンプル「速度${speed}の読み上げです」を再生`,
    seedLabel: "seed（空欄は自動）",
    readingLabel: "読み辞書",
    readingPlaceholder: "表記=よみ（1行に1つ）",
    registerVoice: "声を登録",
    unregisteredHeading: "未登録の声ファイル",
    voiceDirDesc: (dir: string) => `声ファイル（.voice.gguf）の置き場所: ${dir}`,
    unregisteredDesc: (dir: string) =>
      `${dir} に在る未登録の声です。表示名を付けて登録すると、キャラの音声設定で選べます。`,
    unregisteredNameAria: (file: string) => `${file} の表示名`,
    registerFileAria: (file: string) => `${file} を声として登録`,
    registerName: "表示名",
    registerFile: "声ファイル名（.voice.gguf）",
    voicesEmpty: "登録済みの声はありません。",
    deleteVoice: "削除",
    editVoice: "編集",
    editVoiceAria: (name: string) => `${name}の設定を編集`,
    voiceIdLabel: (id: string) => `ID: ${id}（変更されません）`,
    rolesHeading: "モブ・ナレーターの声",
    rolesDesc: "役割ごとに使う声を選びます。モブは複数用意でき、声の説明に合う声が使い分けられます。",
    roleMob: "モブ",
    roleNarrator: "ナレーター",
    roleVoiceUnset: "未設定",
    roleVoiceAria: (purpose: string) => `${purpose}に使う声`,
    addRoleMob: "モブ用を追加",
    deleteRoleAria: (purpose: string) => `${purpose}の枠を削除`,
    roleSettings: "設定",
    roleSettingsAria: (purpose: string) => `${purpose}の設定を開く`,
    roleSettingsTitle: (purpose: string) => `${purpose}の設定`,
    roleEmotionInherit: (current: string) => `全体に従う（現在: ${current}）`,
    voiceCaption: "声の説明",
    voiceCaptionPlaceholder: "例: 明るく元気な若い女性の声",
    voiceSeed: "seed（空欄は自動）",
    seHeading: "SEの一覧",
    seDesc: "キャラの音声設定でSE再生モードを選ぶと指定したSEを再生します。",
    seEmpty: "登録済みのSEはありません。",
    seAdd: "SEを追加",
    seName: "SEの名前",
    seFileLabel: "SEの音声ファイル（MP3・WAV・M4A・AAC・OGG）",
    seFileChoose: "ファイルを選ぶ",
    sePlayAria: (name: string) => `${name}を再生`,
    seEditAria: (name: string) => `${name}の設定を編集`,
    seDeleteAria: (name: string) => `${name}を削除`,
    seAddFailed: "SEを追加できませんでした",
    seEditHeading: "トリミングとピッチ",
    seEditDesc: "波形をドラッグするかスライダーで取り込む範囲を決め、ピッチも変えられます。調整した内容で取り込まれます。",
    seDecoding: "読み込み中…",
    seDecodeFailed: "このファイルは調整できません。そのまま取り込みます。",
    seSourceTooLarge: "ファイルが大きすぎます（30MBまで）",
    seTrimStart: (sec: string) => `開始: ${sec}秒`,
    seTrimEnd: (sec: string) => `終了: ${sec}秒`,
    seTrimStartAria: "トリミングの開始位置",
    seTrimEndAria: "トリミングの終了位置",
    seWaveformAria: "SEの波形（ドラッグで取り込む範囲を選択）",
    sePitch: (semi: string) => `ピッチ: ${semi}半音`,
    sePitchAria: "ピッチ（半音）",
    seResultDuration: (sec: string) => `取り込み後の長さ: ${sec}秒`,
    seEditPreview: "調整結果を再生",
    seEditPreviewAria: "トリミングとピッチの調整結果を再生",
    seEditReset: "調整を戻す",
    seEditedTooLarge: "調整後のファイルが大きすぎます。範囲を短くしてください",
    characterMode: "再生方法",
    characterModeUnset: "未設定",
    characterModeTts: "読み上げ",
    characterModeSe: "SE再生",
    novelVoiceSettings: "音声設定",
    novelVoiceTitle: "小説の音声設定",
    novelVoiceDesc: "シーンの文や段落の区切りで小分けして生成します。出来た分から再生できます。",
    novelVoiceGenerate: "生成",
    novelVoiceGenerateAll: "全章を生成",
    novelVoicePlay: "再生",
    novelVoicePlayAll: "全て再生",
    novelVoiceStop: "停止",
    novelVoiceRegenerateAria: "音声を再生成",
    novelVoiceGenerateAria: (label: string) => `${label}の音声を生成`,
    novelVoicePlayAria: (label: string) => `${label}の音声を再生`,
    novelVoiceProgress: (ready: number, total: number) => `${ready}/${total}`,
    novelVoiceGenerating: (ready: number, total: number, queued: number) =>
      `生成中… ${ready}/${total}（あと${queued}塊）`,
    novelVoiceGeneratingCompact: (queued: number) => `生成中…あと${queued}塊`,
    novelVoiceCancelGenerate: "生成を取りやめる",
    novelVoiceGenerateWindowTitle: (label: string) => `${label}の音声生成`,
    novelVoiceAllChapters: "全章",
    novelVoiceGenerateSummary: (planned: number, done: number, total: number) =>
      `生成予定 ${planned}塊／生成済み ${done}塊（全${total}塊）`,
    novelVoiceChunkPlanned: "生成予定",
    novelVoiceChunkDone: "生成済み",
    novelVoiceChunkQueued: "生成待ち",
    novelVoiceChunkRunning: "生成中",
    novelVoiceChunkFailedPlanned: "生成予定・失敗",
    novelVoiceChunkLines: (n: number) => `${n}行`,
    novelVoiceChunkRegenerateAria: (n: number) => `${n}塊目の音声を再生成`,
    novelVoiceGenerateAtOnce: (n: number) => `まとめて生成する（${n}塊）`,
    novelVoiceGenerateStarting: "生成を開始しています…",
    novelVoiceGenerateNonePlanned: "全て生成済みです",
    novelVoiceEmotion: "感情付け",
    seAssign: "SE",
    seUnset: "未設定",
    seNoneRegistered: "SEが登録されていません。全体設定の音声でSEを追加してください。",
    sePlayMode: "鳴らし方",
    sePlayOnce: "一回だけ再生",
    sePlayChars: "台詞の文字数分再生",
    seInterval: (ms: number) => `SEの間隔: ${ms}ミリ秒`,
    seIntervalAria: "SE同士の再生間隔",
    seThin: (n: number) =>
      n === 0 ? "間引く文字数: 0（全文）" : `間引く文字数: ${n}（${n + 1}文字ごとに鳴らす）`,
    seThinAria: "間引く文字数",
    seOverlap: "音声の重複再生",
    seOverlapOn: "重複あり",
    seOverlapOff: "重複なし",
    seOverlapAria: (name: string) => `${name}の音声の重複再生`,
    sePreviewSoundCount: (n: number) => `SE: ${n}回`,
    sePreviewTextLabel: "確認用の台詞",
    sePreviewDefault: "これは、テストのセリフです。",
    sePreviewCount: (n: number) => `文字数: ${n}`,
    sePreviewPlay: "実際に再生して確認",
    sePreviewAria: "設定したSE再生を実際に再生して確認",
    queueSection: (n: number) => `音声生成 ${n}件`,
  },

  // ------------------------------------------------------------ プロンプト確認ページ
  // 全体設定の「上級者向け」から開く。項目名・説明・条件の文言は
  // サーバ側カタログ（prompt-catalog.ts）が返し、ここにはページの
  // 固定文だけを置く。
  prompts: {
    title: "プロンプト確認",
    note: "〈…〉は回ごとに変わる材料です。条件を付け替えると、その条件で実際に渡る形に切り替わります。",
    loading: "読み込んでいます…",
    loadFailed: "読み込みに失敗しました。",
    retry: "再読み込み",
  },
} as const;
