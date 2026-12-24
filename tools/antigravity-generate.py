#!/usr/bin/env python3
"""Antigravity CLI 生成アダプタ（キャラクターチャット）。

仲介手順（server/src/mediator.ts）から次の形で呼ばれる:

    python3 antigravity-generate.py --model <モデル名> \
        --system <system.txt> --user <user.txt> [--web-search] \
        [--bin <agyバイナリ>]

- 分離した Antigravity CLI（agy）の非対話実行で生成する。Google AI
  Pro 等のサブスクリプション枠を使い、APIキーは使わない（子プロセス
  の環境から GEMINI_API_KEY / GOOGLE_API_KEY を外し、ログイン済み
  アカウントの枠で生成させる。キーが在るとAPIキー接続として扱われ、
  トークン課金側へ寄るため）。
- Antigravity CLI にはシステムプロンプトを分離して渡す手段が無い
  ため、GitHub Copilot と同じく区切り付きで連結した1つのプロンプト
  を渡す。長文（小説）でもコマンドライン引数の上限に当たらないよう、
  渡し方は --input-format stream-json（標準入力のNDJSON）を使う。
  応答は --output-format stream-json の result イベントから取る。
- ツール無効化: 生成ではファイル操作・シェル・MCP等の道具を使わせ
  ない。--settings（その実行だけの設定。保存されない）で
  toolPermission=strict とし、permissions.deny に全アクションの
  ワイルドカードを入れる（deny は全モードで最優先）。
  --web-search の時だけ read_url(*) を allow し、deny から外す
  （Web検索・ページ取得だけを許可する）。--disable-slash-commands
  でスラッシュコマンド／スキルの展開も切る。作業フォルダは空の
  一時フォルダにし、プロジェクトの AGENTS.md / GEMINI.md 等の
  文脈が混ざらないようにする。
- AIクレジットの超過課金は使わない: useG1Credits=false を明示する
  （既定も false だが、利用者の設定で true になっていても生成では
  課金へ進ませず、枠のリセット待ち（rate_limited）に載せるため）。
- model が "auto" の時は --model 自体を付けず、Antigravity CLI 側の
  既定モデルに任せる。モデル名は努力量込みのスラッグ
  （gemini-4-neon-high 等）で、契約で使えないモデルはエラーになる。
- 認証: 事前に `agy login --status` でログイン状態を確認する。
  未ログインのまま生成を始めると、CLI が認証URLを出して入力待ちに
  なるため、先に ANTIGRAVITY_AUTH_ERROR で終わらせる。認証情報は
  ファイル保存に統一する（AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1。
  キーリングの無い実行環境では、ログイン時と生成時で読むトークン
  ファイルが食い違う既知の問題があるため）。ログイン手順は
  FOR-MUSE.md 参照。自動更新も生成中は止める
  （AGY_CLI_DISABLE_AUTO_UPDATE=1）。
- 成功時は応答本文だけを標準出力へ出す。失敗時は標準エラーへ
  分類用の接頭辞付きで1行出し、終了コード1で終わる:
    ANTIGRAVITY_AUTH_ERROR ...   未ログイン・ログイン切れ
                                 （仲介は auth_error へ）
    ANTIGRAVITY_RATE_LIMITED ... 枠の上限（quota reached 等。
                                 リセットまでの時間があれば含める。
                                 仲介は rate_limited へ）
    ANTIGRAVITY_ERROR ...        その他（仲介は generation_error へ）
  認証URL（accounts.google.com/o/oauth2/...）はエラー文へ出さない。
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

# 全アクションの deny（permissions の action(target) 形式）。
# Web検索オンの時だけ read_url を外して allow へ回す。
DENY_ACTIONS = [
    "read_file(*)",
    "write_file(*)",
    "read_url(*)",
    "execute_url(*)",
    "download_url(*)",
    "command(*)",
    "mcp(*)",
]

AUTH_PATTERNS = [
    "authentication required",
    "authentication failed",
    "not signed in",
    "please sign in",
    "sign in to",
    "unauthorized",
    "invalid_grant",
    "oauth error",
    "oauth failed",
    "login required",
    "not logged in",
]
AUTH_STATUS_RE = re.compile(r"(?:http|status|code|error)[^\d]{0,12}401\b|\b401\s+unauthorized\b")

RATE_PATTERNS = [
    "quota reached",
    "quota exceeded",
    "ai credits balance is too low",
    "rate limit",
    "rate_limit",
    "resource_exhausted",
    "too many requests",
    "usage limit",
]
RATE_STATUS_RE = re.compile(r"(?:http|status|code|error)[^\d]{0,12}429\b|\b429\s+too many\b")

OAUTH_URL_RE = re.compile(r"https://accounts\.google\.com/\S+")


def fail(prefix: str, message: str) -> "SystemExit":
    # 認証URLは伏せ、改行を潰して1行にする（仲介が末尾を detail へ
    # そのまま入れるため）。
    text = OAUTH_URL_RE.sub("[認証URL省略]", str(message))
    text = " ".join(text.split())[:500]
    print(f"{prefix} {text}", file=sys.stderr)
    return SystemExit(1)


def classify(message: str) -> "SystemExit":
    lowered = message.lower()
    if any(p in lowered for p in RATE_PATTERNS) or RATE_STATUS_RE.search(lowered):
        return fail("ANTIGRAVITY_RATE_LIMITED", message)
    if any(p in lowered for p in AUTH_PATTERNS) or AUTH_STATUS_RE.search(lowered):
        return fail("ANTIGRAVITY_AUTH_ERROR", message)
    return fail("ANTIGRAVITY_ERROR", message)


def resolve_bin(bin_arg: str) -> str:
    path = bin_arg.strip() or os.environ.get("CHARA_CHAT_ANTIGRAVITY_BIN", "").strip()
    if path:
        return os.path.expanduser(os.path.expandvars(path))
    local = os.path.join(os.path.expanduser("~"), ".local", "bin", "agy")
    if os.path.isfile(local):
        return local
    return "agy"


def child_env() -> dict:
    env = dict(os.environ)
    # サブスクリプション枠で生成する。APIキーが環境に在るとAPIキー
    # 接続として扱われ得るため、子プロセスへは渡さない。
    env.pop("GEMINI_API_KEY", None)
    env.pop("GOOGLE_API_KEY", None)
    # 認証情報はファイル保存に統一し、生成中の自動更新を止める。
    env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
    env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "1"
    return env


def check_login(agy_bin: str, env: dict) -> None:
    try:
        proc = subprocess.run(
            [agy_bin, "login", "--status"],
            capture_output=True,
            text=True,
            timeout=30,
            env=env,
        )
    except (FileNotFoundError, PermissionError):
        raise fail(
            "ANTIGRAVITY_ERROR",
            "Antigravity CLI（agy）が見つかりません。導入してください",
        )
    except subprocess.TimeoutExpired:
        # 状態確認が返らない場合は生成側の判定に任せる。
        return
    if proc.returncode == 0:
        return
    output = f"{proc.stdout}\n{proc.stderr}"
    if "not signed in" in output.lower() or "sign in" in output.lower():
        raise fail(
            "ANTIGRAVITY_AUTH_ERROR",
            "Antigravity CLIにログインしていません（agy login が必要です）",
        )
    # login サブコマンドが無い旧版等では、生成を試してそちらで判定する。


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--system", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--web-search", action="store_true")
    parser.add_argument("--bin", default="")
    args = parser.parse_args()

    model = args.model.strip()
    if not model or any(c in model for c in " \t\r\n"):
        raise fail("ANTIGRAVITY_ERROR", f"モデル名が不正です: {model!r}")

    with open(args.system, "r", encoding="utf-8") as f:
        system_prompt = f.read()
    with open(args.user, "r", encoding="utf-8") as f:
        user_prompt = f.read()

    # システムプロンプトを分離して渡す手段が無いため、区切り付きで
    # 連結する（GitHub Copilot の prompt.txt と同じ形）。
    prompt = (
        "【システムプロンプト：最優先の指示。以下の設定とルールに厳密に従うこと】\n"
        + system_prompt
        + "\n\n【ユーザープロンプト：対象の入力】\n"
        + user_prompt
    )

    agy_bin = resolve_bin(args.bin)
    env = child_env()
    check_login(agy_bin, env)

    deny = [a for a in DENY_ACTIONS if not (args.web_search and a == "read_url(*)")]
    settings = {
        "toolPermission": "strict",
        "useG1Credits": False,
        "permissions": {
            "allow": ["read_url(*)"] if args.web_search else [],
            "deny": deny,
        },
    }
    command = [
        agy_bin,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--settings",
        json.dumps(settings),
    ]
    if model != "auto":
        command += ["--model", model]

    stdin_line = json.dumps(
        {"event": "user", "message": {"content": prompt}}, ensure_ascii=False
    )
    work_dir = tempfile.mkdtemp(prefix="chara-chat-antigravity-")
    try:
        try:
            proc = subprocess.run(
                command,
                input=stdin_line + "\n",
                capture_output=True,
                text=True,
                cwd=work_dir,
                env=env,
            )
        except (FileNotFoundError, PermissionError):
            raise fail(
                "ANTIGRAVITY_ERROR",
                "Antigravity CLI（agy）が見つかりません。導入してください",
            )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    result = None
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("event") == "result":
            payload = event.get("result")
            if isinstance(payload, dict):
                result = payload
        elif isinstance(event, dict) and "status" in event and "response" in event:
            # stream-json でなく単一JSON封筒で返る版への備え。
            result = event

    if result is None:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise classify(
            f"Antigravity CLIの応答を読み取れませんでした (exit={proc.returncode}) {detail[-300:]}"
        )

    response = result.get("response") or ""
    status = str(result.get("status") or "")
    if status == "SUCCESS" and response.strip():
        sys.stdout.write(response)
        if not response.endswith("\n"):
            sys.stdout.write("\n")
        return 0
    if status == "SUCCESS":
        # ツールが許可待ちで黙って拒否されると、成功扱いのまま空の
        # 応答になることがある。空のまま完了させず失敗として返す。
        raise fail(
            "ANTIGRAVITY_ERROR",
            "Antigravity CLIの応答が空でした（ツール拒否等で本文が返らなかった可能性があります）",
        )
    error = str(result.get("error") or "").strip()
    detail = error or (proc.stderr or "").strip()[-300:]
    raise classify(f"{detail} (exit={proc.returncode})".strip())


if __name__ == "__main__":
    raise SystemExit(main())
