import { stripLoudMarker, stripDialogueQuoteWrap } from "./core";


// ------------------------------------------------------- output checks / split

const REFUSAL_MARKERS = [
"申し訳ありませんが",
"お手伝いできません",
"応じることができません",
"I can't help",
"I cannot help",
"I'm unable to",
"As an AI",
];

export function looksLikeRefusal(text: string): boolean {
const t = text.trim();
if (!t) return true;
return REFUSAL_MARKERS.some((m) => t.startsWith(m) || t.slice(0, 120).includes(m));
}

function normalizeForNameMatch(s: string): string {
return s
.replace(/[：:]/g, ":")
.replace(/[\s　]/g, "")
.replace(/^[「『\]\)）]+$/, "");
}

type SplitLine = { kind: "character" | "raw" | "narration" | "user"; characterId: number | null; guestCharacterId: number | null; speakerName: string; body: string; loud: boolean; narrationMarked?: boolean};

/** ナレーション行のマーカー（設計書 v3.1）: 生成出力では、ナレーションは
 * 「【ナレーション】本文」の専用行形式で出す。キャラの発言（名前：セリフ）と
 * 区別できるよう、分割処理はこの接頭辞を最優先で判定する。 */
export const NARRATION_MARKER = "【ナレーション】";

/** ナレーションの話者形式の見出し（2026-11-30）: 生成側がマーカーではなく
 * 「ナレーション：本文」の話者形式でナレーションを出すことがある（実例:
 * あるグループで、ゲスト受理により話者名「ナレーション」の吹き出しとして
 * 保存され、中央揃えの状況説明にならなかった）。「ナレーション」は
 * キャラクター・話者ではないため、分割では名簿照合・ゲスト受理より先に
 * この見出しを narration として分ける（extractChoiceBody の「選択肢：文」
 * 救済と同じ考え方）。 */
const NARRATION_SPEAKER_NAME = "ナレーション";

/** 「自分も会話に入る」用のマーカー（2026-11-30）: 生成出力では、利用者の
 * 次の返事の候補（選択肢）は「【選択肢】文」の専用行形式で出す。ナレーションと
 * 同じく、分割処理はこの接頭辞をコロン判定より先に判定する。選択肢は発言として
 * 保存せず、グループの pending_choices として返す。 */
export const CHOICE_MARKER = "【選択肢】";

/**
 * 選択肢行から候補本文を取り出す（行頭の空白を取り除いた行が対象）。
 * 本来の形式は「【選択肢】文」だが、生成側が話者形式の「選択肢：文」で
 * 出すことがある（実例: 2026-11-30 のグループ生成で、末尾の候補2行が
 * 「選択肢：…」になり、ゲスト受理で話者名「選択肢」の発言として保存され、
 * ボタンが出なかった）。「選択肢」はキャラクター・話者ではないため、
 * 自参加の分割では話者判定より先にこの形も候補として救済する
 * （ナレーションのマーカー無し救済 v3.1.1 と同じ考え方）。
 * あわせて「【選択肢】：文」「【選択肢：文】」や箇条書き記号つきの形も受ける。
 * 選択肢行でなければ null、行だが本文が空なら "" を返す。
 */
function extractChoiceBody(lineStart: string): string | null {
  const s = lineStart.replace(/^[-・*][ 　]+/, "");
  if (s.startsWith("【選択肢")) {
    let rest = s.slice("【選択肢".length).replace(/^[】：: 　]+/, "");
    if (rest.endsWith("】")) rest = rest.slice(0, -1);
    return rest.trim();
  }
  const m = /^選択肢[：:][ 　]*(.*)$/.exec(s);
  if (m) return m[1]!.trim();
  return null;
}

