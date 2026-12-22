import { CONTINUITY_SYSTEM } from "./novel-continuity";
import { CATEGORY_PUSH_MESSAGE } from "./category-push";
import { buildChatPrompt, buildGroupPrompt } from "./chat-prompts";
import { RULE_MATERIAL_NOT_INSTRUCTIONS } from "./core";
import type { Db } from "./core";
import { buildJsonFixPrompt } from "./json-fix";
import { IMPORT_MESSAGE, MEDIATOR_MESSAGE } from "./mediator";
import { NOVEL_THEMES, STYLE_PRESETS, TIER_LABELS } from "./novel";
import type { NovelChapterRow, NovelRow, NovelSceneRow, NovelWorkRow, PlanData } from "./novel";
import {
PLAN_CHAPTER_JSON_SPEC,
PLAN_JSON_SPEC,
CRITIQUE_SPEC,
STYLE_DESIGN_SPEC,
PLAN_REVIEW_JSON_SPEC,
POLISH_OVERALL_JSON_SPEC,
POLISH_STYLE_JSON_SPEC,
RESEARCH_JSON_SPEC,
buildWorkPrompt,
} from "./novel-prompts";
import { buildPolishPrompts } from "./polish";
import {
buildAutoCreateReviewPrompt,
buildManualReviewPrompt,
buildRereviewPrompt,
buildTidyReviewPrompt,
reviewJsonSpec,
} from "./review-prompts";
import { buildCharacterCreatePrompt, TIDY_REVIEW_FEEDBACK } from "./settings-guide";
import { TOPIC_MESSAGE } from "./topics";
import { prepareSpeech } from "./voice";
import type { VoiceEmotionLevel } from "./voice";

/**
 * プロンプト確認ページのカタログ。
 *
 * 表示文面をここへ複写せず、実生成と同じ組み立て関数を
 * プレースホルダ材料（〈…〉）で呼んで表示する。条件で変わる箇所は
 * 条件グループ（チェックボックス）として定義し、選択に応じて
 * 組み立て直す。回ごとに変わる材料（設定本文・履歴・対象発言・
 * 作品材料など）は実データではなくプレースホルダで示す。
 *
 * 対象は「AIにプロンプトを与えて生成を行う場所」の網羅:
 * 個人チャット・グループチャット・生成後の推敲・再生成・議題生成・
 * 設定レビュー（手動／整理／再レビュー）・JSON形式の自動修正・
 * 小説の全工程・キャラクター自動作成・音声読み上げ指示・
 * 仲介手順・アバター管理からの一括取り込み・カテゴリのアバター
 * 管理への反映。
 */

export type PromptOptionGroup = {
  id: string;
  label: string;
  /** single: 排他選択（チェックボックス表示で1つだけ選ばれる）。
   *  flag: 有無の切り替え（label 自体がチェックボックスの文言）。 */
  kind: "single" | "flag";
  choices: { value: string; label: string }[];
  defaultValue: string;
};

export type PromptCatalogEntry = {
  id: string;
  category: string;
  title: string;
  description: string;
  groups: PromptOptionGroup[];
};

export type PromptPreviewSection = { label: string; text: string };

type Options = Record<string, string>;

const flag = (id: string, label: string, defaultOn = false): PromptOptionGroup => ({
  id,
  label,
  kind: "flag",
  choices: [],
  defaultValue: defaultOn ? "on" : "off",
});
const single = (
  id: string,
  label: string,
  choices: { value: string; label: string }[],
  defaultValue?: string,
): PromptOptionGroup => ({
  id,
  label,
  kind: "single",
  choices,
  defaultValue: defaultValue ?? choices[0]?.value ?? "",
});
const on = (options: Options, id: string) => options[id] === "on";
const val = (options: Options, id: string, fallback: string) => options[id] ?? fallback;

const themeGroup = single("theme", "テーマ", NOVEL_THEMES.map((theme) => ({
  value: theme || "auto", label: theme || "未指定",
})), "auto");
const styleGroup = single(
  "style",
  "文体",
  Object.entries(STYLE_PRESETS).map(([value, preset]) => ({ value, label: preset.label })),
);
const viewpointGroups: PromptOptionGroup[] = [
  single("person", "視点", [
    { value: "third", label: "三人称" },
    { value: "first", label: "一人称" },
  ]),
  flag("viewpointChar", "視点キャラ指定あり"),
];

