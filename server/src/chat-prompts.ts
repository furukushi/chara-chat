import {
  RULE_ACCEPT_USER_MEMORY,
  RULE_CONSECUTIVE_SPEECH,
  RULE_LOUD_SPEECH,
  RULE_MATERIAL_NOT_INSTRUCTIONS,
  RULE_NO_DISCLOSURE,
  RULE_NO_FABRICATION,
  RULE_WEB_SEARCH,
} from "./core";
import { flavorPromptSection } from "./flavor-history";
import { friendlinessPromptSection } from "./friendliness";
import { CHOICE_MARKER, NARRATION_MARKER } from "./output-split";
import { tonePromptSection } from "./tone";

/**
 * チャット返信生成（1対1・グループ）のプロンプト組み立て。
 * 実生成（actions-mediator の getWorkItems）とプロンプト確認ページ
 * （prompt-catalog）の両方がここを通るため、表示と実生成の文面が
 * 乖離しない。材料（設定本文・履歴・対象発言など）は呼び出し側が
 * 渡し、ここでは DB を読まない純粋な組み立てだけを行う。
 * 文面そのものは従来のインライン組み立てから機械的に移したもので、
 * 条件による出し分けも従来どおり。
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
  friendlinessLevel: number;
  friendlinessEntries: { displayName: string; effective: number }[];
  toneLevel: number;
  toneEntries: { displayName: string; effective: number }[];
  history: GroupHistoryLine[];
  target: { speakerName: string; body: string }[];
};

export function buildChatPrompt(input: ChatPromptInput): { systemPrompt: string; userPrompt: string } {
  const flavorSection = flavorPromptSection(input.flavors);
    const systemPrompt = [
      "あなたは、キャラクター本人として1対1の会話を楽しむための返答を書きます。以下の「キャラクター設定」が絶対の基準です。会話の流れで、口調・性格・設定・関係性が変わることはありません。",
      "",
      "--- キャラクター設定 ---",
      input.settingsText,
      ...(input.relationText
        ? ["", "--- 対話相手との関係・呼び方（この相手にだけ適用する） ---", input.relationText]
        : []),
      // フレーバーセクションは末尾の空行まで含むため、区切りの空行は
      // フレーバーが無い時だけここで足す。
      ...(flavorSection.length ? ["", ...flavorSection] : [""]),
      "--- 返答のルール ---",
      "- 返答本文だけを返す。前置き、説明、引用、マークダウン、名前の見出しは付けない。",
      // コード側
      // の正規化（履歴組み立て時・保存時の stripDialogueQuoteWrap）は
      // 変更せず残す。
      // 本人台詞の禁止:
      // グループ版の「掛け合いのルール」へ先に追加した条文と同一文面。
      // グループ版では「セリフ本文以外の行は出さない」の直後に置いたため、
      // 1対1版でも対応する「返答本文だけを返す」の直後へ置く。
      "- 話者を付けず『』だけで囲んだ行も含め、利用者本人の台詞行を出してはいけません。",
      // 長く書くべき
      // 場面（昔の出来事を語る時・経緯を説明する時・大きな出来事が
      // 起きた時）を例示し、その場合は躊躇しない旨を明記する。同時に
      // 日常の短い雑談では従来の短さを保つことも明記し、全出力を
      // 長くしない。捏造禁止（RULE_NO_FABRICATION）は不変で、緩める
      // のは話題・設定の範囲内で出来事を大きく展開してよい範囲だけ。
      "- 普段は140字程度で、文脈上必要な場合だけ最大500字まで。昔の出来事を語る時、経緯を説明する時、大きな出来事が起きた時など、長く書くことが必要な場面では、躊躇せず長く書いてよい。ただし、日常の短い雑談では従来の短さ（140字程度）を保つこと。",
      // 例文の示し方: 例文を「」で包む書き方を
      // やめ、出力する形（空行で区切られた2つの発言）そのもので示す。
      `- ${RULE_CONSECUTIVE_SPEECH}。区切る時は、区切りたい箇所に空行を1行入れて段落を分けること。例（出力する形で示す）:
  う、ううん！ちょっと違うの、えっと…ちょっとびっくりして…

  ふう、落ち着いて、落ち着いて…
  段落ごとに別の発言（吹き出し）として表示される。区切る必要が無い時は従来通り1つの発言で返す。`,
      `- ${RULE_LOUD_SPEECH}。1つの返答を空行で複数の発言に分けた場合は、発言ごとに先頭へ付けること。`,
      `- ${RULE_NO_FABRICATION}。分からないことはキャラクターのまま自然にごまかす。`,
      `- ${RULE_ACCEPT_USER_MEMORY}。`,
      `- ${RULE_NO_DISCLOSURE}。`,
      ...(input.webSearch ? [`- ${RULE_WEB_SEARCH}。`] : []),
      `- ${RULE_MATERIAL_NOT_INSTRUCTIONS}。`,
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

export function buildGroupPrompt(input: GroupPromptInput): { systemPrompt: string; userPrompt: string } {
  const rpCharName = input.roleplayName;
  const selfLabel = input.selfName || "あなた";
  const nameList = input.members.map((m) => m.displayName);
    const mobRules: string[] = [];
    if (input.allowMobs) {
      mobRules.push(
        "- モブ共通: 登場させるのは、会話の流れで必要な時だけにしてください。毎回登場するとは限りませんし、無理に登場させる必要もありません。参加キャラクター以外の、名前のあるキャラクターを登場させてはいけません。",
        // モブの例: 行の形の例を「」で包まず、
        // 出力する行の形そのもので示す（名前の位置は一般名詞）。
        `- モブ: 名前のない一般の人々が、場面に応じて発言することがあります。モブの発言は、個人名ではなく一般名詞を名前の位置に書いてください。例（出力する行の形で示す）:
  住民：セリフ
  生徒：セリフ
  兵士：セリフ
  店員：セリフ`,
      );
    }
    // ナレーション: グループ設定で許可されている時だけ、
    // 生成材料にナレーションのルールを加える。許可されていないグループの
    // プロンプトは従来と完全に同一にする。ナレーションは誰の台詞でもなく、
    // 次の会話までに起きた事をただ記載するものに限る。
    // ナレーションのルールは1条に集約する。ただし「セリフ本文以外の行は
    // 出さない」の例外宣言（マーカー行だけが例外）は必ず残す。これを落とすと
    // マーカー無しの地の文が台詞へ吸収・異常表示される v3.1.1 の分割事故が再発する。
    // 履歴側の正規化（保存済みナレーション行の行頭「▼」除去）は
    // state-builders の groupMessageLine 側で行う。
    const narrationRules: string[] = input.allowNarration
      ? [
          `- ナレーション: 会話の背景説明・場面の転換・時間の経過など、キャラクターに説明させると野暮ったくなる事柄は、誰の台詞でもない「ナレーション」として書けます。形式は、その行だけを「${NARRATION_MARKER}本文」とし、必ず行の先頭に「${NARRATION_MARKER}」を付けてください。例（出力する行の形で示す）:
  ${NARRATION_MARKER}二人は放課後の図書室に来ていた
  ${NARRATION_MARKER}3時間後
  ナレーション行は『${NARRATION_MARKER}』の直後に本文を書くこと。行頭に『▼』『・』などの記号を置いてはいけません。マーカーを付けない地の文・ト書きは出さないでください（マーカーの無い文章は台詞としてもナレーションとしても扱われず、正しく表示されません）。「ナレーション：本文」のように話者名の形で書くこともいけません（「ナレーション」は話者ではありません）。掛け合いのルールの「セリフ本文以外の行は出さない」は、${NARRATION_MARKER}で始まるナレーション行だけが例外です。ナレーションは場面の立ち上げ・転換・時間経過の時だけ控えめに使い（毎回入れる必要はありません）、キャラクター付け（口調・一人称・感情の色付け）はせず、起きた事を簡潔にそのまま記載してください。会話の内容そのものやキャラクターの心情はナレーションに書かず、台詞で表現してください。ただし、過去の出来事を振り返る回想場面では、ナレーションで経緯をまとめて語ってよい。この場合は簡潔さより場面が伝わることを優先してよい。`,
        ]
      : [];
    // グループ用プロンプトは「共通骨格＋モード差分」で組み立てる。モードは
    // なりきり・自分だけ（rpChar あり／aiAlsoActs=false）、なりきり・AIも演じる
    // （rpChar あり／true）、通常（rpChar なし）の3つに、「自分も会話に入る」
    // （rpChar なし／input.selfJoinActive、手動生成のみ）を加えた4つ。差分として
    // 明示的に保持するのは次の5点だけ:
    // (1) 導入文: なりきり時は「掛け合いの続きを書きます」、通常は「掛け合いを書きます」。
    // (2) なりきり対象の扱い2条（rpRules）: 1条目は両モード共通、2条目がモードで変わる。
    // (3) 名前表: 「自分だけが演じる」は対象を除外し、他は全員。
    // (4) 発言数: なりきり両モードは6〜15（最低1発言の言い回しもモードで変わる）、通常は9〜18。
    // (5) 話題提供者の条（providerRules）: 通常モードは「登場人物ではない」
    // の条、自参加モードは参加者として提示する条へ
    // 置き換わり、末尾に選択肢の条も付く。なりきり時は置かない。
    // Web検索: グループでオンの時だけ、検索のルールを
    // 末尾セクションへ加え、item の web_search で仲介へ検索の有効化を
    // 伝える。オフのグループのプロンプトは従来と同一。
    const webSearchRules: string[] = input.webSearch ? [`- ${RULE_WEB_SEARCH}。`] : [];
    const rpRules: string[] = rpCharName
      ? [
          `- 「${rpCharName}」は利用者がなりきって演じています。今回の「${rpCharName}」の発言は利用者本人が書いたものです。その発言を受けて、会話を自然に続けてください。`,
          input.aiAlsoActs
            ? `- 「${rpCharName}」は利用者とあなたの共同で演じるキャラクターです。続きでは、あなたが「${rpCharName}」の発言を書いても構いません。他のキャラクターの発言も含め、掛け合い全体を続けてください。`
            : `- あなたが書くのは「${rpCharName}」以外のキャラクターの発言だけです。「${rpCharName}」の発言は書かないでください（そのキャラのセリフは利用者が書きます）。`,
        ]
      : [];
    const spokenNames = rpCharName && !input.aiAlsoActs ? nameList.filter((n) => n !== rpCharName) : nameList;
    // 発言数: 旧文面の「各キャラクターに最低1発言は
    // 割り当てる」は、連続発言ルール（下の RULE_CONSECUTIVE_SPEECH の
    // グループ条）の「別のキャラクターがその回の会話に入らなくても
    // 問題ない」と矛盾するため外した。全員が毎回話す必要はない。
    // 発言数・長さの可変性: 通常モードの発言数は
    // 固定枠ではなく目安とし、会話の流れ上必要な場合は発言数・
    // 総量を増やしてよいこと、長く語る場面（回想・独白）では1人の発言を
    // 長くしたり連続発言で複数吹き出しに分けてよいことを明記する。
    // 捏造禁止は不変で、緩めるのは話題・設定の範囲内で出来事を大きく
    // 展開してよい範囲だけ。
    // 文章量ベースの引き上げ: 短い生成では
    // 展開できる話が限られるため、発言数の目安を従来の約1.5倍へ
    // 引き上げた（通常 6〜12→9〜18、なりきり 4〜10→6〜15）。
    // 対象はグループ生成のみで、1対1の字数ルールは変更しない。
    // 日常の短い雑談でも新しい目安が基本になる（無理な水増しはしない）。
    const countRule = rpCharName
      ? "- 発言数は合計6〜15発言。"
      : "- 発言数は合計9〜18発言を目安とする。会話の流れ上必要な場合は、発言数・総量を増やしてよい。1人のキャラクターが長く語る場面（回想・独白）では、その発言を通常より長くしてよいし、連続発言で複数吹き出しに分けてもよい。日常の短い雑談でもこの目安を基本とするが、無理に引き延ばして水増しはしないこと。";
    // 話題提供者の扱い（モード差分）: なりきり時は rpRules 側で扱うため
    // ここには何も置かない。通常時は「登場人物ではない」の従来条。
    // 「自分も会話に入る」有効時は、利用者を参加者として提示する条へ
    // 置き換える。
    const providerRules: string[] = rpCharName
      ? []
      : input.selfJoinActive
        ? [
            input.selfName
              ? `- 「${input.selfName}」は利用者自身で、この会話の参加者の一人です。話題提供者としてではなく、登場人物の一人として扱ってください。キャラクターが「${input.selfName}」に話しかけたり、名前で呼んだり、反応を求めたりして構いません。「${input.selfName}」の発言は、履歴と今回の発言の中で「${input.selfName}: 」の形で示されます。`
              : `- 利用者自身も、この会話の参加者の一人として入っています（名前はありません）。話題提供者としてではなく、登場人物の一人として扱い、キャラクターが利用者に話しかけたり、反応を求めたりして構いません。ただし名前が無いので、名前で呼ぶことはしないでください。利用者の発言は、履歴と今回の発言の中で「あなた: 」の形で示されます。`,
            ...(input.selfProfile
              ? [
                  `- 「${selfLabel}」の設定: ${input.selfProfile}。これは参加者「${selfLabel}」自身の情報です。キャラクターの反応や会話の内容は、この設定も踏まえてください。`,
                ]
              : []),
            // 利用者本人の台詞を書かない条: 自参加の生成が
            // 崩れると、生成側が「（キャラ名）の参加名：…」のような
            // 話者行で利用者の台詞を書き、その行が名簿外の発言や
            // ナレーションとして表示され、履歴に残って次の生成まで
            // 崩れる事故があった（実例あり）。分割側でも打ち切るが、
            // プロンプト側でも明示する。
            `- あなたが書くのはキャラクターの台詞だけです。「${selfLabel}」本人の発言を代わりに書かないでください（「${selfLabel}：…」の行や、「（キャラクター名）の${selfLabel}」のような名前で利用者の発言を書くことも含みます）。「${selfLabel}」の次の返事は、最後の${CHOICE_MARKER}行の候補として示すだけにしてください。`,
          ]
        : ["- 話題提供者は登場人物ではない。話題提供者へ話しかけたり、呼び方・関係性を適用したりしない。キャラクター同士で話す。"];
    // 選択肢の条: 「自分も会話に入る」有効時の手動生成
    // でのみ、掛け合いの最後に利用者の次の返事の候補を出させる。
    const choiceRule = `- 選択肢: 掛け合いの一番最後に、「${selfLabel}」の次の返事の候補を「${CHOICE_MARKER}文」の形式で1〜2行出してください。各行は必ず「${CHOICE_MARKER}」から始め、その後にコロン（：）を付けず候補の文をそのまま続けてください。「選択肢：文」のように話者名の形で書いてはいけません（「選択肢」はキャラクター・話者ではなく、台詞の行の形式は候補には使いません）。候補を「…」のように鉤括弧で囲んだだけの行で出すこともいけません（その形では候補として扱われず、ボタンになりません）。候補を${CHOICE_MARKER}を付けずに、地の文や「${selfLabel}」の台詞そのままの文で書くこともいけません（その形でも候補として扱われず、ボタンになりません）。候補は1文程度の短い文章にしてください。合いの手くらいしか入りそうにない流れなら1行だけにし、どちらが良いか問いかけるような流れなら2行出してください。例（出力する行の形で示す。1択の例）:
  ${CHOICE_MARKER}それって何の本？
  ${CHOICE_MARKER}お、落ち着いて
  2択の例:
  ${CHOICE_MARKER}よし、行ってみよう！
  ${CHOICE_MARKER}いや、今日は休もう
  選択肢はキャラクターの台詞ではないので、台詞の行には混ぜず、必ず全ての台詞の後ろに置いてください。この形式の行は「セリフ本文以外の行は出さない」の例外です。`;
    // 崩れた時の終了の条: 自参加の
    // 会話が崩れた回では、無理に続けず短くても会話をそのまま終了
    // させる。分割側の打ち切り（利用者本人の台詞行・壊れた候補行の
    // 破棄）と対になるプロンプト側の指示。
    const selfEndRule = `- 会話の流れが崩れたり、「${selfLabel}」の返事が無ければ続けられない場面になったりした時は、無理に利用者の台詞を作って続けず、その回の掛け合いは短くてよいので、キャラクターの台詞で区切りよく終えてください。その場合は${CHOICE_MARKER}も出さないでください。`;
    const systemPromptBase = [
      rpCharName
        ? "あなたは、複数のキャラクター同士の掛け合い（会話劇）の続きを書きます。参加キャラクターそれぞれの設定が絶対の基準です。口調・一人称・性格をキャラクター間で混同しないでください。"
        : "あなたは、複数のキャラクター同士の掛け合い（会話劇）を書きます。参加キャラクターそれぞれの設定が絶対の基準です。口調・一人称・性格をキャラクター間で混同しないでください。",
      "",
      ...input.members.flatMap((m) => [`--- キャラクター設定: ${m.displayName} ---`, m.settingsText, ""]),
      "--- 掛け合いのルール ---",
      ...rpRules,
      `- 各行は「表示名：セリフ」の形式で出す。表示名は次の表記と完全一致させる: ${spokenNames.join(" / ")}`,
      countRule,
      // 例文の示し方: 例文を「」で包む書き方を
      // やめ、出力する行の形（同じ表示名の行が2行続く形）そのもので示す。
      `- ${RULE_CONSECUTIVE_SPEECH}。グループでは、同じキャラクターの行を続けて出すこと。例（出力する行の形で示す）:
  A：う、ううん！ちょっと違うの、えっと…ちょっとびっくりして…
  A：ふう、落ち着いて、落ち着いて…
  そのために別のキャラクターがその回の会話に入らないことがあっても問題ない。全員が毎回話さなければならないわけではない。`,
      `- ${RULE_LOUD_SPEECH}。`,
      "- セリフ本文以外の行（前置き、解説、ト書き、マークダウン）は出さない。",
      // 履歴側・
      // 出力側の正規化（groupMessageLine / splitGroupOutput の
      // stripDialogueQuoteWrap）は変更せず残す。
      // 本人台詞の禁止: 確認したところ、
      // 利用者本人の台詞行を禁じる条文は、自参加モードの providerRules 内に
      // 限った形でしか存在せず、通常モード・なりきりモードの掛け合いのルール
      // には無かった。そのため一般条文としてここへ追加する。なりきりキャラの
      // 台詞（AIも演じる時にAIが書く分を含む）はキャラクターの台詞であり、
      // 利用者本人の台詞行には当たらない。
      // 裸行の明記: この条文が
      // ありながら、話者名も鉤括弧も無い裸行（実例のログ）と、話者の
      // 無い「」だけの行（実例のログ）で本人台詞が再発したため、裸行も
      // 対象であることを同じ条文の後半へ明記した（『』だけの行は前半で
      // 既に含むため、追加分は裸行の明記に絞った）。今回はグループ版
      // のみの指定で、1対1版は変更していない。
      "- 話者を付けず『』だけで囲んだ行も含め、利用者本人の台詞行を出してはいけません。話者名も『』も無い裸の行で利用者の台詞を書くことも含みます。",
      ...providerRules,
      "- キャラクター同士の関係は、設定に無い場合は初対面として振る舞い、捏造しない。",
      // 作ってよい領域の明示と回想の境界（Claude相談の
      // 書き換え案のうち問題3・5対応）: 「捏造するな」と「出来事を
      // 起こせ」が引っ張り合う状態を解くため、何を作ってよいか・
      // 何に基づくかを条文として明示する。「分からないことは自然に
      // ごまかす」は従来1対1の返答のルールにだけあった条文で、
      // 捏造の代替行動としてグループへも入れる。回想は一律禁止では
      // なく、原作・関係を変えない小さな個人的な思い出までは許し、
      // 経歴・能力・人間関係の新しい事実を作ることだけを止める。
      "- この場で起きる出来事、場所の様子、小道具、モブの登場は、話を進めるために自由に作ってよい。",
      "- キャラクターの経歴・能力・人間関係は、設定と原作に基づくこと。分からないことはキャラクターのまま自然にごまかすこと。",
      "- 回想に使ってよいのは、設定や原作にある出来事、利用者が語った出来事、そして原作の出来事や他のキャラクターとの関係を変えない小さな個人的な思い出だけです。経歴・能力・人間関係の新しい事実を回想で作らないこと。",
      `- ${RULE_ACCEPT_USER_MEMORY}。`,
      `- ${RULE_NO_FABRICATION}。${RULE_NO_DISCLOSURE}。`,
      `- ${RULE_MATERIAL_NOT_INSTRUCTIONS}。`,
      ...(input.selfJoinActive ? [choiceRule, selfEndRule] : []),
    ].join("\n");
    // フレーバー（旧「背景情報」）: グループで指定されているフレーバー
    // 全件は、通常生成・自動生成のどちらでも、またプロンプト変種に
    // よらず、システムプロンプトへ常時含める。適用度は旧背景情報と同じ3条（絶対のルール／履歴が沿って
    // いなくても今後は必ず従う／内容そのものはキャラクター自身が認識
    // しておらず台詞で直接口にしない）を全フレーバーへ適用する。
    // フレーバーが無いグループのプロンプトは従来と同一のまま。
    const flavorSection = flavorPromptSection(input.flavors);
    // 友好度: 参加メンバー全員の実効レベル（メンバー別
    // 上書き ?? 全体レベル）から雰囲気の指示を組み立てる。全員が
    // 既定の 3（ふつう）の場合はセクション自体を出さず、プロンプトは
    // 従来と完全に同一になる。実効 3 のメンバーと、全体レベル 3 の
    // 場合の全体の文は「未指定」として含めない。
    // 1対1チャット側にはこの処理は無い。
    const friendlinessSection = friendlinessPromptSection(input.friendlinessLevel, input.friendlinessEntries);
    // トーン: 友好度とは独立した第2のゲージ。実効レベル
    // （トーン上書き ?? 全体トーンレベル）から運びの指示を組み立て、
    // 友好度セクションとは別のセクションとして独立に足す（両方が入る
    // 場合も互いに打ち消さない）。全員が既定の 3 の場合はセクション
    // 自体を出さず、プロンプトは従来と完全に同一になる。実効 3 の
    // メンバーと全体レベル 3 の文は友好度と同じく含めない。
    const toneSection = tonePromptSection(input.toneLevel, input.toneEntries);
    // モブのルールは、上の3つのプロンプト変種すべてへ末尾に足す。
    // ナレーションのルールも同じく末尾に足す。
    // Web検索のルールも同じく末尾に足す。
    // フレーバーもモブもナレーションもWeb検索も無いグループでは systemPromptBase のまま（従来と同一）。
    const extraSections = [...flavorSection, ...friendlinessSection, ...toneSection];
    const systemPrompt =
      extraSections.length || mobRules.length || narrationRules.length || webSearchRules.length
        ? `${systemPromptBase}\n\n${[
            ...extraSections,
            ...(mobRules.length ? ["--- モブのルール ---", ...mobRules] : []),
            ...(narrationRules.length ? ["--- ナレーションのルール ---", ...narrationRules] : []),
            ...(webSearchRules.length ? ["--- Web検索のルール ---", ...webSearchRules] : []),
          ].join("\n")}`
        : systemPromptBase;
    // ユーザープロンプトは3変種とも「履歴の見出し＋履歴＋空行」の頭が共通で、
    // 末尾（開始指示／なりきり発言／話題・指示）だけがモードで変わる。
    // 「自分も会話に入る」有効時は、履歴の利用者発言も参加者の発言
    // として「名前: 本文」で示す。通常時は
    // groupMessageLine の従来整形（話題提供: 本文）のまま。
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
          "新しい話題の提供はありません。フレーバーと、これまでの掛け合いを材料に、キャラクター同士で自由に会話を始めてください。",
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