/**
 * マーカー無しの選択肢行の救済（2026-12-03）で使う、1行が「利用者の発話
 * らしい文」かの判定。生成側が候補を【選択肢】マーカーも鉤括弧も付けず、
 * 利用者の台詞そのままの文で末尾へ出すことがある（実例: あるグループで
 * 候補2行がマーカー無しナレーション救済に吸われ、中央揃えの
 * 地の文として表示されボタンにならなかった）。地の文（ナレーション）は
 * 三人称の描写で、過去形（〜た・〜だった・〜ていた）や名詞止め・現在形
 * 描写で終わるのが通常のため、それらに当たらず、かつ発話特有の文末
 * （！？、呼びかけ・同意の ね／よ／な／さ／わ／ぞ／ぜ、丁寧形 です／ます、
 * 希望の たい 等）で終わる短い文だけを発話らしいとみなす。鉤括弧で
 * 始まる行は鉤括弧救済の担当なのでここでは対象にしない。
 */
function isSpeechLikeChoiceLine(raw: string): boolean {
  let s = raw.trim();
  if (!s || s.length > 60) return false;
  if (s.startsWith("「") || s.startsWith("『")) return false;
  s = s.replace(/。$/, "");
  if (/[！？]$/.test(s)) return true;
  if (/(た|だった|ていた|であった|になった|していた|られた|れた)$/.test(s)) return false;
  return /(ね|よ|な|さ|わ|ぞ|ぜ|かい|かな|よね|だね|だよ|じゃん|でしょう|でしょ|ます|です|たい)$/.test(s);
}

/**
 * 行全体が鉤括弧だけの文か（2026-12-04、打ち切り検出の拡張で使用）:
 * 行（行頭の空白を除いた形）が「…」または『…』の1文だけで構成されて
 * いれば、その内側の文を返す。そうでなければ null。本文が空の「」は
 * 対象にしない。利用者本人の台詞行での打ち切り（話者なしの鉤括弧行）と、
 * 裸行の混入判定（地の文に吸われた発話らしい行の判定）で使う。
 */
function quotedOnlyInner(lineStart: string): string | null {
  const s = lineStart.trim();
  const m = /^「([^「」]*)」$/.exec(s) ?? /^『([^『』]*)』$/.exec(s);
  if (!m) return null;
  const inner = m[1]!.trim();
  return inner === "" ? null : inner;
}