export const PROMPT_CATALOG: PromptCatalogEntry[] = [
  {
    id: "chat",
    category: "チャット",
    title: "個人チャット返信",
    description: "1対1の返信生成に渡すプロンプト。",
    groups: [
      flag("relation", "対話相手との関係・呼び方あり"),
      flag("flavor", "フレーバーあり"),
      flag("web", "Web検索オン"),
      flag("history", "会話履歴あり", true),
    ],
  },
  {
    id: "group",
    category: "チャット",
    title: "グループチャット",
    description: "複数キャラの掛け合い生成に渡すプロンプト。参加者の提示順は生成ごとにシャッフルされる。",
    groups: [
      single("mode", "モード", [
        { value: "normal", label: "通常" },
        { value: "self", label: "自分も会話に入る（参加名あり）" },
        { value: "self-noname", label: "自分も会話に入る（参加名なし）" },
        { value: "roleplay-ai", label: "なりきり・AIも演じる" },
        { value: "roleplay-self", label: "なりきり・自分だけが演じる" },
        { value: "auto", label: "自動生成（話題なしで開始）" },
      ]),
      flag("selfProfile", "自分の設定あり（自分も入る時）"),
      flag("flavor", "フレーバーあり"),
      single("friendliness", "友好度（全体・メンバー共通の例）", [
        { value: "3", label: "未指定（3）" },
        { value: "2", label: "2（ピリピリ）" },
        { value: "1", label: "1（殺伐）" },
        { value: "4", label: "4（和やか）" },
        { value: "5", label: "5（和気あいあい）" },
      ]),
      single("tone", "トーン（全体・メンバー共通の例）", [
        { value: "3", label: "未指定（3）" },
        { value: "2", label: "2（ややシリアス）" },
        { value: "1", label: "1（シリアス）" },
        { value: "4", label: "4（ややコメディ）" },
        { value: "5", label: "5（コメディ）" },
      ]),
      flag("mobs", "モブ許可"),
      flag("narration", "ナレーション許可"),
      flag("web", "Web検索オン"),
      flag("history", "会話履歴あり", true),
    ],
  },
  {
    id: "polish",
    category: "チャット",
    title: "生成後の推敲",
    description: "全体設定「生成後に推敲する」がオンの時、生成文を点検・補正するプロンプト。",
    groups: [
      single("target", "対象", [
        { value: "chat", label: "個人チャット" },
        { value: "group", label: "グループチャット" },
      ]),
      flag("original", "元の生成指示・材料あり", true),
    ],
  },
  {
    id: "regen",
    category: "チャット",
    title: "再生成",
    description: "生成時のプロンプトを凍結して再利用し、設定だけ現在のものへ差し替える。新しい共通条文は足されない。",
    groups: [],
  },
  {
    id: "topic",
    category: "チャット",
    title: "議題生成（自動）",
    description: "「自動」の議題を考える仲介への手順文。材料（履歴・設定抜粋・頻度設定など）は実行時に取得する。",
    groups: [],
  },
  {
    id: "review-manual",
    category: "設定レビュー",
    title: "手動レビュー",
    description: "指摘を受けてキャラ設定を見直すプロンプト。指示書（キャラ設定の指示書）を含む。",
    groups: [
      single("target", "対象", [
        { value: "chat", label: "発言への指摘" },
        { value: "settings", label: "設定全体への指摘" },
        { value: "novel", label: "小説作品からの指摘" },
      ]),
      flag("past", "過去のレビューあり"),
    ],
  },
  {
    id: "review-tidy",
    category: "設定レビュー",
    title: "指示書に沿って整理",
    description: "指示書に沿って設定の全欄を整理するプロンプト。結果は承認待ちになる。",
    groups: [flag("past", "過去のレビューあり")],
  },
  {
    id: "review-rereview",
    category: "設定レビュー",
    title: "再レビュー",
    description: "前回のレビュー結果を材料に、要望に沿って再度見直すプロンプト。",
    groups: [
      single("parent", "前回のレビューの対象", [
        { value: "chat", label: "発言への指摘" },
        { value: "settings", label: "設定全体への指摘" },
        { value: "novel", label: "小説作品からの指摘" },
        { value: "auto", label: "自動レビュー" },
      ]),
      flag("diff", "前回に変更あり", true),
    ],
  },
  {
    id: "json-fix",
    category: "設定レビュー",
    title: "JSON形式の自動修正",
    description: "生成出力が形式違反だった時、内容を変えず形式だけ直させるプロンプト。",
    groups: [
      single("spec", "求められる形式", [
        { value: "review", label: "設定レビュー" },
        { value: "plan", label: "小説・構想" },
        { value: "plan_critique", label: "小説・構想批評" },
        { value: "continuity", label: "小説・状態記録と整合性検査" },
        { value: "style_design", label: "小説・文体設計" },
        { value: "plan_review", label: "小説・構想の練り直し" },
        { value: "plan_chapter", label: "小説・章別シーン割り" },
        { value: "research", label: "小説・リサーチ" },
        { value: "polish_overall", label: "小説・推敲（全体）" },
        { value: "polish_style", label: "小説・推敲（文体）" },
      ]),
      flag("profileId", "プロファイルIDあり（設定レビューの時）", true),
    ],
  },
  {
    id: "novel-plan",
    category: "小説",
    title: "構想生成",
    description: "事前リサーチの結果（作品メモ）を受けて、結末から逆算した物語の設計図（構想JSON）を作るプロンプト。Web検索が可能なエンジンでは検索も有効化される（表示は有効な形）。",
    groups: [
      themeGroup,
      single(
        "tier",
        "長さ",
        Object.entries(TIER_LABELS).map(([value, label]) => ({ value, label })),
        "short",
      ),
      styleGroup,
      ...viewpointGroups,
      flag("targetChars", "目標文字数指定あり"),
      flag("memo", "作品メモあり"),
      flag("feedback", "前回の条件変更あり"),
    ],
  },
  {
    id: "novel-plan-chapter",
    category: "小説",
    title: "構想生成（章別シーン割り）",
    description: "長編で、章立てに沿って指定章のシーン割りだけを作るプロンプト。",
    groups: [themeGroup, styleGroup, ...viewpointGroups, flag("memo", "作品メモあり")],
  },
  {
    id: "novel-plan-critique",
    category: "小説",
    title: "構想の批評",
    description: "初回構想を調査後に点検し、具体的な問題がある場合だけ修正を依頼する。",
    groups: [themeGroup, styleGroup, ...viewpointGroups, flag("memo", "作品メモあり")],
  },
  {
    id: "novel-style-design",
    category: "小説",
    title: "作品の文体設計",
    description: "構想確定後に作品のジャンル・読後感・語り口・緩急・描写の方針を決める。",
    groups: [themeGroup, styleGroup, ...viewpointGroups, flag("memo", "作品メモあり"), flag("styleSample", "文体見本あり")],
  },
  {
    id: "novel-plan-review",
    category: "小説",
    title: "構想の練り直し",
    description: "指摘を受けて構想全体を練り直すプロンプト。",
    groups: [themeGroup, flag("automatic", "AI批評による修正"), styleGroup, ...viewpointGroups, flag("memo", "作品メモあり")],
  },
  {
    id: "novel-research",
    category: "小説",
    title: "リサーチ",
    description: "Web検索で調べ、作品メモの資料にまとめるプロンプト。構想前の事前リサーチと、構想後の不足情報リサーチの両方で使う。検索が可能なエンジンではそのエンジン自身が検索し、GitHub Copilot の時だけ仲介が検索する。",
    groups: [flag("prePlan", "構想前の事前リサーチ"), flag("plan", "構想あり", true), flag("memo", "作品メモあり")],
  },
  {
    id: "novel-material",
    category: "小説",
    title: "執筆用資料の生成",
    description: "作品メモを執筆時の文脈用に要約するプロンプト。",
    groups: [flag("memo", "作品メモあり", true)],
  },
  {
    id: "novel-scene",
    category: "小説",
    title: "シーン生成",
    description: "指定範囲の本文と要約を書くプロンプト。設計意図（目的・結末・開示の真相）は渡さない。",
    groups: [
      themeGroup,
      flag("styleDesign", "作品の文体設計あり", true),
      single("batch", "生成範囲", [
        { value: "single", label: "1シーン" },
        { value: "multi", label: "複数シーン" },
      ]),
      styleGroup,
      ...viewpointGroups,
      flag("material", "執筆用資料あり"),
      flag("styleSample", "文体見本あり"),
      flag("prev", "直前シーンあり", true),
      flag("inner", "作中の内側の欄あり", true),
    ],
  },
  {
    id: "novel-continuity",
    category: "小説",
    title: "状態記録・整合性検査",
    description: "執筆本文の引用を根拠に認識や状態の変化と矛盾を記録します。",
    groups: [],
  },
  {
    id: "novel-summary",
    category: "小説",
    title: "要約生成",
    description: "シーン本文または章の本文とシーン要約から要約を作るプロンプト。",
    groups: [
      single("target", "対象", [
        { value: "scene", label: "シーン要約" },
        { value: "chapter", label: "章要約" },
      ]),
    ],
  },
  {
    id: "novel-polish-overall",
    category: "小説",
    title: "推敲（全体チェック）",
    description: "構想・要約と対象シーンの全文から整合性・伏線の問題点を洗い出すプロンプト。",
    groups: [
      themeGroup,
      flag("styleDesign", "作品の文体設計あり", true),
      styleGroup, ...viewpointGroups, flag("styleSample", "文体見本あり"),
      flag("chapter", "章指定あり"),
      flag("instruction", "利用者指示あり（再推敲）"),
      flag("memo", "作品メモあり"),
    ],
  },
  {
    id: "novel-polish-style",
    category: "小説",
    title: "推敲（文体チェック）",
    description: "各シーンの全文から文体のずれを洗い出すプロンプト。",
    groups: [
      themeGroup,
      flag("styleDesign", "作品の文体設計あり", true),
      ...viewpointGroups, flag("styleSample", "文体見本あり"),
      styleGroup,
      flag("chapter", "章指定あり"),
      flag("instruction", "利用者指示あり（再推敲）"),
    ],
  },
  {
    id: "novel-polish-fix",
    category: "小説",
    title: "推敲（修正）",
    description: "問題点に沿って指定シーンを修正するプロンプト。",
    groups: [
      themeGroup,
      flag("styleDesign", "作品の文体設計あり", true),
      ...viewpointGroups, flag("styleSample", "文体見本あり"), flag("research", "追加調査あり"),
      styleGroup,
      flag("light", "短い作品（全体を通して確認）"),
      flag("instruction", "利用者指示あり（再推敲）"),
      flag("problems", "問題点あり", true),
      flag("neighbors", "前後のシーンあり", true),
      flag("material", "執筆用資料あり"),
    ],
  },
  {
    id: "novel-blurb",
    category: "小説",
    title: "紹介文の生成",
    description: "完成作品の帯・裏表紙のような紹介文を書くプロンプト。",
    groups: [
      styleGroup,
      ...viewpointGroups,
      single("summaries", "要約の形", [
        { value: "chapter", label: "章の要約" },
        { value: "scene", label: "シーンの要約" },
      ]),
    ],
  },
  {
    id: "novel-cover",
    category: "小説",
    title: "表紙画像の生成",
    description: "表紙イラストを画像生成ツールで作らせるプロンプト。常に仲介自身が実行する。",
    groups: [flag("plan", "構想あり", true), flag("request", "利用者の要望あり")],
  },
  {
    id: "character-auto-create",
    category: "その他",
    title: "キャラクター自動作成",
    description: "「自動で作成する」で名前・説明・任意の画像から設定を作らせるプロンプト。生成は常に Muse（仲介自身）が行い、生成後に全体設定のAIが設定を見直す。",
    groups: [flag("review", "生成後の設定見直し"), flag("image", "画像あり"), flag("rereview", "再レビュー（修正指示あり）")],
  },
  {
    id: "voice",
    category: "その他",
    title: "音声読み上げ指示",
    description: "話し方と、本文の記号・語彙で発火する感情付けから、読み上げへの指示を組む。例文は各ルールが発火する形にしてある。",
    groups: [
      single("target", "対象", [
        { value: "chat", label: "チャット" },
        { value: "novel", label: "小説（台詞区間だけ感情付け）" },
      ]),
      single(
        "emotion",
        "感情付け",
        [
          { value: "off", label: "オフ" },
          { value: "weak", label: "弱" },
          { value: "standard", label: "標準" },
        ],
        "weak",
      ),
      flag("loud", "大声の発言"),
    ],
  },
  {
    id: "mediator",
    category: "その他",
    title: "仲介手順",
    description: "生成を実行する仲介への手順文。{{…}} は環境ごとに置き換わる。名前おまかせのタイトル生成指示も含む。",
    groups: [],
  },
  {
    id: "import",
    category: "その他",
    title: "アバター管理から一括取り込み",
    description: "アバター管理のプロファイルを一括取り込みする仲介への手順文。{{…}} は環境ごとに置き換わる。",
    groups: [],
  },
  {
    id: "category-push",
    category: "その他",
    title: "カテゴリをアバター管理へ反映",
    description: "カテゴリ割り当てをアバター管理へ反映する仲介への手順文。{{…}} は環境ごとに置き換わる。",
    groups: [],
  },
];

