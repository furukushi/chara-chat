import assert from "node:assert/strict";
import test from "node:test";
import { buildExportProfileJson, clearRelationFields, preserveRelationFields, profileToParts } from "../server/src/profile";
import { applySettingsFormToProfile, profileToSettingsForm } from "../server/src/settings-form";
import { buildCharacterCreatePrompt } from "../server/src/settings-guide";
import { buildAutoCreateReviewPrompt } from "../server/src/review-prompts";
import { buildChatPrompt } from "../server/src/chat-prompts";
import { extractChatBlocks } from "../server/src/regen";
import { SETTINGS_GUIDE } from "../server/src/settings-guide";
import type { CharacterRow } from "../server/src/core";

const fullProfile = {
  format: "avatar-profile",
  format_version: "1.0",
  name: "テストキャラ",
  summary: "概要本文",
  greeting: "やあ、来たね",
  avatar_memory: "昔の出来事",
  call_user_as: "先輩",
  background: {
    text: "人物設定本文",
    link_summary: "参考リンクのまとめ本文",
    portrayal_focus: "卒業直後",
    video_notes: "行動の補足本文",
    user_relationship: "後輩として慕う",
  },
  speech: {
    style: "穏やかな口調",
    structured: { first_person: "私", second_person: "君", memo: "語尾は伸ばさない" },
  },
  flavor: {
    level: 3,
    traits: [
      { label: "褒められると照れる", frequency: 4, scenes: ["ふだん"], examples: ["えへへ"], enabled: true },
    ],
  },
  image_base: { elements: { 髪: "黒髪" } },
};

