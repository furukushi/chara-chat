import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Antigravity CLI ログイン常駐ヘルパー（tools/antigravity-login.py）を
// 偽の agy で検証する。agy login --no-browser は認可コードを標準入力で
// 待つため、起動したシェルが終わっても標準入力を開いたまま常駐し、
// 後から渡したコードで完了できることが契約。

const dir = mkdtempSync(join(tmpdir(), "antigravity-login-test-"));
const stateDir = join(dir, "state");
const fakeAgy = join(dir, "fake-agy.py");
writeFileSync(
  fakeAgy,
  `#!/usr/bin/env python3
import sys
print("Open: https://accounts.google.com/o/oauth2/v2/auth?client_id=fake", flush=True)
line = sys.stdin.readline()
if not line:
    sys.exit(2)
sys.exit(0 if line.strip() == "4/fake-code" else 1)
`,
);
chmodSync(fakeAgy, 0o755);
const helper = join(process.cwd(), "tools", "antigravity-login.py");
const env = { ...process.env, CHARA_CHAT_ANTIGRAVITY_LOGIN_STATE_DIR: stateDir };

function run(args: string[], input?: string): string {
  return execFileSync("python3", [helper, ...args], {
    encoding: "utf-8",
    env,
    input,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("常駐して認証URLを出し、後から渡した認可コードで完了する", async () => {
  const started = run(["start", "--bin", fakeAgy]);
  assert.match(started, /status=waiting/);
  assert.match(started, /https:\/\/accounts\.google\.com\//);
  // 起動コマンドが終わった後も待ち続ける（標準入力の EOF で死なない）。
  await sleep(1000);
  assert.match(run(["status"]), /status=waiting supervisor_alive=yes/);
  run(["submit-code"], "4/fake-code");
  for (let i = 0; i < 40; i++) {
    if (run(["status"]).includes("status=done")) break;
    await sleep(250);
  }
  assert.match(run(["status"]), /status=done/);
  // 認可コードは状態ファイルへ残らない。
  for (const name of readdirSync(stateDir)) {
    assert.ok(!readFileSync(join(stateDir, name), "utf-8").includes("fake-code"), name);
  }
});