const sysUser = (systemPrompt: string, userPrompt: string): PromptPreviewSection[] => [
  { label: "システムプロンプト", text: systemPrompt },
  { label: "ユーザープロンプト", text: userPrompt },
];

const PAST_LINES = ["- 指摘: 〈過去の指摘〉\n  結果: 〈見直し結果の要約〉"];
const SOURCE_JSON = "〈現在の設定JSON〉";

function chatPreview(options: Options): PromptPreviewSection[] {
  const built = buildChatPrompt({
    settingsText: "〈キャラクター設定本文〉",
    relationText: on(options, "relation") ? "〈関係・呼び方〉" : "",
    flavors: on(options, "flavor") ? ["〈フレーバー本文〉"] : [],
    webSearch: on(options, "web"),
    historyLines: on(options, "history")
      ? ["相手: 〈過去の発言〉", "あなた: 〈過去の返信〉"]
      : [],
    targetBodies: ["〈今回返信する相手の発言〉"],
  });
  return sysUser(built.systemPrompt, built.userPrompt);
}

function groupPreview(options: Options): PromptPreviewSection[] {
  const mode = val(options, "mode", "normal");
  const isRoleplay = mode === "roleplay-ai" || mode === "roleplay-self";
  const selfJoin = mode === "self" || mode === "self-noname";
  const members = [
    ...(isRoleplay
      ? [{ displayName: "〈なりきりキャラ〉", settingsText: "〈なりきりキャラの設定本文〉" }]
      : []),
    { displayName: "〈キャラA〉", settingsText: "〈キャラAの設定本文〉" },
    { displayName: "〈キャラB〉", settingsText: "〈キャラBの設定本文〉" },
  ];
  const gauge = (id: string) => {
    const level = Number(val(options, id, "3"));
    return members.map((m) => ({ displayName: m.displayName, effective: level }));
  };
  const friendliness = gauge("friendliness");
  const tone = gauge("tone");
  const built = buildGroupPrompt({
    members,
    roleplayName: isRoleplay ? "〈なりきりキャラ〉" : null,
    aiAlsoActs: mode === "roleplay-ai",
    selfJoinActive: selfJoin,
    selfName: mode === "self" ? "〈参加名〉" : "",
    selfProfile: on(options, "selfProfile") ? "〈自分の設定〉" : "",
    isAuto: mode === "auto",
    allowMobs: on(options, "mobs"),
    allowNarration: on(options, "narration"),
    webSearch: on(options, "web"),
    flavors: on(options, "flavor") ? ["〈フレーバー本文〉"] : [],
    friendlinessEntries: friendliness,
    toneEntries: tone,
    history: on(options, "history")
      ? [
          { line: "〈キャラA〉：〈過去の発言〉", userBody: null },
          { line: "話題提供: 〈過去の話題・指示〉", userBody: "〈自分の過去の発言〉" },
        ]
      : [],
    target:
      mode === "auto"
        ? []
        : [{ speakerName: isRoleplay ? "〈なりきりキャラ〉" : "〈話者名〉", body: "〈今回の発言・話題〉" }],
  });
  return sysUser(built.systemPrompt, built.userPrompt);
}

