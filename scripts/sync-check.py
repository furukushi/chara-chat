#!/usr/bin/env python3
"""push前の同期チェック。ステージング（このリポジトリ）側だけを検査する。

使い方: python3 scripts/sync-check.py [--require-terms] [検出語ファイル]
検出語ファイルは1行1語（キャラ名・表示名・声ファイル名など、配布物に入れてはいけない語）。
検出語はファイル本文だけでなくファイルパス（フォルダ名・ファイル名）にも照合する。
--require-terms を付けると、検出語ファイルが無い／空の時に失敗する（公開前チェックでは必須）。
検出語そのものは出力しない（パス中の一致部分は [REDACTED] に伏せる）。終了コード: 問題あり=1。
"""
import json, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXCLUDE_DIRS = {".git", "node_modules", "blobs", "runtime", "claude-config",
                "copilot-home", "codex-home", "voices", "models",
                "workdir", ".harness", ".space-build", ".space-build-cvm",
                ".bun-cache", "audits", "dist", "dist-cvm", "__pycache__", ".generated"}
FORBIDDEN_FILES = {"app.db", "app.db-shm", "app.db-wal", "app.db-journal",
                   "icon.webp", ".xmds-icon", "DATA-PLAN.md", "irodori-cpu",
                   "claude-oauth-token", "gemini-api-key", ".credentials.json",
                   "auth.json", "credentials.json", ".netrc"}
# 認証情報らしいファイル名（部分一致）。形式が違うキーでも名前で止める。
FORBIDDEN_NAME_PARTS = ("oauth-token", "api-key", "api_key", "id_rsa")
FORBIDDEN_NAME_SUFFIXES = (".pem", ".key")
FORBIDDEN_SUFFIXES = (".pyc", ".tsbuildinfo", ".voice.gguf", ".gguf", ".wav", ".mp3")
# 認証情報フォルダ等、存在自体が問題になるもの（中身は読まない）
FORBIDDEN_DIRS = {"claude-config", "copilot-home", "codex-home", "blobs", "runtime", "voices", "models"}
PATTERNS = {
    "絶対パス(/home/...)": re.compile(r"/home/[A-Za-z0-9_.-]+/"),
    "トークンらしい文字列": re.compile(
        r"(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}"
        r"|AIza[A-Za-z0-9_-]{16,}|xox[bap]-[A-Za-z0-9-]+)"),
    "メールアドレス": re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    # 一般名の例示（example-voice）は除く
    "声ファイル名": re.compile(r"(?<![A-Za-z0-9_-])(?!example-voice\.voice\.gguf)[A-Za-z0-9_-]+\.voice\.gguf"),
    "同期記録": re.compile(r"\.muse-github-snapshot-sync\.json"),
}
# リポジトリ名の記載はREADMEのインストール手順など正当な箇所があるため警告のみ
WARN_PATTERNS = {"環境固有パス断片": re.compile(r"workspace/(ts-spaces|irodori-voice|your_files)/")}