test("設定本文は新見出し・新順序で組み立てられ、関係は互換保持用に分離される", () => {
  const parts = profileToParts(fullProfile);
  const headings = [...parts.settingsText.matchAll(/^「(.+)」$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, [
    "名前",
    "人物概要",
    "演じる時期・状況",
    "人物設定",
    "過去の出来事・思い出",
    "外見の特徴",
    "話し方",
    "挨拶の例",
    "反応・振る舞いの特徴",
    "行動・態度の補足",
  ]);
  // 話し方節の内部順序: 一人称 → 一般的な二人称 → 本文 → 補足規則
  const speech = parts.settingsText.split("「話し方」\n")[1]!.split("\n\n「挨拶の例」")[0]!;
  assert.equal(
    speech,
    "一人称: 私\n一般的な二人称: 君\n\n穏やかな口調\n\n話し方の補足規則: 語尾は伸ばさない",
  );
  // 演じる時期・状況の適用指示は括弧注記ではなく通常の文
  assert.match(parts.settingsText, /卒業直後\nこの時期・状況を前提に、知識、口調、態度、振る舞いを合わせてください。/);
  // 特性行と頻度説明
  assert.match(parts.settingsText, /頻度は0〜5で、数値が大きいほどよく表れます。出る場面が指定されている特徴は、その場面で特に表れます。/);
  assert.match(parts.settingsText, /- 褒められると照れる（頻度: 4\/5、出る場面: ふだん）（発話例: 「えへへ」）/);
  // link_summary（参考リンクのまとめ）は生成対象外のメモで、設定本文に入らない
  assert.doesNotMatch(parts.settingsText, /参考リンクのまとめ本文/);
  // 関係・呼び方は設定本文に入らず、アバター管理互換の保持用に分離される
  assert.doesNotMatch(parts.settingsText, /後輩として慕う|先輩/);
  assert.equal(parts.relationText, "「利用者との関係」\n後輩として慕う\n\n「利用者の呼び方」\n先輩");
});

test("空の節は見出しごと省略され、補足だけでも出力される", () => {
  const parts = profileToParts({
    format: "avatar-profile",
    name: "名前だけ",
    background: { video_notes: "補足のみ" },
    speech: { structured: { first_person: "俺" } },
  });
  const headings = [...parts.settingsText.matchAll(/^「(.+)」$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, ["名前", "話し方", "行動・態度の補足"]);
  assert.match(parts.settingsText, /「話し方」\n一人称: 俺/);
  assert.equal(parts.relationText, "");
});

test("1対1プロンプトに「関係・呼び方」は含まれず、話し方優先ルールは残る", () => {
  const parts = profileToParts(fullProfile);
  const { systemPrompt } = buildChatPrompt({
    settingsText: parts.settingsText,
    flavors: [],
    webSearch: false,
    historyLines: [],
    targetBodies: ["こんにちは"],
  });
  assert.doesNotMatch(systemPrompt, /利用者との関係・呼び方|後輩として慕う|先輩/);
  assert.match(systemPrompt, /話し方の本文と補足情報が食い違う場合は、話し方の本文を優先してください。/);
});

test("凍結プロンプトの関係ブロックは旧・新見出しの両方を切り出せる", () => {
  const settings = "「名前」\nテストキャラ";
  const relation = "「利用者との関係」\n後輩として慕う";
  const newPrompt = [
    "--- キャラクター設定 ---",
    settings,
    "",
    "--- 利用者との関係・呼び方 ---",
    "以下は利用者に対してのみ適用してください。",
    "利用者の呼び方が指定されている場合は、一般的な二人称より優先してください。",
    "",
    relation,
    "",
    "--- 返答のルール ---",
    "- ルール",
  ].join("\n");
  assert.deepEqual(extractChatBlocks(newPrompt), { settings, relation });

  const oldRelation = "「対話相手との関係」\n後輩として慕う";
  const oldPrompt = [
    "--- キャラクター設定 ---",
    settings,
    "",
    "--- 対話相手との関係・呼び方（この相手にだけ適用する） ---",
    oldRelation,
    "",
    "--- 返答のルール ---",
    "- ルール",
  ].join("\n");
  assert.deepEqual(extractChatBlocks(oldPrompt), { settings, relation: oldRelation });
});

test("書き出しの関係文分解は旧・新見出しと呼び方のみに対応する", () => {
  const base = {
    name: "テストキャラ",
    settingsText: "設定本文",
    themeColor: "",
  } as CharacterRow;
  const exported = (relationText: string) =>
    JSON.parse(buildExportProfileJson({ ...base, relationText } as CharacterRow));

  const next = exported("「利用者との関係」\n後輩として慕う\n\n「利用者の呼び方」\n先輩");
  assert.equal(next.background.user_relationship, "後輩として慕う");
  assert.equal(next.call_user_as, "先輩");

  const old = exported("「対話相手との関係」\n後輩として慕う\n\n「対話相手の呼び方」\n先輩");
  assert.equal(old.background.user_relationship, "後輩として慕う");
  assert.equal(old.call_user_as, "先輩");

  const callOnly = exported("「利用者の呼び方」\n先輩");
  assert.equal(callOnly.background.user_relationship, null);
  assert.equal(callOnly.call_user_as, "先輩");

  const unparsed = exported("見出しの無い関係文");
  assert.equal(unparsed.background.user_relationship, "見出しの無い関係文");
  assert.equal(unparsed.call_user_as, null);
});

test("指示書は例外条項・文字数目安・段階統合の方針を含む", () => {
  assert.match(SETTINGS_GUIDE, /人物概要では人物像の核を短く要約してよく/);
  assert.match(SETTINGS_GUIDE, /発話例では話し方や人物像を具体的な台詞として表現してよい/);
  assert.match(SETTINGS_GUIDE, /通常500〜1,500字/);
  assert.match(SETTINGS_GUIDE, /目安を満たすためだけの言い換えによる水増しや引き延ばしは禁止/);
  assert.match(SETTINGS_GUIDE, /補完は次の3種を区別する/);
  assert.match(SETTINGS_GUIDE, /表現の具体化: 確かな性格・立場・口調から自然に導ける挨拶例・発話例・反応/);
  // 情報収集の指示は自動作成専用で、共有指示書（レビュー・整理）には入れない
  assert.doesNotMatch(SETTINGS_GUIDE, /対象の特定と情報収集|必ずWeb検索を試みる/);
  assert.doesNotMatch(SETTINGS_GUIDE, /資料に無い事実、関係、経験、能力、好みを推測で追加しない。不明なものは書かない/);
  assert.match(SETTINGS_GUIDE, /5〜8項目を推奨するが、資料に応じて少なくても多くてもよい/);
  assert.match(SETTINGS_GUIDE, /speech\.structured\.memo（話し方の補足規則）: 新規生成では原則として空にする/);
  assert.match(SETTINGS_GUIDE, /background\.video_notes（行動・態度の補足）: 新規生成では原則として空にする/);
  assert.match(SETTINGS_GUIDE, /background\.link_summary（参考リンクのまとめ）: 参考リンク先の内容をまとめたメモであり、会話・小説の生成には使われない。新規生成では空にする/);
  assert.doesNotMatch(SETTINGS_GUIDE, /固有の記憶|つながりの要約|参考情報の要約|演じる姿|見た目の要素|性格・態度の所見/);
});

test("関係・呼び方はフォームに無く、保存でも既存値が保持される（アバター管理互換）", () => {
  const form = profileToSettingsForm(structuredClone(fullProfile), { name: "テストキャラ", themeColor: "" });
  assert.equal("user_relationship" in form, false);
  assert.equal("call_user_as" in form, false);

  const base = structuredClone(fullProfile) as Record<string, unknown>;
  const saved = applySettingsFormToProfile(base, {
    ...form,
    background_links: [],
    video_urls: [],
    elements: [],
    traits: [],
  });
  assert.equal((saved.background as Record<string, unknown>).user_relationship, "後輩として慕う");
  assert.equal(saved.call_user_as, "先輩");

  // 土台にキーが無い新規作成では null で残る（avatar-profile の形を保つ）
  const created = applySettingsFormToProfile(
    { format: "avatar-profile", format_version: "1.0" },
    { ...form, background_links: [], video_urls: [], elements: [], traits: [] },
  );
  assert.equal((created.background as Record<string, unknown>).user_relationship, null);
  assert.equal(created.call_user_as, null);
});

test("preserveRelationFields は既存値を戻し、clearRelationFields は空にする", () => {
  const target: Record<string, unknown> = {
    call_user_as: "書き換えられた呼び方",
    background: { text: "本文", user_relationship: "書き換えられた関係" },
  };
  preserveRelationFields(target, structuredClone(fullProfile) as Record<string, unknown>);
  assert.equal(target.call_user_as, "先輩");
  assert.equal((target.background as Record<string, unknown>).user_relationship, "後輩として慕う");
  assert.equal((target.background as Record<string, unknown>).text, "本文");

  // 元にキーが無ければキーごと消える
  preserveRelationFields(target, { background: {} });
  assert.equal("call_user_as" in target, false);
  assert.equal("user_relationship" in (target.background as Record<string, unknown>), false);

  const generated: Record<string, unknown> = {
    call_user_as: "先輩",
    background: { user_relationship: "後輩として慕う" },
  };
  clearRelationFields(generated);
  assert.equal(generated.call_user_as, null);
  assert.equal((generated.background as Record<string, unknown>).user_relationship, null);
});

test("指示書と自動作成プロンプトは関係・呼び方を書かせない", () => {
  assert.match(SETTINGS_GUIDE, /background\.user_relationship／call_user_as（アバター管理の関係・呼び方）: このアプリでは使わない。アバター管理との互換用の既存値はアプリが別途保持するため、新規生成・レビューとも出力不要/);
  assert.doesNotMatch(SETTINGS_GUIDE, /あなたとの関係|あなたの呼び方/);
  const { systemPrompt } = buildCharacterCreatePrompt({
    name: "テストキャラ",
    description: "説明",
    imageAppearance: "",
    currentProfileJson: "",
    feedback: "",
  });
  assert.doesNotMatch(systemPrompt, /"user_relationship":|"call_user_as":/);
  assert.match(systemPrompt, /background\.user_relationship と call_user_as は出力対象外/);
});

test("自動作成プロンプトは情報収集と補完を担当範囲とし、競合条文を含まない", () => {
  const { systemPrompt, userPrompt } = buildCharacterCreatePrompt({
    name: "テストキャラ",
    description: "ある作品に出てくるキャラ",
    imageAppearance: "赤い帽子、青い服。",
    currentProfileJson: "",
    feedback: "",
  });
  // 冒頭置換: 短い説明の想定と、見直し工程へ委ねないこと
  assert.match(systemPrompt, /全設定を網羅した資料とは限らず/);
  assert.match(systemPrompt, /この工程で完結させ/);
  // 情報の補足と検索は原則の直後・欄の役割より前
  const principlesAt = systemPrompt.indexOf("【原則】");
  const searchAt = systemPrompt.indexOf("【情報の補足と検索】");
  const fieldsAt = systemPrompt.indexOf("【欄ごとの役割】");
  assert.ok(principlesAt >= 0 && principlesAt < searchAt && searchAt < fieldsAt);
  assert.match(systemPrompt, /Web検索で一致する公開情報を確認できる場合は/);
  assert.match(systemPrompt, /信頼性の高い一次情報や紹介ページを優先/);
  assert.match(systemPrompt, /物語の終盤にあたる重大な展開/);
  // 補完の扱いと主要5欄
  assert.match(systemPrompt, /【補完の扱い】/);
  assert.match(systemPrompt, /積極的に反映する/);
  assert.match(systemPrompt, /原則埋める欄: summary \/ background\.text \/ speech\.style \/ greeting \/ flavor\.traits/);
  assert.match(systemPrompt, /background\.link_summary（常に空）/);
  // 生成時の注意・出力前確認
  assert.match(systemPrompt, /情報確認と許可された補完を行っても記載できる内容がない欄は空文字/);
  assert.match(systemPrompt, /主要5欄.*の複数が空の場合は、検索や補完を十分に行えたか見直してから出力/);
  // 画像失敗時の代替と意図への出典記載
  assert.match(systemPrompt, /材料の「画像から読み取った外見要点」を外見の特徴欄へ反映し、要点にテーマカラー候補がある場合は theme_color に原則その色を使う/);
  assert.match(systemPrompt, /読み取り失敗の注記がある場合は処理を続行し/);
  assert.match(userPrompt, /画像から読み取った外見要点（指定画像の読み取り結果）:\n赤い帽子、青い服。/);
  assert.doesNotMatch(userPrompt, /画像URL/);
  assert.match(systemPrompt, /説明文の独自指定はそのまま活かし/);
  assert.match(systemPrompt, /他の欄は通常どおり作成する/);
  assert.match(systemPrompt, /参照した主な情報源（資料名・URL、主要1〜3件）と基準にした時期/);
  assert.match(systemPrompt, /link_summaryは空のままにする/);
  // 競合する旧条文・直接的な用語は残っていない
  assert.doesNotMatch(systemPrompt, /不明な欄は空文字にする（traitsは空配列）。推測で埋めない/);
  assert.doesNotMatch(systemPrompt, /知っている範囲で確かなものだけを書くこと/);
  assert.doesNotMatch(systemPrompt, /お任せ.*創作・補完を求めている部分については/);
  assert.doesNotMatch(systemPrompt, /紹介ページでは〜|登場する〜/);
  assert.doesNotMatch(userPrompt, /紹介ページでは〜|登場する〜/);
  // ユーザープロンプトへの実行内容の再掲
  assert.match(userPrompt, /--- 作成の実行内容 ---/);
  assert.match(userPrompt, /合致する公開情報がWeb検索で見つかる場合はそれも反映して/);
  assert.match(userPrompt, /主要欄（人物概要・人物設定・話し方・挨拶の例・反応・振る舞いの特徴）を会話に使える状態まで仕上げてください/);
});

test("生成後見直しは監査役で、具体化した設定を説明に無い理由で削らせない", () => {
  const { userPrompt } = buildAutoCreateReviewPrompt({
    name: "テストキャラ",
    description: "ある作品に出てくるキャラ",
    feedback: "",
    intent: "出典は入力資料。",
    sourceJson: "{\"format\":\"avatar-profile\"}",
  });
  assert.match(userPrompt, /利用者の説明に直接書かれていないという理由だけで妥当な設定を削除せず/);
  assert.match(userPrompt, /資料に同一表現が無いことだけを理由に削除しないでください/);
  assert.match(userPrompt, /Web検索が利用できない場合は、作成の意図で確認不能とされた事実を推測で埋めないでください/);
  assert.doesNotMatch(userPrompt, /不足は確かな範囲で補ってください/);
});