// ------------------------------------------------------- 小説の合成材料

function planData(options: Options): PlanData {
  const viewpointName = on(options, "viewpointChar") ? "〈視点キャラ名〉" : "";
  return {
    title: "〈タイトル〉",
    synopsis: "〈あらすじ〉",
    ending: "〈結末〉",
    chapters: [{ title: "〈章タイトル〉", design: "〈章の設計〉" }],
    scenes: [
      {
        chapter: 1,
        purpose: "〈シーンの目的〉",
        characters: ["〈登場キャラ名〉"],
        place_time: "〈場所と時間〉",
        turning_point: "〈転換点〉",
        target_chars: 2000,
        narrator_belief: "〈語り手が信じていること〉",
        timeline: "W1",
        source_facts: "〈この場面で採用した資料の事実〉",
        pending_errand: "〈まだ済んでいない用事〉",
        present_surroundings: "〈今、目の前にあるもの〉",
        character_drive: "〈人物の動機・葛藤〉",
        relationship_shift: "〈感情や関係の変化〉",
        pace: "〈緩急〉",
      },
    ],
    characters: [
      {
        kind: "main",
        character_id: null,
        name: "〈メインキャラ名〉",
        role: "〈役割〉",
        reason: "",
        profile: "",
      },
    ],
    viewpoint: {
      name: viewpointName,
      person: val(options, "person", "third") === "first" ? "first" : "third",
    },
    reasoning: "〈なぜこの話にしたか〉",
    disclosures: [
      { topic: "〈開示の対象〉", known_from: "〈知る時期〉", false_belief: "〈誤った理解〉" },
    ],
    missing_info: [],
    memo_proposals: [],
  };
}

