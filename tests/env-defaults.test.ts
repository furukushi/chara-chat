import assert from "node:assert/strict";
import test from "node:test";
import {
  declaredSpacePathForSlug,
  resolveDeclaredVoiceDir,
} from "../server/src/env-defaults";

test("自Space内を指す宣言パスは現在のslugとホームで組み立て直す", () => {
  assert.equal(
    declaredSpacePathForSlug(
      "/Users/example/workspace/ts-spaces/chara-chat/voices",
      "chara-chat",
      "/Users/example",
    ),
    "/Users/example/workspace/ts-spaces/chara-chat/voices",
  );
  // slug変更・別環境（ホーム違い）でも実体の場所へ追随する。
  assert.equal(
    declaredSpacePathForSlug(
      "/Users/example/workspace/ts-spaces/chara-chat/voices",
      "renamed-space",
      "/Users/someone",
    ),
    "/Users/someone/workspace/ts-spaces/renamed-space/voices",
  );
  assert.equal(
    declaredSpacePathForSlug(
      "/Users/example/workspace/ts-spaces/chara-chat/tools/irodori-cpu",
      "renamed-space",
      "/Users/example",
    ),
    "/Users/example/workspace/ts-spaces/renamed-space/tools/irodori-cpu",
  );
  // 仲介フォールバック用のプレースホルダでも組み立てられる。
  assert.equal(
    declaredSpacePathForSlug(
      "/Users/example/workspace/ts-spaces/chara-chat/voices",
      "{{self_slug}}",
      "~",
    ),
    "~/workspace/ts-spaces/{{self_slug}}/voices",
  );
});

test("自Space内を指さない宣言と空文字はそのまま返す", () => {
  assert.equal(
    declaredSpacePathForSlug("/Users/example/workspace/irodori-voice", "renamed-space", "/Users/example"),
    "/Users/example/workspace/irodori-voice",
  );
  assert.equal(declaredSpacePathForSlug("", "renamed-space", "/Users/example"), "");
  assert.equal(
    declaredSpacePathForSlug("/Users/example/workspace/ts-spaces/chara-chat/voices", undefined, "/Users/example"),
    "/Users/example/workspace/ts-spaces/chara-chat/voices",
  );
});

test("固定パス宣言の声フォルダは現在のslugへ組み立て直さない", () => {
  // slug とは別の固定フォルダ（ts-spaces 配下の別名）を指す宣言は、
  // fixed=true の時は宣言通りに使う。
  assert.equal(
    resolveDeclaredVoiceDir(
      "/Users/example/workspace/ts-spaces/fixed-voices/voices",
      true,
      "renamed-space",
      "/Users/example",
    ),
    "/Users/example/workspace/ts-spaces/fixed-voices/voices",
  );
  // fixed=false の時は従来通り現在の slug・ホームへ追随する。
  assert.equal(
    resolveDeclaredVoiceDir(
      "/Users/example/workspace/ts-spaces/fixed-voices/voices",
      false,
      "renamed-space",
      "/Users/someone",
    ),
    "/Users/someone/workspace/ts-spaces/renamed-space/voices",
  );
  // 空文字はどちらでも空のまま。
  assert.equal(resolveDeclaredVoiceDir("", true, "renamed-space", "/Users/example"), "");
  assert.equal(resolveDeclaredVoiceDir("", false, "renamed-space", "/Users/example"), "");
});