/**
 * グループ出力の分割（設計書8章）: 名簿完全一致→新規発言 / 名前形だが名簿外→raw / それ以外→直前の続き。
 * ゲスト・モブ許可時（v1.24、opts.extraSpeakers）は名簿外の名前形も発言として受理する:
 * characterId=null・speakerName=見出しのまま（ゲスト／モブ）として保存する。
 * 異常（raw）にはしない。登録済みキャラ全員との名前照合はしない（2026-11-26
 * 再調整で廃止）が、ゲスト候補の照合集合（opts.guestCandidates）との名前
 * 照合だけは行う（2026-12-03）: 照合集合は「その回に実際に送った候補 ∪
 * 候補の母集団（参加者と同カテゴリの非参加キャラ全員）」で、呼び出し側が
 * guestIconMatchCandidates で組み立てる。集合の表示名と一致したゲスト発言
 * には guestCharacterId としてそのキャラIDを付け、画面ではそのキャラの
 * アイコン画像で表示する。集合に無いゲスト（母集団の外から推測で登場した
 * キャラ）やモブは guestCharacterId=null のままで、従来通り頭文字アバター
 * で表示される。characterId へは付けない（参加者・元参加者の発言と
 * 混同しないため。レビュー対象の判定も従来通りゲストは対象外）。
 * ナレーション許可時（v3.1、opts.allowNarration）は「【ナレーション】」で始まる行を
 * 発言者を持たない narration として分ける。許可されていないグループではマーカー行も
 * 通常の行として扱う（従来通り）。
 * マーカー無しの地の文への救済（v3.1.1）: 生成側がマーカーを付け忘れることがあるため、
 * ナレーション許可時は「空行で区切られた段落の先頭に来た、コロンによる話者判定に
 * 当たらない非空行」も narration として受ける。空行を挟まず直前の行に続く行は
 * 従来通り直前の発言の続き（台詞内の改行）として扱い、誤判定を避ける。
 * 「自分も会話に入る」有効時（2026-11-30、opts.selfJoin）は「【選択肢】」行を
 * 発言にせず choices として集めて返す。話者形式の「選択肢：文」で出された
 * 行も候補として救済する（extractChoiceBody）。有効でないグループでは
 * マーカー行も通常の行として扱う（従来通り）。
 * ナレーションの話者形式の救済（2026-11-30）: 「ナレーション：本文」の行は、
 * ナレーション許可時は名簿照合・ゲスト受理より先に narration として分ける
 * （NARRATION_SPEAKER_NAME 参照。話者形式のまま保存されると吹き出しになる）。
 * 鉤括弧だけの選択肢行の救済（2026-11-30）: 自参加で候補が取れていない時、
 * 末尾に連続する narration 行のうち本文の全行が鉤括弧で囲まれた文だけの
 * もの（合計2行まで）を候補として読み替える（マーカー無し救済に吸われた
 * 候補がボタンにならない事故への対処。本文末尾の処理を参照）。ただし
 * 2026-12-04の打ち切り拡張以降、行全体が鉤括弧だけの独立行はループ側で
 * 本人台詞の混入として打ち切られるため、この救済が届くのは【ナレーション】
 * 行の本文など独立行にならなかった場合に限られる。
 * マーカー無しの選択肢行の救済（2026-12-03）: 候補がマーカーも鉤括弧も
 * 無く利用者の台詞そのままの文で出され、同じく narration に吸われた形も
 * 救済する。マーカー由来でない末尾の narration 行で、本文の全行が発話
 * らしい文末の文（isSpeechLikeChoiceLine）だけのもの（合計2行まで）を
 * 候補として読み替える。本文末尾の処理を参照。
 * 利用者本人の台詞行での打ち切り（2026-11-30）: 自参加の生成が崩れると、
 * 生成側が利用者本人の台詞を「参加名：…」や「（キャラ名）の参加名：…」
 * の話者行として書いてしまうことがある（実例: あるグループで
 * その形の行がゲスト発言として保存され、
 * その続きや候補もどきがナレーションとして表示され、漏れた行が履歴に
 * 残って次の生成まで崩れた）。opts.selfName（参加名。空の時は呼び出し側が
 * 「あなた」を渡す）と一致する、または「○○の参加名」で終わる話者行が
 * 現れたら、その行以降は全て破棄して会話をそのまま終了させる（それまで
 * の発言だけを返し、選択肢も出さない）。短くなってもよい、という利用者
 * 指定に基づく。あわせて、末尾の narration 行が鉤括弧で始まるのに閉じて
 * いない（候補のつもりで書かれた壊れた行）場合も、ボタン化はせず行ごと
 * 落として会話を終了させる（本文末尾の処理を参照）。
 * 打ち切り検出の拡張（2026-12-04、12/4の日次分析の改善案1）: 禁止条文が
 * ありながら、話者行以外の形で本人台詞が再発した事例（実例:
 * 話者の無い「」だけの行2行が直前のキャラクター行の本文へ連結されて
 * 保存され、履歴に残った）を受け、検出対象を広げた。(a) 話者名が無く
 * 行全体が「…」／『…』だけで囲まれた行は、位置によらず混入とみなして
 * 打ち切る（ループ側の検出）。(b) 話者名も鉤括弧も無い裸行は、段落先頭で
 * 地の文（narration）に吸われたもののうち、本文の全行が発話らしい文で
 * 末尾の選択肢読み替え範囲の外にあるものを打ち切る（本文末尾の処理を
 * 参照）。打ち切った行は lines に入らないため保存されず、後続生成の
 * 履歴にも残らない。連結位置の裸行は台詞内の改行と区別できないため
 * 対象外（鉤括弧だけの行は連結位置でも (a) で打ち切る）。
 * 連続発言（2026-11-30）: 同じキャラクターの「名前：セリフ」行が連続しても、
 * 行ごとに独立した発言として分ける（話者が交互でなければならない前提は無い）。
 * 大声（2026-11-30）: キャラクター行のセリフ先頭に「【大声】」マーカーが
 * あれば、取り除いて loud=true で返す。ナレーション・
 * raw には適用しない。
 * 「」包みの出力側正規化（2026-12-08、Claude相談の書き換え案のうち問題1
 * 対応）: 分割後のキャラクター行（参加者・ゲスト・モブ）について、本文
 * 全体が「」で包まれていれば外側の「」を取り除いてから返す。履歴組み立て
 * 時の正規化（state-builders の groupMessageLine が使う
 * stripDialogueQuoteWrap）と対になる処理で、包まれた行が保存データに
 * 残ること自体を防ぐ。ナレーション・raw には適用しない。
 */
