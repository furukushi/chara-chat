#!/usr/bin/env python3
"""Antigravity CLI で応答を生成し、本文だけを標準出力に返す。

agy のログインを確認し、空の作業フォルダで実行する。
APIキーを子プロセスから除き、ログイン中の契約枠を使う。超過課金は無効。
システム指示と入力を区切って標準入力に送り、stream-json の result を読む。
ツールとスラッシュコマンドは無効。検索時のみ read_url を許可する。
認証情報はログイン時と同じファイル保存方式を使い、生成中は自動更新を止める。

生成失敗時は終了コード1。仲介は標準エラーの接頭辞で分類する。
    ANTIGRAVITY_AUTH_ERROR    認証が必要
    ANTIGRAVITY_RATE_LIMITED  使用量制限
    ANTIGRAVITY_ERROR         その他の生成エラー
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
    parser = argparse.ArgumentParser(description="Antigravity CLI で応答を生成し、本文を標準出力に返します。")
    parser.add_argument("--model", required=True, help="モデル名（auto で既定モデル）")
    parser.add_argument("--system", required=True, help="システム指示のファイル（UTF-8）")
    parser.add_argument("--user", required=True, help="ユーザー入力のファイル（UTF-8）")
    parser.add_argument("--web-search", action="store_true", help="Web検索を許可")
    parser.add_argument("--bin", default="", help="agy の実行ファイル")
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
