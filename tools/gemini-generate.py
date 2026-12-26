#!/usr/bin/env python3
"""Gemini API で応答を生成し、本文だけを標準出力に返す。

接続ヘルパーには model、system、prompt をJSONで渡す。
直接接続では systemInstruction と入力を分ける。検索時の経路とキーの優先順は
docs/muse-engines.md を参照。キーや代理トークンは出力しない。

生成失敗時は終了コード1。仲介は標準エラーの接頭辞で分類する。
    GEMINI_AUTH_ERROR    認証が必要
    GEMINI_QUOTA_EXHAUSTED  クレジット不足・クォータ枯渇（再試行せずエラーで止める）
    GEMINI_RATE_LIMITED  一時的な使用量制限
    GEMINI_ERROR         その他の生成エラー
"""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

DEFAULT_MODEL = (
    os.environ.get("CHARA_CHAT_GEMINI_DEFAULT_MODEL", "").strip()
    or "gemini-3.8-flash"
)
API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_KEY_PATH = os.path.join(
    os.path.expanduser("~"), ".config", "chara-chat", "gemini-api-key"
)
# 接続ヘルパーの既定パスは無い（環境変数
# CHARA_CHAT_GEMINI_HELPER_PATH か --helper-path で指定した時だけ使う。
# 未指定時は直接API経路へ落ちる）。
DEFAULT_HELPER_PATH = ""


def fail(prefix: str, message: str) -> "SystemExit":
    # 改行を潰して1行にする（仲介が末尾500字程度を detail へ入れるため、
    # 接頭辞を含めて収まる長さに切る）。
    text = " ".join(str(message).split())[:460]
    print(f"{prefix} {text}", file=sys.stderr)
    return SystemExit(1)


def resolve_helper_path(helper_path_arg: str) -> str:
    path = (
        helper_path_arg.strip()
        or os.environ.get("CHARA_CHAT_GEMINI_HELPER_PATH", "").strip()
        or DEFAULT_HELPER_PATH
    )
    return os.path.expanduser(os.path.expandvars(path))


def has_direct_key(key_path_arg: str) -> bool:
    if os.environ.get("GEMINI_API_KEY", "").strip() or os.environ.get(
        "GOOGLE_API_KEY", ""
    ).strip():
        return True
    path = (
        key_path_arg.strip()
        or os.environ.get("CHARA_CHAT_GEMINI_API_KEY_PATH", "").strip()
        or DEFAULT_KEY_PATH
    )
    path = os.path.expanduser(os.path.expandvars(path))
    try:
        with open(path, "r", encoding="utf-8") as f:
            return bool(f.read().strip())
    except OSError:
        return False


# クレジット・課金・上限そのものが原因で、待っても復帰しない文面。
# サーバ側（server/src/rate-limit.ts の isGeminiQuotaExhausted）と
# 同じ判定に揃える。
HARD_QUOTA_PATTERNS = [
    r"prepay(?:ment)? credits? (?:are )?depleted",
    r"credits? (?:are )?depleted",
    r"insufficient (?:credits?|balance|funds)",
    r"credit balance",
    r"balance is (?:too low|depleted|insufficient)",
    r"payment_required",
    r"(?:monthly )?(?:spending|spend) cap",
    r"billing account has exceeded",
    r"billing (?:account )?(?:is )?(?:not configured|disabled|inactive)",
    r"requires billing",
    r"enable billing",
    r"budget (?:has been )?exceeded",
    # そのモデルにクォータ自体が無い（limit: 0）は待っても復帰しない。
    r"\blimit:\s*0\b",
]


def is_quota_exhausted(status: int, lowered: str) -> bool:
    """クレジット不足・クォータ枯渇（再試行せず止める種類）かどうか。

    分単位・日単位の上限と分かる文面（quotaId の PerMinute / PerDay
    等）は待てば復帰するため対象外。ただしクレジット枯渇等の文面や
    limit: 0 はそれより優先する。一時的なレート制限だけの文面
    （rate limit 等）も対象外で、制限待ちに載せる。
    """
    if status == 402:
        return True
    if any(re.search(p, lowered) for p in HARD_QUOTA_PATTERNS):
        return True
    if re.search(
        r"perminute|per minute|requests per minute|tokens per minute"
        r"|perday|per day|daily quota|requests per day",
        lowered,
    ):
        return False
    return bool(
        re.search(
            r"exceeded your current quota|quota exceeded|quota_exhausted"
            r"|exceeded[^.]*\bquota\b|\bquota\b[^.]*exceeded",
            lowered,
        )
    )


def classify_error(
    status: int,
    detail: str,
    retry_delay: str = "",
    quota_ids: "list[str] | None" = None,
) -> "SystemExit":
    # quotaId / retryDelay は分類の手掛かりのため、本文より前に置いて
    # 長さ制限で落ちないようにする。
    head = f"HTTP {status}"
    for quota_id in quota_ids or []:
        head += f" quotaId={quota_id}"
    if retry_delay:
        head += f" retryDelay={retry_delay}"
    message = f"{head} {detail}".strip()
    lowered = message.lower()
    if is_quota_exhausted(status, lowered):
        return fail("GEMINI_QUOTA_EXHAUSTED", message)
    if status in (401, 403) or "api key" in lowered or "api_key" in lowered:
        return fail("GEMINI_AUTH_ERROR", message)
    if status == 429 or "quota" in lowered or "rate limit" in lowered or "resource_exhausted" in lowered:
        return fail("GEMINI_RATE_LIMITED", message)
    return fail("GEMINI_ERROR", message)