export function splitGroupOutput(
output: string,
members: { characterId: number; displayName: string}[],
opts?: { extraSpeakers?: boolean; allowNarration?: boolean; selfJoin?: boolean; selfName?: string; guestCandidates?: { characterId: number; displayName: string}[]},
): { lines: SplitLine[]; abnormal: boolean; choices: string[]} {
const byNorm = new Map<string, { characterId: number; displayName: string}>();
for (const m of members) byNorm.set(normalizeForNameMatch(m.displayName), m);
// ゲスト候補の照合表（2026-12-03）: 呼び出し側が渡す照合集合（送った
// 候補 ∪ 同カテゴリの母集団）だけが対象。参加者と重なることは無い
// （集合は非参加キャラから選ばれる）ため、名簿照合の後に引く。
const guestByNorm = new Map<string, { characterId: number; displayName: string}>();
for (const c of opts?.guestCandidates ?? []) guestByNorm.set(normalizeForNameMatch(c.displayName), c);
const lines: SplitLine[] = [];
const choices: string[] = [];
let abnormal = false;
// 利用者本人の台詞行での打ち切り（2026-11-30）: 自参加時のみ有効。
// selfNorm は参加名（名前が空の時は呼び出し側が「あなた」を渡す）の
// 照合用正規化形。hitSelfLine が立ったら、その行以降は読まない。
const selfNorm = opts?.selfJoin ? normalizeForNameMatch(opts.selfName ?? "") : "";
let hitSelfLine = false;
// 直前の行が空行だったか（＝次の非空行は新しい段落の始まりか）。
// 出力の冒頭も段落の始まりとして扱う。ナレーションの段落判定に使う。
let prevWasBlank = true;
for (const rawLine of output.split(/\r?\n/)) {
const line = rawLine;
const isBlank = line.trim() === "";
// ナレーション（v3.1）: マーカーで始まる行は、コロン判定より先に narration として分ける。
// 行頭の空白は許容する（生成側が字下げして出すことがある）。
const lineStart = line.replace(/^[\s　]+/, "");
if (opts?.allowNarration && lineStart.startsWith(NARRATION_MARKER)) {
const body = lineStart.slice(NARRATION_MARKER.length).replace(/^[：: 　]/, "");
lines.push({ kind: "narration", characterId: null, guestCharacterId: null, speakerName: "", body, loud: false, narrationMarked: true});
prevWasBlank = false;
continue;
}
// 壊れたナレーションマーカーの救済（2026-12-20、利用者報告）: 生成側が
// 【ナレーション】を空の括弧『』「」【】や別括弧のマーカー（『ナレーション』
// [ナレーション]（ナレーション））で崩して出すことがある（実例:
// 「『』翌日の放課後…」がそのまま地の文に表示された。推敲ONでも推敲が
// 見逃した）。ナレーション許可時、段落先頭の行がこれらの形で始まれば
// マーカーとして読み替え、本文だけを narration として保存する。段落の
// 先頭に限るのは、直前のセリフの続き行（引用の空括弧など）を誤って
// 地の文へ切り離さないため。
if (opts?.allowNarration && prevWasBlank) {
const broken = /^(?:『』|「」|【】|『ナレーション』|\[ナレーション\]|（ナレーション）)[：: 　]?(.*)$/.exec(lineStart);
if (broken && broken[1]!.trim() !== "") {
lines.push({ kind: "narration", characterId: null, guestCharacterId: null, speakerName: "", body: broken[1]!.trim(), loud: false, narrationMarked: true});
prevWasBlank = false;
continue;
}
}
// 「自分も会話に入る」（2026-11-30）: 選択肢のマーカー行はナレーションと
// 同じくコロン判定より先に分け、発言にせず choices へ集める。話者形式の
// 「選択肢：文」で出された場合も、extractChoiceBody が候補として救済する
// （救済しないと、ゲスト・モブ許可時は話者名「選択肢」のゲスト発言として
// 保存され、未許可時は raw になり、どちらでもボタンが出ない）。
if (opts?.selfJoin) {
const choiceBody = extractChoiceBody(lineStart);
if (choiceBody !== null) {
if (choiceBody) choices.push(choiceBody);
prevWasBlank = false;
continue;
}
}
// 利用者本人の台詞行での打ち切り（2026-12-04 拡張・鉤括弧だけの行）:
// 話者名が無く、行全体が「…」／『…』だけで囲まれた行も、本人台詞の
// 混入とみなしてその行で打ち切る（実例: この形の2行が直前の
// キャラクター行の本文へ連結されて保存され、履歴に残った。話者行の
// 検出だけでは、コロンの無い行は素通りしてしまう）。位置（段落先頭か、
// 直前の行への続きか）によらず判定する: 段落先頭の行は地の文への救済、
// 続きの行は直前行への連結で、どちらも保存されてしまうため。末尾の
// 鉤括弧行を選択肢へ読み替える救済（本文末尾）より先に効くため、自参加
// では鉤括弧だけの独立行は候補にならなくなるが、プロンプトの選択肢の
// 条でも鉤括弧だけの候補は候補として扱わないと明記しており、混入の
// 防止を優先する（利用者指定の改善案1）。【ナレーション】行はマーカー
// 判定が先に処理するため、ここには来ない。
if (selfNorm && quotedOnlyInner(lineStart) !== null) {
hitSelfLine = true;
break;
}
const colonIdx = (() => {
const a = line.indexOf("：");
const b = line.indexOf(":");
if (a === -1) return b;
if (b === -1) return a;
return Math.min(a, b);
})();
let handled = false;
if (colonIdx > 0) {
const head = line.slice(0, colonIdx);
const rest = line.slice(colonIdx + 1).replace(/^[ 　]/, "");
// 利用者本人の台詞行での打ち切り（2026-11-30）: 話者が参加名そのもの、
// または「（キャラ名）の参加名」の形（例: 「（キャラ名）の
// 参加名」）なら、生成が利用者の台詞を書いて崩れた回とみなし、
// その行で読み取りを打ち切る。以降の行は一切取り込まない（末尾処理で
// 選択肢も空にする）。名簿照合・ゲスト受理より先に判定する（受理すると
// ゲスト発言として表示されてしまうため）。
if (selfNorm) {
const headNorm = normalizeForNameMatch(head);
if (headNorm === selfNorm || headNorm.endsWith(`の${selfNorm}`)) {
hitSelfLine = true;
break;
}
}
// ナレーションの話者形式の救済（2026-11-30）: 「ナレーション：本文」の行は、
// ナレーション許可時は名簿照合・ゲスト受理より先に narration として分ける
// （NARRATION_SPEAKER_NAME のコメント参照）。許可されていないグループでは
// 従来通り通常の行として扱う。
if (opts?.allowNarration && normalizeForNameMatch(head) === NARRATION_SPEAKER_NAME) {
lines.push({ kind: "narration", characterId: null, guestCharacterId: null, speakerName: "", body: rest, loud: false, narrationMarked: true});
handled = true;
} else {
const hit = byNorm.get(normalizeForNameMatch(head));
if (hit) {
// 大声マーカー（2026-11-30）: キャラのセリフ先頭の「【大声】」は取り除き、
// loud フラグとして持つ。同じキャラの行が連続しても行ごとに1発言にする。
const loudSplit = stripLoudMarker(rest);
lines.push({ kind: "character", characterId: hit.characterId, guestCharacterId: null, speakerName: hit.displayName, body: loudSplit.body, loud: loudSplit.loud});
handled = true;
} else if (head.trim().length <= 20 &&!/\s/.test(head.trim())) {
if (opts?.extraSpeakers) {
const loudSplit = stripLoudMarker(rest);
// ゲスト候補の照合（2026-12-03）: 見出しが、照合集合（送った候補 ∪
// 同カテゴリの母集団）の表示名と一致すれば、そのキャラIDを
// guestCharacterId として付ける（アイコン表示用。characterId は null の
// まま）。集合に無い名前（母集団の外のキャラ・モブの一般名詞）は null
// のまま頭文字アバターになる。
const guestHit = guestByNorm.get(normalizeForNameMatch(head));
lines.push({ kind: "character", characterId: null, guestCharacterId: guestHit?.characterId ?? null, speakerName: head.trim(), body: loudSplit.body, loud: loudSplit.loud});
} else {
lines.push({ kind: "raw", characterId: null, guestCharacterId: null, speakerName: "", body: line, loud: false});
abnormal = true;
}
handled = true;
}
}
}
if (!handled) {
// マーカー無しナレーションの救済（v3.1.1）: 生成側が「【ナレーション】」を
// 付け忘れて地の文だけを出すことがある（実例: 冒頭の地の文が
// raw になり「分割できなかった出力」と表示された）。ナレーション許可時は、
// 空行で区切られた段落の先頭に来た話者なしの行（＝直前の発言の続きではない
// 独立した段落）を narration として受ける。空行を挟まない行は従来通り
// 直前の発言の続きとして扱う（台詞の改行を誤判定しないため）。
if (opts?.allowNarration && prevWasBlank && !isBlank) {
lines.push({ kind: "narration", characterId: null, guestCharacterId: null, speakerName: "", body: line, loud: false});
} else {
const prev = lines[lines.length - 1];
if (prev) {
prev.body = prev.body? `${prev.body}\n${line}`: line;
} else {
lines.push({ kind: "raw", characterId: null, guestCharacterId: null, speakerName: "", body: line, loud: false});
abnormal = true;
}
}
}
prevWasBlank = isBlank;
}
const cleaned = lines.filter((l) => l.body.trim()!== "" || l.kind === "raw");
// 「」包みの出力側正規化（2026-12-08）: キャラクター行の本文全体が
// 「」で包まれていれば、外側の「」を取り除く（docコメント参照）。
// 続き行の連結まで終わった最終形の本文に対して判定するため、この位置
// （分割ループの後）で一括して適用する。
for (const l of cleaned) {
if (l.kind === "character") l.body = stripDialogueQuoteWrap(l.body);
}
// 利用者本人の台詞行での打ち切り（2026-12-04 拡張・裸行）: 自参加時、
// 段落先頭の話者なし行として地の文（narration）に吸われた行のうち、
// マーカー由来でなく、本文の全行が発話らしい文（isSpeechLikeChoiceLine）
// か鉤括弧だけの文で、その後にまだ内容（キャラクターの発言など）が続く
// ものは、会話の途中に紛れ込んだ利用者本人の台詞とみなし、その行から
// 後ろを打ち切る（実例の裸行型の、末尾以外に現れた形への対策。
// 末尾に連続する範囲はマーカー無し選択肢救済の読み替え対象で、候補と
// して扱われ保存されないため、読み替えが実際に働く条件（候補がまだ
// 無く、合計2行以内）と同じ範囲を対象から外す。読み替えが働かない
// 場合は末尾の行も保存されてしまうため、対象に含める）。直前の
// キャラクター行へ連結される裸行は、そのキャラクターの台詞内の改行と
// 区別できないため対象にしない（鉤括弧だけの行は連結位置でも上の
// ループ側検出で打ち切る）。
if (!hitSelfLine && selfNorm) {
let tailStart = cleaned.length;
let tailCount = 0;
let tailOverflow = false;
while (tailStart > 0) {
const l = cleaned[tailStart - 1]!;
if (l.kind !== "narration" || l.narrationMarked) break;
const bl = l.body.split("\n").map((s) => s.trim()).filter((s) => s !== "");
if (bl.length === 0 || !bl.every((s) => isSpeechLikeChoiceLine(s) || quotedOnlyInner(s) !== null)) break;
if (tailCount + bl.length > 2) {
tailOverflow = true;
break;
}
tailCount += bl.length;
tailStart -= 1;
}
const scanEnd = !tailOverflow && choices.length === 0 ? tailStart : cleaned.length;
for (let i = 0; i < scanEnd; i++) {
const l = cleaned[i]!;
if (l.kind !== "narration" || l.narrationMarked) continue;
const bl = l.body.split("\n").map((s) => s.trim()).filter((s) => s !== "");
if (bl.length > 0 && bl.every((s) => isSpeechLikeChoiceLine(s) || quotedOnlyInner(s) !== null)) {
cleaned.splice(i);
hitSelfLine = true;
break;
}
}
}
// 利用者本人の台詞行で打ち切った回は、選択肢を出さずに会話を終了させる
// （2026-11-30）。打ち切り前に有効な発言が1件も無い場合は、原文を raw で
// 残す通常の救済はせず、発言ゼロで返す（崩れた出力を表示しないため）。
if (hitSelfLine) choices.length = 0;
// ナレーションだけの出力も有効な生成結果として受理する（v3.1）。
const hasValid = cleaned.some((l) => l.kind === "character" || l.kind === "narration");
if (!hasValid) {
if (hitSelfLine) return { lines: [], abnormal: false, choices: []};
// 分割できなかった出力は原文をそのまま raw として返す。この場合は選択肢も
// 切り分けられていないため、候補としては返さない。
return { lines: [{ kind: "raw", characterId: null, guestCharacterId: null, speakerName: "", body: output.trim(), loud: false}], abnormal: true, choices: []};
}
// 鉤括弧だけの選択肢行の救済（2026-11-30）: 自参加の生成で、候補が
// 【選択肢】マーカーも話者形式も無く「「文」」の行だけで出されることがある
// （実例: 末尾の候補2行が鉤括弧行になり、
// マーカー無しナレーション救済（v3.1.1）に吸われて narration として保存され、
// 選択肢ボタンが出なかった）。自参加で候補がまだ1件も取れていない場合に
// 限り、末尾に連続する narration 行のうち、本文の全行が鉤括弧（「」または
// 『』）で囲まれた文だけのもの（候補の上限である合計2行まで）を、括弧を
// 外して候補として読み替える。地の文のナレーションは全行が鉤括弧で
// 囲まれることが無いため、通常のナレーションとは区別できる。2行を
// 超える場合は候補とはみなさず、読み替え自体を行わない。
// 本人台詞の混入で打ち切った回（hitSelfLine）は対象にしない: 打ち切り
// 時は選択肢を出さずに会話を終了させる決まりのため、打ち切り位置より
// 前の末尾行から候補を拾い直すことはしない（2026-12-04 明確化。従来は
// 打ち切り後も救済が働き、候補が復活し得た）。
if (opts?.selfJoin && !hitSelfLine) {
const rescued: string[] = [];
let cut = cleaned.length;
let overflow = false;
// 壊れた候補行（2026-11-30）: 末尾の narration 行が鉤括弧で始まるのに
// 全行が閉じた文になっていない（閉じ括弧が無い、複数行にまたがる等）
// ものは、候補のつもりで書かれた利用者の返事が崩れた形。ボタン化は
// せず行ごと落とし、その回は選択肢なしで会話を終了させる（実例:
// 閉じ括弧の無い鉤括弧行2行が narration として保存され、会話の途中に
// 選択肢のように表示された）。
let brokenChoice = false;
while (cut > 0) {
const last = cleaned[cut - 1]!;
if (last.kind !== "narration") break;
const bodyLines = last.body.split("\n").map((s) => s.trim()).filter((s) => s !== "");
const quoted: string[] = [];
let allQuoted = bodyLines.length > 0;
for (const s of bodyLines) {
const m = /^「(.*)」$/.exec(s) ?? /^『(.*)』$/.exec(s);
const inner = m ? m[1]!.trim() : "";
if (!inner) {
allQuoted = false;
break;
}
quoted.push(inner);
}
if (!allQuoted) {
const trimmedBody = last.body.trim();
if (trimmedBody.startsWith("「") || trimmedBody.startsWith("『")) {
brokenChoice = true;
cut -= 1;
continue;
}
break;
}
if (rescued.length + quoted.length > 2) {
overflow = true;
break;
}
rescued.unshift(...quoted);
cut -= 1;
}
if (brokenChoice) {
cleaned.splice(cut);
choices.length = 0;
} else if (!overflow && rescued.length > 0 && choices.length === 0) {
cleaned.splice(cut);
choices.push(...rescued);
}
// マーカー無しの選択肢行の救済（2026-12-03）: 自参加の生成で、候補が
// 【選択肢】マーカーも話者形式も鉤括弧も無く、利用者の台詞そのままの
// 文で末尾へ出されることがある（実例: あるグループで候補2行が
// 段落先頭の話者なし行としてマーカー無し
// ナレーション救済（v3.1.1）に吸われ、narration として保存された）。
// 候補がまだ取れておらず、壊れた候補行で打ち切った回でもない場合に
// 限り、末尾に連続する narration 行のうち、マーカー由来でなく
// （【ナレーション】や話者形式で明示された地の文は対象にしない）、
// 本文の全行が発話らしい文（isSpeechLikeChoiceLine）のものだけを、
// 候補の上限である合計2行まで候補として読み替える。三人称の描写で
// 終わる通常のナレーションは文末の形で区別でき、2行を超える場合や
// 発話らしくない行が混ざる場合は読み替え自体を行わない（鉤括弧救済と
// 同じ慎重さ）。
if (!brokenChoice && choices.length === 0) {
const speechRescued: string[] = [];
let speechCut = cleaned.length;
let speechOverflow = false;
while (speechCut > 0) {
const last = cleaned[speechCut - 1]!;
if (last.kind !== "narration" || last.narrationMarked) break;
const bodyLines = last.body.split("\n").map((s) => s.trim()).filter((s) => s !== "");
if (bodyLines.length === 0) break;
if (!bodyLines.every((s) => isSpeechLikeChoiceLine(s))) break;
if (speechRescued.length + bodyLines.length > 2) {
speechOverflow = true;
break;
}
speechRescued.unshift(...bodyLines);
speechCut -= 1;
}
if (!speechOverflow && speechRescued.length > 0) {
cleaned.splice(speechCut);
choices.push(...speechRescued);
}
}
}
return { lines: cleaned, abnormal, choices};
}