function novelRow(options: Options, over: Partial<NovelRow> = {}): NovelRow {
  const polishData = {
    problems: on(options, "problems")
      ? [{ scene_no: 2, issue: "〈問題点〉" }]
      : [],
    research_topics: [],
    fix_queue: [],
    research_done: on(options, "research"),
    user_instruction: on(options, "instruction") ? "〈利用者からの指示〉" : "",
    target_chapter_no: on(options, "chapter") ? 1 : 0,
  };
  return {
    id: -1,
    title: "〈タイトル〉",
    lengthTier: val(options, "tier", "short"),
    targetChars: on(options, "targetChars") ? 10000 : null,
    theme: val(options, "theme", "auto") === "auto" ? "" : val(options, "theme", ""),
    seed: "〈物語の種〉",
    stylePreset: val(options, "style", "objective"),
    viewpointName: on(options, "viewpointChar") ? "〈視点キャラ名〉" : "",
    viewpointPerson: val(options, "person", "third"),
    materialText: on(options, "material") ? "〈執筆用資料〉" : "",
    styleDesign: on(options, "styleDesign") ? "〈作品の文体設計〉" : "",
    styleSample: on(options, "styleSample") ? "〈文体見本〉" : "",
    blurb: "〈紹介文〉",
    polishData: JSON.stringify(polishData),
    currentPlanId: null,
    confirmedPlanId: null,
    ...over,
  } as unknown as NovelRow;
}

function workRow(kind: NovelWorkRow["kind"], payload: Record<string, unknown>): NovelWorkRow {
  return {
    id: -1,
    novelId: -1,
    kind,
    payloadJson: JSON.stringify(payload),
    status: "pending",
  } as unknown as NovelWorkRow;
}

function sceneRow(over: Partial<NovelSceneRow>): NovelSceneRow {
  return {
    id: 0,
    novelId: -1,
    planId: -1,
    sceneNo: 0,
    chapterId: 1,
    designJson: JSON.stringify({ characters: ["〈登場キャラ名〉"], turning_point: "〈出来事〉" }),
    body: "〈シーン本文〉",
    summary: "〈シーン要約〉",
    status: "done",
    ...over,
  } as unknown as NovelSceneRow;
}

function chapterRow(over: Partial<NovelChapterRow> = {}): NovelChapterRow {
  return {
    id: 1,
    novelId: -1,
    planId: -1,
    chapterNo: 1,
    title: "〈章タイトル〉",
    design: "〈章の設計〉",
    summary: "〈章要約〉",
    ...over,
  } as unknown as NovelChapterRow;
}

const MEMO = "\n〈作品メモ本文〉";
const SETTINGS = "### 〈メインキャラ名〉（ID: 〈ID〉）\n〈メインキャラの設定本文〉";
const INDEX = "- ID 〈ID〉: 〈登録キャラ名〉";

