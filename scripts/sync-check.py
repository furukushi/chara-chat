#!/usr/bin/env python3
"""push前の同期チェック。ステージング（このリポジトリ）側だけを検査する。

使い方: python3 scripts/sync-check.py [検出語ファイル]
検出語ファイルは1行1語（キャラ名・表示名・声ファイル名など、配布物に入れてはいけない語）。
検出語そのものは出力しない（ファイル名と件数だけ）。終了コード: 問題あり=1。
"""
import json, os, re, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXCLUDE_DIRS = {".git", "node_modules", "blobs", "runtime", "claude-config",
                "copilot-home", "codex-home",
                "workdir", ".harness", ".space-build", ".space-build-cvm",
                ".bun-cache", "audits", "dist", "dist-cvm", "__pycache__", ".generated"}
FORBIDDEN_FILES = {"app.db", "app.db-shm", "app.db-wal", "app.db-journal",
                   "icon.webp", ".xmds-icon", "DATA-PLAN.md"}
FORBIDDEN_SUFFIXES = (".pyc", ".tsbuildinfo", ".voice.gguf", ".gguf", ".wav", ".mp3")
# 認証情報フォルダ等、存在自体が問題になるもの（中身は読まない）
FORBIDDEN_DIRS = {"claude-config", "copilot-home", "codex-home", "blobs", "runtime"}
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
    terms = []
    if len(sys.argv) > 1:
        with open(sys.argv[1], encoding="utf-8") as f:
            terms = [ln.strip() for ln in f if ln.strip() and not ln.startswith("#")]
    problems, warnings = [], []
    if not terms:
        warnings.append("検出語ファイル未指定: キャラ名等の照合を省略している")
    total, total_bytes = 0, 0
    for dp, dn, fn in os.walk(ROOT):
        for d in dn:
            if d in FORBIDDEN_DIRS:
                problems.append(f"除外対象フォルダが含まれている: {os.path.relpath(os.path.join(dp, d), ROOT)}")
        dn[:] = [d for d in dn if d not in EXCLUDE_DIRS]
        for name in fn:
            path = os.path.join(dp, name)
            rel = os.path.relpath(path, ROOT)
            size = os.path.getsize(path)
            total += 1; total_bytes += size
            if (name in FORBIDDEN_FILES or name == ".env" or name.startswith(".env.")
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
                n = sum(text.count(t) for t in terms)
                if n:
                    problems.append(f"検出語 {n}件: {rel}")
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
    print(f"対象 {total}ファイル / {total_bytes}バイト")
    for w in warnings:
        print("警告:", w)
    if problems:
        print(f"問題 {len(problems)}件:")
        for p in problems:
            print(" -", p)
        return 1
    print("問題なし")
    return 0

if __name__ == "__main__":
    sys.exit(main())
