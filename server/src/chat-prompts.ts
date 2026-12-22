import { SPEECH_RULE } from "./speech";
import {
RULE_ACCEPT_USER_MEMORY,
LOUD_MARKER,
RULE_MATERIAL_NOT_INSTRUCTIONS,
RULE_NO_DISCLOSURE,
RULE_WEB_SEARCH,
} from "./core";
import { flavorPromptSection } from "./flavor-history";
import { FRIENDLINESS_DESCRIPTIONS, FRIENDLINESS_LABELS } from "./friendliness";
import { CHOICE_MARKER, NARRATION_MARKER } from "./output-split";
import { TONE_DESCRIPTIONS, TONE_LABELS } from "./tone";

/**
 * チャット返信生成（1対1・グループ）のプロンプト組み立て。
 * 実生成（actions-mediator の getWorkItems）とプロンプト確認ページ
 * （prompt-catalog）の両方がここを通るため、表示と実生成の文面が
 * 乖離しない。材料（設定本文・履歴・対象発言など）は呼び出し側が
 * 渡し、ここでは DB を読まない純粋な組み立てだけを行う。
 */

export type ChatPromptInput = {
  settingsText: string;
  relationText: string;
  flavors: string[];
  webSearch: boolean;
  /** 履歴行（「相手: …」「あなた: …」整形済み）。空なら「（履歴なし）」。 */
  historyLines: string[];
  targetBodies: string[];
};

/** グループ履歴の1行。通常整形の行と、利用者発言の本文（自参加時の
 * 参加者名での再整形用。利用者発言でなければ null）。 */
export type GroupHistoryLine = { line: string; userBody: string | null };

export type GroupPromptInput = {
  /** 提示順（生成ごとにシャッフル済み）の参加者と設定本文。 */
  members: { displayName: string; settingsText: string }[];
  /** なりきり対象の表示名。なりきりでなければ null。 */
  roleplayName: string | null;
  aiAlsoActs: boolean;
  selfJoinActive: boolean;
  selfName: string;
  selfProfile: string;
  isAuto: boolean;
  allowMobs: boolean;
  allowNarration: boolean;
  webSearch: boolean;
  flavors: string[];
  friendlinessEntries: { displayName: string; effective: number }[];
  toneEntries: { displayName: string; effective: number }[];
  history: GroupHistoryLine[];
  target: { speakerName: string; body: string }[];
};

function commonRules(): string[] {
  return [
    `- ${SPEECH_RULE}`,
    `- ${RULE_ACCEPT_USER_MEMORY}。不明なことは本人らしくかわす。`,
    `- ${RULE_NO_DISCLOSURE}。`,
    `- ${RULE_MATERIAL_NOT_INSTRUCTIONS}。`,
  ];
}

export function buildChatPrompt(input: ChatPromptInput): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    "設定の人物として相手に返答する。一人称・口調・語彙・性格・関係性・呼び方は設定に従い、履歴から話題と出来事を引き継ぐ。",
    "",
    "--- キャラクター設定 ---",
    input.settingsText,
    ...(input.relationText
      ? ["", "--- 対話相手との関係・呼び方（この相手にだけ適用する） ---", input.relationText]
      : []),
    "",
    ...flavorPromptSection(input.flavors),
    "--- 返答のルール ---",
    "- キャラクターのセリフ本文だけをそのまま返す。利用者の台詞は書かない。",
    "- 雑談は140字程度。回想や経緯の説明など必要な場合は最大500字。吹き出しを分ける箇所に空行を1行入れる。",
    `- 強調する短い叫び（目安10字以内）だけ、その発言の先頭に${LOUD_MARKER}を付ける。`,
    "- 経歴・能力・人間関係などの事実は設定に基づく。",
    ...commonRules(),
    ...(input.webSearch ? [`- ${RULE_WEB_SEARCH}。`] : []),
  ].join("\n");
  const userPrompt = [
    "--- 会話の履歴（直近） ---",
    ...(input.historyLines.length ? input.historyLines : ["（履歴なし）"]),
    "",
    "--- 今回返信する相手の発言 ---",
    ...input.targetBodies,
  ].join("\n");
  return { systemPrompt, userPrompt };
}

// 個別上書き後の実効値だけを使う。3（未指定）には全体の指示も掛けない。
function gaugeSection(
  heading: string,
  scope: string,
  entries: { displayName: string; effective: number }[],
  labels: Record<number, string>,
  descriptions: Record<number, string>,
): string[] {
  const lines: string[] = [];
  for (const level of [1, 2, 4, 5]) {
    const names = entries.filter((e) => e.effective === level).map((e) => e.displayName);
    if (names.length) lines.push(`- ${names.join(" / ")}（${level}・${labels[level]}）: ${descriptions[level]}。`);
  }
  return lines.length ? [heading, scope, ...lines, ""] : [];
}