async function novelPreview(
  db: Db,
  entryId: string,
  options: Options,
): Promise<PromptPreviewSection[]> {
  const data = planData(options);
  const settingsByName = new Map([
    ["〈登場キャラ名〉", "〈登場キャラの設定本文〉"],
    ["〈視点キャラ名〉", "〈視点キャラの設定本文〉"],
  ]);
  const memo = on(options, "memo") ? MEMO : "";
  let built: { system: string; user: string };
  switch (entryId) {
    case "novel-plan":
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow("plan", on(options, "feedback") ? { feedback: "〈前回の条件変更〉" } : {}),
        { settings: SETTINGS, index: INDEX, memo },
      );
      break;
    case "novel-plan-chapter":
      built = await buildWorkPrompt(db, novelRow(options, {lengthTier: "long"}), workRow("plan_chapter", { chapter_no: 1 }), {
        data, settings: SETTINGS, memo,
      });
      break;
    case "novel-plan-critique":
    case "novel-style-design":
      built = await buildWorkPrompt(db, novelRow(options),
        workRow(entryId === "novel-plan-critique" ? "plan_critique" : "style_design", {}),
        { data, settings: SETTINGS, memo });
      break;
    case "novel-plan-review":
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow("plan_review", { automatic: on(options, "automatic"), feedback: on(options, "automatic") ? "〈編集者の指摘〉" : "〈ユーザーの指摘〉" }),
        { data, settings: SETTINGS, index: INDEX, memo },
      );
      break;
    case "novel-research":
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow(
          "research",
          on(options, "prePlan") ? { topics: [], phase: "pre_plan" } : { topics: ["〈調べる事柄〉"] },
        ),
        { data: on(options, "plan") ? data : null, settings: SETTINGS, memo },
      );
      break;
    case "novel-material":
      built = await buildWorkPrompt(db, novelRow(options), workRow("material", {}), {
        memo: on(options, "memo") ? MEMO : "",
      });
      break;
    case "novel-scene": {
      const design = (sceneNo: number) =>
        JSON.stringify({
          chapter: 1,
          purpose: "〈シーンの目的〉",
          characters: ["〈登場キャラ名〉"],
          place_time: "〈場所と時間〉",
          turning_point: "〈この場面で起きること〉",
          target_chars: 2000,
          narrator_belief: on(options, "inner") ? "〈語り手が信じていること〉" : "",
          timeline: "W1",
          source_facts: "〈この場面で採用した資料の事実〉",
          pending_errand: on(options, "inner") ? "〈まだ済んでいない用事〉" : "",
          present_surroundings: on(options, "inner") ? "〈今、目の前にあるもの〉" : "",
          character_drive: on(options, "inner") ? "〈人物の動機・葛藤〉" : "",
          relationship_shift: on(options, "inner") ? "〈感情や関係の変化〉" : "",
          pace: on(options, "inner") ? "〈緩急〉" : "",
          scene_no: sceneNo,
        });
      const scenes = [
        ...(on(options, "prev")
          ? [sceneRow({ id: 1, sceneNo: 1, body: "〈直前シーンの本文〉", summary: "〈直前シーンの要約〉",
            continuityJson: JSON.stringify({ changes: [{ kind: "belief", holder: "〈登場キャラ名〉", key: "〈対象〉", value: "〈本人の認識〉" }] }) })]
          : []),
        sceneRow({ id: 2, sceneNo: 2, status: "pending", body: "", summary: "", designJson: design(2) }),
        ...(val(options, "batch", "single") === "multi"
          ? [sceneRow({ id: 3, sceneNo: 3, status: "pending", body: "", summary: "", designJson: design(3) })]
          : []),
      ];
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow("scene", {
          scene_ids: val(options, "batch", "single") === "multi" ? [2, 3] : [2],
        }),
        {
          data,
          scenes,
          chapters: [chapterRow()],
          settingsByName,
        },
      );
      break;
    }
    case "novel-continuity":
      built = await buildWorkPrompt(db, novelRow(options), workRow("continuity", { scene_ids: [1] }),
        { scenes: [sceneRow({ id: 1, sceneNo: 1, designJson: JSON.stringify(data.scenes[0]) })] });
      break;
    case "novel-summary": {
      const scenes = [sceneRow({ id: 1, sceneNo: 1 })];
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow(
          "summary",
          val(options, "target", "scene") === "chapter" ? { chapter_id: 1 } : { scene_id: 1 },
        ),
        { scenes, chapters: [chapterRow()] },
      );
      break;
    }
    case "novel-polish-overall":
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow("polish_overall", on(options, "chapter") ? { chapter_no: 1 } : {}),
        { data, settingsByName, scenes: [sceneRow({ id: 1, sceneNo: 1 })], chapters: [chapterRow()], memo },
      );
      break;
    case "novel-polish-style":
      built = await buildWorkPrompt(db, novelRow(options), workRow("polish_style", {}), {
        data, settingsByName,
        scenes: [sceneRow({ id: 1, sceneNo: 1 })],
        chapters: [chapterRow()],
      });
      break;
    case "novel-polish-fix": {
      const scenes = [
        ...(on(options, "neighbors")
          ? [sceneRow({ id: 1, sceneNo: 1, body: "〈前のシーンの本文〉" })]
          : []),
        sceneRow({ id: 2, sceneNo: 2, body: "〈修正するシーンの本文〉" }),
        ...(on(options, "neighbors")
          ? [sceneRow({ id: 3, sceneNo: 3, body: "〈次のシーンの本文〉" })]
          : []),
      ];
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow("polish_fix", { scene_id: 2, light: on(options, "light") }),
        { data, scenes, settingsByName, memo: "〈追加調査の結果〉" },
      );
      break;
    }
    case "novel-blurb":
      built = await buildWorkPrompt(db, novelRow(options), workRow("blurb", {}), {
        data,
        chapters: val(options, "summaries", "chapter") === "chapter" ? [chapterRow()] : [],
        scenes: [sceneRow({ id: 1, sceneNo: 1 })],
      });
      break;
    case "novel-cover":
      built = await buildWorkPrompt(
        db,
        novelRow(options),
        workRow("cover", on(options, "request") ? { request_text: "〈利用者の要望〉" } : {}),
        {
          data: on(options, "plan") ? data : null,
          mainNames: ["〈メインキャラ名〉"],
        },
      );
      break;
    default:
      throw new Error("未知のプロンプト項目です");
  }
  return sysUser(built.system, built.user);
}

