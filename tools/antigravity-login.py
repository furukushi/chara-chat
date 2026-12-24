#!/usr/bin/env python3
"""Antigravity CLI ログイン常駐ヘルパー（キャラクターチャット）。

`agy login --no-browser` は認証URLを出して認可コードの貼り付けを
標準入力で待つ。エージェントのシェル実行から直接起動すると、実行
セッションの終了や標準入力の EOF で、利用者がコードを貼る前に
プロセスが終了してしまう（2026-12-23 に2回発生）。

このヘルパーは監視プロセス（supervisor）を新しいセッションで
切り離して常駐させ、agy の標準入力を開いたまま保持する:

    python3 antigravity-login.py start        # 常駐開始、認証URLを表示
    python3 antigravity-login.py submit-code  # 認可コードを標準入力から渡す
    python3 antigravity-login.py status       # 状態確認
    python3 antigravity-login.py stop         # 常駐を止める

- 状態は ~/.local/state/chara-chat/antigravity-login/ に置く
  （環境変数 CHARA_CHAT_ANTIGRAVITY_LOGIN_STATE_DIR で上書き可）。
  認証URL・状態・ログ・認可コードの一時ファイルが入るため 0700。
- 認可コードは引数ではなく標準入力で受け（プロセス一覧に出さない）、
  一時ファイル経由で監視プロセスへ渡す。監視プロセスは読んだ直後に
  一時ファイルを消し、コード自体はログへ書かない。
- 認証情報はファイル保存に統一する
  （AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1。生成アダプタと同じ）。
- 常駐は最大30分で自動終了する（認可コードの有効期限内）。
"""

import argparse
import os
import re
import signal
import subprocess
import sys
import threading
import time

WAIT_TIMEOUT_SECS = 30 * 60
URL_RE = re.compile(r"https://accounts\.google\.com/\S+")


def state_dir() -> str:
    override = os.environ.get("CHARA_CHAT_ANTIGRAVITY_LOGIN_STATE_DIR", "").strip()
    if override:
        return os.path.expanduser(os.path.expandvars(override))
    return os.path.join(
        os.path.expanduser("~"), ".local", "state", "chara-chat", "antigravity-login"
    )


def ensure_state_dir() -> str:
    path = state_dir()
    os.makedirs(path, mode=0o700, exist_ok=True)
    os.chmod(path, 0o700)
    return path