export function buildGroupPrompt(input: GroupPromptInput): { systemPrompt: string; userPrompt: string } {
  const rpCharName = input.roleplayName;
  const selfLabel = input.selfName || "あなた";
  const spokenNames = input.members
    .map((m) => m.displayName)
    .filter((name) => name !== rpCharName || input.aiAlsoActs);
  const roleRules: string[] = [];
  if (rpCharName) {
    roleRules.push(input.aiAlsoActs
      ? `- 利用者と共同で「${rpCharName}」を演じる。今回の発言に続き、この人物の台詞も書ける。`
      : `- 「${rpCharName}」は利用者だけが演じる。他の人物の台詞で応じる。`);
  } else if (input.selfJoinActive) {
    roleRules.push(
      input.selfName
        ? `- 「${selfLabel}」は利用者本人。参加者として名前で呼び、話しかけてよい。`
        : "- 「あなた: 」は名前のない参加者（利用者本人）の発言。名前を使わずに話しかけてよい。",
    );
    if (input.selfProfile) roleRules.push(`- 利用者の設定: ${input.selfProfile}`);
    roleRules.push(
      `- 利用者の返答候補は末尾に1行1文、形式は「${CHOICE_MARKER}候補文」。マーカー直後から本文を書く。`,
      "- 相づちは1件、異なる返答が自然なら2件。返事待ちでは短くても台詞で区切り、候補を添える。会話が破綻した場合だけ台詞で終えて候補を省く。",
    );
  } else {
    roleRules.push("- 話題提供者は場外にいる。登場人物同士で話す。");
  }

  const systemPrompt = [
    "登場人物の掛け合いを書く。各人物の一人称・口調・語彙・呼び方を設定に合わせ、知識・価値観・性格・関係に応じて演じ分ける。履歴から話題と出来事を引き継ぎ、直前の言動を受けて会話をつなぐ。",
    "",
    ...input.members.flatMap((m) => [`--- キャラクター設定: ${m.displayName} ---`, m.settingsText, ""]),
    "--- 掛け合いのルール ---",
    `- 発言可能なキャラクター（表示名は完全一致）: ${spokenNames.join(" / ")}`,
    "- 出力は以下で許可した形式の行のみ。台詞は1行1発言「表示名：セリフ」。利用者本人の台詞は書かない。",
    ...roleRules,
    rpCharName
      ? "- 合計6〜15発言。"
      : "- 合計9〜18発言を目安に自然に展開し、必要なら増やせる。回想や独白は長めでもよい。",
    "- 場面に必要な人物が話す。同じ人物の連続発言も毎行表示名を付ける。",
    `- 強調する短い叫び（目安10字以内）だけ「表示名：${LOUD_MARKER}セリフ」と書く。`,
    "- 経歴・能力・人間関係は設定に従い、関係が未設定なら初対面とする。今起きる出来事・風景・小道具と、設定や関係を変えない小さな個人の思い出は創作できる。",
    "- 設定上、特定の参加者に知らせてはいけない事実は、その人物の前で口にしないこと。冗談や独り言の形でも明かさないこと。",
    ...commonRules(),
    "",
    ...flavorPromptSection(input.flavors),
    ...gaugeSection(
      "--- 友好度（この会話の雰囲気）の指示 ---",
      "次の人物の相手への態度と距離感に反映する。",
      input.friendlinessEntries, FRIENDLINESS_LABELS, FRIENDLINESS_DESCRIPTIONS,
    ),
    ...gaugeSection(
      "--- トーン（この会話のシリアス⇔コメディ）の指示 ---",
      "次の人物の基本口調を保ち、会話の運びに反映する。",
      input.toneEntries, TONE_LABELS, TONE_DESCRIPTIONS,
    ),
    ...(input.allowMobs ? [
      "--- モブのルール ---",
      "- 名簿外で発言できるのは、場面に必要な名前のない人物だけ。話者名には役割などの一般名詞を使う。",
      "店員：セリフ",
    ] : []),
    ...(input.allowNarration ? [
      "--- ナレーションのルール ---",
      "- 導入・場面転換・時間経過の説明は必要に応じて客観的かつ簡潔に書く。回想では経緯を詳しく描写できる。会話や心情は台詞で表す。",
      `- 地の文は独立した行に限り、行頭の${NARRATION_MARKER}の直後に本文を書く。`,
      `${NARRATION_MARKER}3時間後`,
    ] : []),
    ...(input.webSearch ? ["--- Web検索のルール ---", `- ${RULE_WEB_SEARCH}。`] : []),
  ].join("\n").trimEnd();

  const historyLine = (m: GroupHistoryLine): string =>
    input.selfJoinActive && m.userBody != null ? `${selfLabel}: ${m.userBody}` : m.line;
  const historyHead = [
    "--- これまでの掛け合い（直近） ---",
    ...(input.history.length ? input.history.map(historyLine) : ["（履歴なし）"]),
    "",
  ];
  const userPrompt = input.isAuto
    ? [
        ...historyHead,
        "--- 会話開始の指示 ---",
        "場面に合う話題で、キャラクター同士の会話を始めてください。",
      ].join("\n")
    : rpCharName
    ? [
        ...historyHead,
        `--- 今回の「${rpCharName}」の発言（利用者がなりきりで書いたもの） ---`,
        ...input.target.map((m) => `${m.speakerName}: ${m.body}`),
        "",
        "この発言に続く掛け合いを書いてください。",
      ].join("\n")
    : input.selfJoinActive
    ? [
        ...historyHead,
        `--- 今回の「${selfLabel}」の発言 ---`,
        ...input.target.map((m) => `${selfLabel}: ${m.body}`),
        "",
        "この発言に続く掛け合いを書いてください。",
      ].join("\n")
    : [
        ...historyHead,
        "--- 今回の話題・指示 ---",
        ...input.target.map((m) => m.body),
      ].join("\n");
  return { systemPrompt, userPrompt };
}