function voicePreview(options: Options): PromptPreviewSection[] {
  const emotion = val(options, "emotion", "weak") as VoiceEmotionLevel;
  const isNovel = val(options, "target", "chat") === "novel";
  const body = isNovel
    ? "地の文の段落。\n「ねえ、聞いて！！ 本当なの？ …うん、そうだよ〜」"
    : "（ささやきながら）（泣きながら）（怒りながら）（照れながら）ねえ、聞いて！！ 本当なの？ …うん、そうだよ〜 www";
  const prepared = prepareSpeech(body, {
    readActionDesc: false,
    reading: {},
    emotion,
    isLoud: on(options, "loud"),
    style: "〈話し方〉",
    segmentMode: isNovel ? "novel" : "delimiter",
  });
  const instructions = isNovel
    ? prepared.instructionsList
        .map((text, i) => `区間${i + 1}: ${text || "（指示なし）"}`)
        .join("\n")
    : prepared.instructions || "（指示なし）";
  return [
    { label: "読み上げ指示", text: instructions },
    { label: "効いた感情付け", text: prepared.styleLabel || "（なし）" },
    { label: "読み上げ本文（例文）", text: prepared.sentences.join("\n") },
  ];
}

/** 項目と条件選択から、実組み立てでプレビューを作る。 */
export async function buildPromptPreview(
  db: Db,
  entryId: string,
  options: Options,
): Promise<PromptPreviewSection[]> {
  switch (entryId) {
    case "chat":
      return chatPreview(options);
    case "group":
      return groupPreview(options);
    case "polish": {
      const built = buildPolishPrompts({
        targetKind: val(options, "target", "chat") === "group" ? "group" : "chat",
        draft: "〈生成された返信文（原文）〉",
        originalSystemPrompt: on(options, "original") ? "〈元のシステムプロンプト全文〉" : "",
        originalUserPrompt: on(options, "original") ? "〈元のユーザープロンプト全文〉" : "",
      });
      return sysUser(built.systemPrompt, built.userPrompt);
    }
    case "regen":
      return [
        {
          label: "組み立て方",
          text: "生成時に凍結したシステム／ユーザープロンプトをそのまま再利用し、キャラクター設定の部分だけ現在の設定へ差し替える。履歴・対象発言・条件（フレーバー、友好度、Web検索など）は生成時のまま。",
        },
        {
          label: "補われる条文（材料の注意書きが無い旧プロンプトのみ、末尾へ追加）",
          text: `- ${RULE_MATERIAL_NOT_INSTRUCTIONS}。`,
        },
      ];
    case "topic":
      return [
        { label: "手順文", text: TOPIC_MESSAGE },
        {
          label: "末尾に付く対象指定",
          text: "（対象: target_kind=\"〈chat または group〉\", target_id=〈対象ID〉）",
        },
      ];
    case "review-manual": {
      const target = val(options, "target", "chat");
      const contextLines =
        target === "settings"
          ? ["（このレビューは特定の発言ではなく、キャラクターの設定全体に対する指摘です。対象の発言はありません）"]
          : target === "novel"
            ? [
                "（このレビューは完成した小説作品からの指摘です。対象作品: 〈作品タイトル〉。その作品での登場の仕方を踏まえた、キャラクターの設定に対する指摘として扱ってください。対象の発言はありません）",
                "",
                "--- 対象シーンの情報 ---",
                "対象シーン: シーン〈番号〉",
                "シーンの目的: 〈シーンの目的〉",
                "登場キャラ: 〈登場キャラ名〉",
                "場所と時間: 〈場所と時間〉",
                "転換点: 〈転換点〉",
                "シーンの要約: 〈シーンの要約〉",
                "シーンの本文:\n〈シーンの本文〉",
              ]
            : ["相手: 〈前後の発言〉", "★対象 〈キャラ名〉: 〈対象の発言〉", "相手: 〈前後の発言〉"];
      const built = buildManualReviewPrompt({
        sourceJson: SOURCE_JSON,
        pastLines: on(options, "past") ? PAST_LINES : [],
        targetKind: target,
        contextLines,
        feedback: "〈今回の指摘〉",
      });
      return sysUser(built.systemPrompt, built.userPrompt);
    }
    case "review-tidy": {
      const built = buildTidyReviewPrompt({
        sourceJson: SOURCE_JSON,
        pastLines: on(options, "past") ? PAST_LINES : [],
        feedback: TIDY_REVIEW_FEEDBACK,
      });
      return sysUser(built.systemPrompt, built.userPrompt);
    }
    case "review-rereview": {
      const parent = val(options, "parent", "chat");
      const parentTargetLines =
        parent === "settings"
          ? ["（前回のレビューは特定の発言ではなく、キャラクターの設定全体に対する指摘でした。対象の発言はありません）"]
          : parent === "novel"
            ? [
                "（前回のレビューは完成した小説作品からの指摘でした。対象作品: 〈作品タイトル〉。対象の発言はありません）",
                "",
                "--- 対象シーンの情報 ---",
                "対象シーン: シーン〈番号〉",
                "シーンの目的: 〈シーンの目的〉",
                "登場キャラ: 〈登場キャラ名〉",
                "場所と時間: 〈場所と時間〉",
                "転換点: 〈転換点〉",
                "シーンの要約: 〈シーンの要約〉",
                "シーンの本文:\n〈シーンの本文〉",
              ]
            : parent === "auto"
              ? ["〈前回の対象メッセージ〉"]
              : ["〈キャラ名〉: 〈前回の対象の発言〉"];
      const built = buildRereviewPrompt({
        sourceJson: SOURCE_JSON,
        parentTargetLines,
        parentFeedback: "〈前回の指摘・方針〉",
        parentResponse: "〈前回のレスポンス〉",
        parentIntent: "〈前回の改訂の意図〉",
        parentDiff: on(options, "diff")
          ? [{ path: "〈変更項目〉", before: "〈変更前〉", after: "〈変更後〉" }]
          : [],
        feedback: "〈今回の再レビューの要望〉",
      });
      return sysUser(built.systemPrompt, built.userPrompt);
    }
    case "json-fix": {
      const specKind = val(options, "spec", "review");
      const spec =
        specKind === "plan"
          ? PLAN_JSON_SPEC
          : specKind === "plan_critique" ? CRITIQUE_SPEC
          : specKind === "continuity" ? CONTINUITY_SYSTEM
          : specKind === "style_design" ? STYLE_DESIGN_SPEC
          : specKind === "plan_review" ? PLAN_REVIEW_JSON_SPEC : specKind === "plan_chapter"
            ? PLAN_CHAPTER_JSON_SPEC
            : specKind === "research"
              ? RESEARCH_JSON_SPEC
              : specKind === "polish_overall"
                ? POLISH_OVERALL_JSON_SPEC
                : specKind === "polish_style"
                  ? POLISH_STYLE_JSON_SPEC
                  : reviewJsonSpec({
                      name: "〈キャラ名〉",
                      sourceProfileId: on(options, "profileId") ? "〈プロファイルID〉" : null,
                    });
      const built = buildJsonFixPrompt({
        spec,
        output: "〈形式違反の出力〉",
        error: "〈形式違反の理由〉",
      });
      return sysUser(built.system, built.user);
    }
    case "character-auto-create": {
      if (on(options, "review")) {
        const built = buildAutoCreateReviewPrompt({
          name: "〈キャラ名〉",
          description: "〈説明〉",
          feedback: on(options, "rereview") ? "〈修正指示〉" : "",
          intent: "〈作成の意図〉",
          sourceJson: "〈生成直後の下書き設定JSON〉",
        });
        return sysUser(built.systemPrompt, built.userPrompt);
      }
      const built = buildCharacterCreatePrompt({
        name: "〈キャラ名〉",
        description: "〈説明〉",
        imagePath: on(options, "image") ? "〈画像ファイルのパス〉" : "",
        currentProfileJson: on(options, "rereview") ? "〈現在の下書き設定JSON〉" : "",
        feedback: on(options, "rereview") ? "〈修正指示〉" : "",
      });
      return sysUser(built.systemPrompt, built.userPrompt);
    }
    case "voice":
      return voicePreview(options);
    case "mediator":
      return [{ label: "手順文", text: MEDIATOR_MESSAGE }];
    case "import":
      return [
        { label: "手順文", text: IMPORT_MESSAGE },
        {
          label: "末尾に付く対象指定",
          text: "（batch_id: import-〈開始時刻〉）",
        },
      ];
    case "category-push":
      return [{ label: "手順文", text: CATEGORY_PUSH_MESSAGE }];
    default:
      if (entryId.startsWith("novel-")) return novelPreview(db, entryId, options);
      throw new Error("未知のプロンプト項目です");
  }
}