def write_file(path: str, text: str) -> None:
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def read_file(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def resolve_bin(bin_arg: str) -> str:
    path = bin_arg.strip() or os.environ.get("CHARA_CHAT_ANTIGRAVITY_BIN", "").strip()
    if path:
        return os.path.expanduser(os.path.expandvars(path))
    local = os.path.join(os.path.expanduser("~"), ".local", "bin", "agy")
    if os.path.isfile(local):
        return local
    return "agy"


def is_our_supervisor_pid(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    cmdline_path = f"/proc/{pid}/cmdline"
    if os.path.isfile(cmdline_path):
        try:
            with open(cmdline_path, "rb") as f:
                cmdline = f.read().decode("utf-8", errors="ignore")
            if "_supervise" not in cmdline or "antigravity-login" not in cmdline:
                return False
        except OSError:
            return False
        return True
    # /proc が無い環境（macOS 等）では ps でコマンドラインを照合し、
    # PID 再利用による誤判定を防ぐ。
    try:
        res = subprocess.run(
            ["ps", "-p", str(pid), "-o", "command="],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if res.returncode == 0:
            cmdline = res.stdout.strip()
            return "_supervise" in cmdline and "antigravity-login" in cmdline
    except (OSError, subprocess.SubprocessError):
        pass
    return True


def supervisor_alive(directory: str) -> bool:
    pid_text = read_file(os.path.join(directory, "supervisor.pid"))
    if not pid_text.isdigit():
        return False
    return is_our_supervisor_pid(int(pid_text))


def print_status(directory: str) -> str:
    status = read_file(os.path.join(directory, "status")) or "none"
    alive = supervisor_alive(directory)
    print(f"status={status} supervisor_alive={'yes' if alive else 'no'}")
    url = read_file(os.path.join(directory, "url"))
    if url and status == "waiting":
        print(url)
    return status


def cmd_start(args: argparse.Namespace) -> int:
    directory = ensure_state_dir()
    status = read_file(os.path.join(directory, "status"))
    if status in ("waiting", "submitted") and supervisor_alive(directory):
        # 既に常駐中なら、同じ認証URLを再提示する（再発行しない）。
        print_status(directory)
        return 0
    if not (status == "starting" and supervisor_alive(directory)):
        for name in ("status", "url", "code", "supervisor.pid", "agy.pid", "result"):
            try:
                os.unlink(os.path.join(directory, name))
            except OSError:
                pass
        write_file(os.path.join(directory, "status"), "starting")
        log = open(os.path.join(directory, "supervisor.log"), "ab")
        # 新しいセッションで切り離す。親シェル／実行セッションが終わっても
        # SIGHUP やプロセスグループ終了に巻き込まれない。
        subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "_supervise", "--bin", args.bin],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
            close_fds=True,
        )
    deadline = time.time() + 60
    while time.time() < deadline:
        status = read_file(os.path.join(directory, "status"))
        if status == "waiting":
            print_status(directory)
            return 0
        if status == "done":
            print_status(directory)
            return 0
        if status == "failed":
            print_status(directory)
            print(read_file(os.path.join(directory, "result")), file=sys.stderr)
            return 1
        time.sleep(0.25)
    print("status=timeout supervisor_alive=" + ("yes" if supervisor_alive(directory) else "no"))
    return 1


def cmd_submit_code(_args: argparse.Namespace) -> int:
    directory = ensure_state_dir()
    status = read_file(os.path.join(directory, "status"))
    if status != "waiting" or not supervisor_alive(directory):
        print(f"ログイン待ちではありません (status={status or 'none'})", file=sys.stderr)
        return 1
    code = sys.stdin.read().strip()
    if not code or any(c in code for c in " \t\r\n"):
        print("認可コードが不正です", file=sys.stderr)
        return 1
    write_file(os.path.join(directory, "code"), code)
    print("submitted")
    return 0


def cmd_status(_args: argparse.Namespace) -> int:
    directory = ensure_state_dir()
    print_status(directory)
    result = read_file(os.path.join(directory, "result"))
    if result:
        print(result)
    return 0


def cmd_stop(_args: argparse.Namespace) -> int:
    directory = ensure_state_dir()
    pid_text = read_file(os.path.join(directory, "supervisor.pid"))
    if pid_text.isdigit() and is_our_supervisor_pid(int(pid_text)):
        try:
            os.killpg(int(pid_text), signal.SIGTERM)
        except OSError:
            pass
    try:
        os.unlink(os.path.join(directory, "supervisor.pid"))
    except OSError:
        pass
    write_file(os.path.join(directory, "status"), "stopped")
    print("stopped")
    return 0


def cmd_supervise(args: argparse.Namespace) -> int:
    directory = ensure_state_dir()
    write_file(os.path.join(directory, "supervisor.pid"), str(os.getpid()))
    try:
        env = dict(os.environ)
        env.pop("GEMINI_API_KEY", None)
        env.pop("GOOGLE_API_KEY", None)
        env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
        env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "1"
        agy_bin = resolve_bin(args.bin)
        try:
            proc = subprocess.Popen(
                [agy_bin, "login", "--no-browser"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                env=env,
            )
        except OSError as e:
            write_file(os.path.join(directory, "result"), f"agy を起動できません: {e}")
            write_file(os.path.join(directory, "status"), "failed")
            return 1
        write_file(os.path.join(directory, "agy.pid"), str(proc.pid))

        output_lines: list[str] = []

        def reader() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                output_lines.append(line.rstrip("\n"))
                match = URL_RE.search(line)
                if match and read_file(os.path.join(directory, "status")) == "starting":
                    write_file(os.path.join(directory, "url"), match.group(0))
                    write_file(os.path.join(directory, "status"), "waiting")

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()

        # 認可コードが来るまで agy の標準入力を開いたまま保持する。
        # ここが常駐の要で、EOF を送らない限り agy は待ち続ける。
        deadline = time.time() + WAIT_TIMEOUT_SECS
        code_path = os.path.join(directory, "code")
        submitted_code = ""
        while proc.poll() is None and time.time() < deadline:
            if os.path.isfile(code_path):
                code = read_file(code_path)
                try:
                    os.unlink(code_path)
                except OSError:
                    pass
                if code:
                    submitted_code = code
                    write_file(os.path.join(directory, "status"), "submitted")
                    assert proc.stdin is not None
                    try:
                        proc.stdin.write(code + "\n")
                        proc.stdin.flush()
                    except (BrokenPipeError, OSError):
                        pass
                    break
            time.sleep(0.25)

        if proc.poll() is None and time.time() >= deadline:
            proc.kill()
            write_file(os.path.join(directory, "result"), "ログイン待ちが時間切れになりました")
            write_file(os.path.join(directory, "status"), "failed")
            return 1

        try:
            proc.wait(timeout=120)
        except subprocess.TimeoutExpired:
            proc.kill()
            write_file(os.path.join(directory, "result"), "認可コード送信後に完了しませんでした")
            write_file(os.path.join(directory, "status"), "failed")
            return 1
        thread.join(timeout=5)
        # ログへは認証URLと認可コードを残さない。
        safe_output = "\n".join(
            URL_RE.sub("[認証URL省略]", line) for line in output_lines
        ).strip()
        if submitted_code:
            safe_output = safe_output.replace(submitted_code, "[認可コード省略]")
        if proc.returncode == 0:
            write_file(os.path.join(directory, "result"), safe_output[-500:] or "login done")
            write_file(os.path.join(directory, "status"), "done")
            return 0
        write_file(
            os.path.join(directory, "result"),
            f"exit={proc.returncode} {safe_output[-500:]}".strip(),
        )
        write_file(os.path.join(directory, "status"), "failed")
        return 1
    finally:
        for name in ("supervisor.pid", "agy.pid"):
            try:
                os.unlink(os.path.join(directory, name))
            except OSError:
                pass


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    start = sub.add_parser("start")
    start.add_argument("--bin", default="")
    start.set_defaults(func=cmd_start)
    submit = sub.add_parser("submit-code")
    submit.set_defaults(func=cmd_submit_code)
    status = sub.add_parser("status")
    status.set_defaults(func=cmd_status)
    stop = sub.add_parser("stop")
    stop.set_defaults(func=cmd_stop)
    supervise = sub.add_parser("_supervise")
    supervise.add_argument("--bin", default="")
    supervise.set_defaults(func=cmd_supervise)
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