def parse_error_payload(payload: object) -> "tuple[str, str, list[str]]":
    """APIのエラー応答から message・retryDelay・quotaId だけを抜く。"""
    detail = ""
    retry_delay = ""
    quota_ids: list[str] = []
    error = payload.get("error", {}) if isinstance(payload, dict) else {}
    if isinstance(error, dict):
        detail = str(error.get("message", ""))
        for item in error.get("details", []) or []:
            if not isinstance(item, dict):
                continue
            if item.get("retryDelay"):
                retry_delay = str(item["retryDelay"])
            for violation in item.get("violations", []) or []:
                if isinstance(violation, dict) and violation.get("quotaId"):
                    quota_ids.append(str(violation["quotaId"]))
    return detail, retry_delay, quota_ids


def generate_via_helper(helper_path: str, model: str, system_prompt: str, user_prompt: str) -> dict:
    spec = json.dumps(
        {"model": model, "system": system_prompt, "prompt": user_prompt}
    )
    try:
        proc = subprocess.run(
            [sys.executable, helper_path, "generate"],
            input=spec,
            capture_output=True,
            text=True,
        )
    except OSError as e:
        raise fail("GEMINI_ERROR", f"Gemini接続ヘルパーを起動できませんでした: {e}")
    try:
        payload = json.loads(proc.stdout)
    except (ValueError, TypeError):
        payload = None
    if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
        error = payload["error"]
        status = error.get("status") if isinstance(error.get("status"), int) else 0
        detail = ""
        retry_delay = ""
        quota_ids: list[str] = []
        body = error.get("body")
        if isinstance(body, str):
            try:
                detail, retry_delay, quota_ids = parse_error_payload(json.loads(body))
            except (ValueError, AttributeError):
                detail = ""
        raise classify_error(status, detail, retry_delay, quota_ids)
    if proc.returncode != 0 or not isinstance(payload, dict):
        raise fail(
            "GEMINI_ERROR",
            f"Gemini接続ヘルパーが失敗しました (exit={proc.returncode})",
        )
    return payload


def read_api_key(key_path_arg: str) -> str:
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
        value = os.environ.get(name, "").strip()
        if value:
            return value
    path = (
        key_path_arg.strip()
        or os.environ.get("CHARA_CHAT_GEMINI_API_KEY_PATH", "").strip()
        or DEFAULT_KEY_PATH
    )
    path = os.path.expanduser(os.path.expandvars(path))
    try:
        with open(path, "r", encoding="utf-8") as f:
            value = f.read().strip()
    except OSError:
        value = ""
    if not value:
        raise fail(
            "GEMINI_AUTH_ERROR",
            "Gemini APIキーが未設定です（環境変数 GEMINI_API_KEY か "
            "~/.config/chara-chat/gemini-api-key にキーを置いてください）",
        )
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description="Gemini API で応答を生成し、本文を標準出力に返します。")
    parser.add_argument("--model", required=True, help="モデル名（auto で既定モデル）")
    parser.add_argument("--system", required=True, help="システム指示のファイル（UTF-8）")
    parser.add_argument("--user", required=True, help="ユーザー入力のファイル（UTF-8）")
    parser.add_argument("--web-search", action="store_true", help="Web検索を許可（直接API接続時のみ）")
    parser.add_argument("--api-key-path", default="", help="APIキーを保存したファイル")
    parser.add_argument("--helper-path", default="", help="接続ヘルパーのパス")
    args = parser.parse_args()

    model = DEFAULT_MODEL if args.model == "auto" else args.model
    # モデル名はURLパスへ入るため、想定外の文字は弾く（画面・サーバ側でも
    # 同じ形に制限済みだが、二重に守る）。
    if not model or any(c in model for c in "/?# \t\r\n"):
        raise fail("GEMINI_ERROR", f"モデル名が不正です: {model!r}")

    with open(args.system, "r", encoding="utf-8") as f:
        system_prompt = f.read()
    with open(args.user, "r", encoding="utf-8") as f:
        user_prompt = f.read()

    helper_path = resolve_helper_path(args.helper_path)
    use_helper = os.path.isfile(helper_path) and not (
        args.web_search and has_direct_key(args.api_key_path)
    )
    if use_helper:
        payload = generate_via_helper(helper_path, model, system_prompt, user_prompt)
        return emit_output(payload)

    api_key = read_api_key(args.api_key_path)

    body = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
    }
    if args.web_search:
        body["tools"] = [{"google_search": {}}]

    request = urllib.request.Request(
        f"{API_BASE}/{model}:generateContent",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = ""
        retry_delay = ""
        quota_ids: list[str] = []
        try:
            detail, retry_delay, quota_ids = parse_error_payload(
                json.loads(e.read().decode("utf-8"))
            )
        except Exception:
            detail = ""
        raise classify_error(e.code, detail, retry_delay, quota_ids)
    except urllib.error.URLError as e:
        raise fail("GEMINI_ERROR", f"Gemini APIへ接続できませんでした: {e.reason}")

    return emit_output(payload)


def emit_output(payload: dict) -> int:
    candidates = payload.get("candidates") or []
    texts = []
    if candidates:
        parts = (candidates[0].get("content") or {}).get("parts") or []
        for part in parts:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                # thought パート（思考過程）は本文ではないため除く。
                if part.get("thought"):
                    continue
                texts.append(part["text"])
    output = "".join(texts)
    if not output.strip():
        block = (payload.get("promptFeedback") or {}).get("blockReason", "")
        finish = candidates[0].get("finishReason", "") if candidates else ""
        raise fail(
            "GEMINI_ERROR",
            f"Geminiの応答が空でした (finishReason={finish} blockReason={block})",
        )
    sys.stdout.write(output)
    if not output.endswith("\n"):
        sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