def main():
    args = [a for a in sys.argv[1:] if a != "--require-terms"]
    require_terms = "--require-terms" in sys.argv[1:]
    terms = []
    if args:
        with open(args[0], encoding="utf-8") as f:
            terms = [ln.strip() for ln in f if ln.strip() and not ln.startswith("#")]
    problems, warnings = [], []
    if not terms:
        msg = "検出語ファイル未指定または空: キャラ名等の照合ができない"
        (problems if require_terms else warnings).append(msg)
    total, total_bytes = 0, 0
    for dp, dn, fn in os.walk(ROOT):
        for d in dn:
            if d in FORBIDDEN_DIRS:
                problems.append(f"除外対象フォルダが含まれている: {os.path.relpath(os.path.join(dp, d), ROOT)}")
            elif d in EXCLUDE_DIRS and d != ".git":
                # 除外フォルダの中身は検査できないため、存在自体を問題にする
                # （混入ファイルが検査をすり抜けるのを防ぐ）。
                problems.append(f"除外対象フォルダが含まれている: {os.path.relpath(os.path.join(dp, d), ROOT)}")
            if terms:
                rel_d = os.path.relpath(os.path.join(dp, d), ROOT)
                n = sum(rel_d.count(t_) for t_ in terms)
                if n:
                    problems.append(f"検出語 {n}件（パス）: {rel_d}")
        dn[:] = [d for d in dn if d not in EXCLUDE_DIRS]
        for name in fn:
            path = os.path.join(dp, name)
            rel = os.path.relpath(path, ROOT)
            size = os.path.getsize(path)
            total += 1; total_bytes += size
            if (name in FORBIDDEN_FILES or name == ".env" or name.startswith(".env.")
                    or any(part in name for part in FORBIDDEN_NAME_PARTS)
                    or name.endswith(FORBIDDEN_NAME_SUFFIXES)
                    or ".tsbuildinfo." in name or name.endswith(FORBIDDEN_SUFFIXES)):
                problems.append(f"除外対象ファイルが含まれている: {rel}")
                continue
            if size == 0:
                problems.append(f"空ファイル: {rel}")
                continue
            try:
                text = open(path, encoding="utf-8").read()
            except (UnicodeDecodeError, OSError):
                problems.append(f"UTF-8で読めない（バイナリ混入の疑い）: {rel}")
                continue
            for label, rx in PATTERNS.items():
                if label == "同期記録" and rel in {".gitignore", "scripts/sync-check.py", "docs/sync-procedure.md"}:
                    continue
                n = len(rx.findall(text))
                if n:
                    problems.append(f"{label} {n}件: {rel}")
            for label, rx in WARN_PATTERNS.items():
                n = len(rx.findall(text))
                if n:
                    warnings.append(f"{label} {n}件: {rel}")
            if terms:
                n = sum(text.count(t_) for t_ in terms)
                if n:
                    problems.append(f"検出語 {n}件: {rel}")
                n = sum(rel.count(t_) for t_ in terms)
                if n:
                    problems.append(f"検出語 {n}件（パス）: {rel}")
    # journal とマイグレーションの対応・when単調増加
    journal_path = os.path.join(ROOT, "drizzle/meta/_journal.json")
    if os.path.exists(journal_path):
        entries = json.load(open(journal_path, encoding="utf-8")).get("entries", [])
        tags = [e.get("tag", "") for e in entries]
        whens = [e.get("when", 0) for e in entries]
        sqls = sorted(f[:-4] for f in os.listdir(os.path.join(ROOT, "drizzle")) if f.endswith(".sql"))
        if sorted(tags) != sqls:
            problems.append(f"journalとSQLファイルが1対1でない: journal{len(tags)}件 / sql{len(sqls)}件")
        for i in range(1, len(whens)):
            if whens[i] <= whens[i-1]:
                msg = f"journal whenが単調増加でない: {tags[i-1]} -> {tags[i]}"
                # 既存の逆転は直すと適用判定が壊れるため警告。末尾の逆転だけ問題にする
                (problems if i == len(whens) - 1 else warnings).append(msg)
    # 特定データID固定の修復SQL（配布先の他人のデータに当たる）
    drizzle = os.path.join(ROOT, "drizzle")
    if os.path.isdir(drizzle):
        for f in sorted(os.listdir(drizzle)):
            if f.endswith(".sql"):
                text = open(os.path.join(drizzle, f), encoding="utf-8", errors="ignore").read()
                if re.search(r"WHERE\s+`?(novel_id|character_id|group_id)`?\s*=\s*\d+", text, re.I):
                    problems.append(f"特定データID固定のSQL: drizzle/{f}")
    # 検出語がファイル名・フォルダ名に含まれる場合、パスをそのまま
    # 出すとログへ検出語が漏れるため、一致部分を伏せてから出す。
    # 本文検出の行も含め、出力する全行に同じ伏せ字を適用する。
    def redact(s):
        for t_ in sorted(terms, key=len, reverse=True):
            s = s.replace(t_, "[REDACTED]")
        return s
    print(f"対象 {total}ファイル / {total_bytes}バイト")
    for w in warnings:
        print("警告:", redact(w))
    if problems:
        print(f"問題 {len(problems)}件:")
        for p in problems:
            print(" -", redact(p))
        return 1
    print("問題なし")
    return 0

if __name__ == "__main__":
    sys.exit(main())
