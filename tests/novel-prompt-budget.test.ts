import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_BYTE_LIMIT,
  detectInputIncompleteOutput,
  fitPromptToByteLimit,
  isInputIncompleteText,
  truncateMiddleUtf8,
  utf8Bytes,
} from "../server/src/novel-prompt-budget";

test("入力切り詰めの申告を検出し、正当な問題点は拾わない", () => {
  assert.equal(isInputIncompleteText("入力の末尾が <truncated 52522 bytes> で途切れており、検査対象本文が欠落している"), true);
  assert.equal(isInputIncompleteText("検査対象である第3章の本文が提供されていないため点検できません"), true);
  assert.equal(isInputIncompleteText("シーンの結末が欠落しており、伏線が回収されていない"), false);
  assert.equal(isInputIncompleteText("「本文が渡されていない」という台詞が不自然"), false);
});

test("status: input_incomplete を正規の入力不備として扱う", () => {
  assert.match(
    detectInputIncompleteOutput('{"status":"input_incomplete","problems":[],"research_topics":[]}') ?? "",
    /input_incomplete/,
  );
  // status: ok のJSONは、問題点に申告が混入していてもここでは弾かない
  // （取り込み側が申告だけを除く）。
  assert.equal(
    detectInputIncompleteOutput('{"status":"ok","problems":[{"scene_no":1,"issue":"truncated で切り詰め"}]}'),
    null,
  );
  assert.match(detectInputIncompleteOutput("本文が渡されていないため点検できません") ?? "", /渡されていない/);
  // 長い本文出力に同じ言い回しがあっても誤検出しない。
  assert.equal(detectInputIncompleteOutput("あ".repeat(3000) + "本文が渡されていない"), null);
});

test("上限超過時は優先度の低い節から省略し、検査対象本文を残す", () => {
  const body = "検査対象の本文。".repeat(2000);
  const user = [
    "## 直前の末尾（参照のみ）",
    "直前の文章。",
    "## 検査対象 シーン26",
    body,
    "## 作品メモ（執筆の前提）",
    "メモ".repeat(20000),
    "## 登場キャラの設定",
    "設定".repeat(20000),
    "## 章要約・シーン要約",
    "要約".repeat(20000),
    "## 構想",
    "構想".repeat(20000),
  ].join("\n");
  const fitted = fitPromptToByteLimit("システム", user);
  assert.equal(fitted.trimmed, true);
  assert.ok(fitted.bytes <= PROMPT_BYTE_LIMIT, `${fitted.bytes} <= ${PROMPT_BYTE_LIMIT}`);
  assert.ok(fitted.user.includes(body), "検査対象本文が全文残る");
  assert.ok(fitted.user.includes("直前の文章。"));
  // 構想が最も先に省略される。
  assert.ok(fitted.user.includes("入力サイズ上限のため"));
});

test("上限以下では何も変えない", () => {
  const user = "## 検査対象 シーン1\n短い本文";
  const fitted = fitPromptToByteLimit("システム", user);
  assert.equal(fitted.trimmed, false);
  assert.equal(fitted.user, user);
});

test("必須節だけで上限を超える場合は本文を切らずに返す", () => {
  const body = "あ".repeat(60000); // 180KB
  const user = `## 検査対象 シーン1\n${body}`;
  const fitted = fitPromptToByteLimit("システム", user);
  assert.ok(fitted.bytes > PROMPT_BYTE_LIMIT);
  assert.ok(fitted.user.includes(body));
});

test("JSON形式の材料は節トリミングで壊さない", () => {
  const user = JSON.stringify({ prior: "あ".repeat(60000), targets: [] });
  const fitted = fitPromptToByteLimit("システム", user);
  assert.equal(fitted.user, user);
  assert.equal(fitted.trimmed, false);
});

test("中間省略は先頭と末尾を残し、バイト上限に収まる", () => {
  const text = "先頭の行\n" + "中".repeat(10000) + "\n末尾の行";
  const out = truncateMiddleUtf8(text, 3000);
  assert.ok(utf8Bytes(out) <= 3000);
  assert.ok(out.startsWith("先頭の行"));
  assert.ok(out.endsWith("末尾の行"));
});

test("本文内の見出しから後ろも保護し、後続のキャラ設定を圧縮する", () => {
  const body = "## 検査対象 シーン1\n序文\n## 冬の記録\n" + "本文".repeat(900);
  const result = fitPromptToByteLimit("", body + "\n## 登場キャラの設定\n" + "設定".repeat(3000), 6500);
  assert.ok(result.bytes <= 6500);
  assert.ok(result.user.includes(body));
});

test("短い作品の台詞や作中のJSONを入力不備として扱わない", () => {
  assert.equal(detectInputIncompleteOutput('===シーン1===\n「入力不備だって？」\n{"status":"input_incomplete"}\n===要約1===\n通知を読む。'), null);
});
