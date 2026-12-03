"""Run isolated, offline Pi processes in real PTYs using a private tmux server."""

import os
import shlex
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PI = shutil.which("pi")


def verify(mode):
    with tempfile.TemporaryDirectory(prefix="pi-history-pty-") as directory:
        root = Path(directory)
        here, elsewhere, agent = [
            root / name for name in ("here", "elsewhere", "agent")
        ]
        for path in (here, elsewhere, agent):
            path.mkdir()
        skill = agent / "skills" / "demo" / "SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text(
            "---\nname: demo\ndescription: History test skill\n---\nTest body.\n"
        )
        env = {**os.environ, "TERM": "xterm-256color"}
        env.pop("TMUX", None)

        def tmux(*args, check=True):
            return subprocess.run(
                ["tmux", "-S", str(root / "socket"), "-f", "/dev/null", *args],
                capture_output=True,
                text=True,
                check=check,
                env=env,
            ).stdout

        def start(name, cwd, *extra):
            args = [
                PI,
                "--agent-dir",
                str(agent),
                "--offline",
                "--no-approve",
                "--no-extensions",
                "--no-tools",
                "--tui-mode",
                mode,
                "-e",
                str(ROOT / "index.ts"),
                "-e",
                str(ROOT / "fixtures/offline-provider.mjs"),
                "--model",
                "history-test/local",
                *extra,
            ]
            tmux(
                "new-session",
                "-d",
                "-x",
                "100",
                "-y",
                "26",
                "-s",
                name,
                "-c",
                str(cwd),
                shlex.join(args),
            )

        def keys(name, *values):
            tmux("send-keys", "-t", name, *values)

        def type_text(name, text):
            tmux("send-keys", "-t", name, "-l", text)

        def screen(name):
            return tmux("capture-pane", "-t", name, "-p", check=False)

        def wait(name, predicate):
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                view = screen(name)
                if predicate(view):
                    return view
                time.sleep(0.05)
            raise AssertionError(f"{mode}/{name} timed out:\n{screen(name)}")

        def send_prompt(name, text):
            wait(name, lambda view: "(auto)" in view)
            type_text(name, text)
            keys(name, "Enter")
            wait(name, lambda view: "Offline reply" in view)

        try:
            start("reader", here, "--no-session")
            wait("reader", lambda view: "(auto)" in view)
            type_text("reader", "draft intact")
            keys("reader", "C-r")
            wait(
                "reader",
                lambda view: (
                    "No matching prompts" in view and "Search: draft intact" in view
                ),
            )
            keys("reader", "Escape")
            wait(
                "reader", lambda view: "draft intact" in view and "Search:" not in view
            )
            keys("reader", "C-u")

            # The other process creates a real Pi session *after* the first picker closed.
            start("writer", here)
            send_prompt("writer", "local fresh prompt")
            start("other", elsewhere)
            send_prompt("other", "other folder prompt")
            files = list((agent / "sessions").rglob("*.jsonl"))
            assert len(files) == 2, files
            saved = {file: file.read_bytes() for file in files}

            keys("reader", "C-r")
            view = wait("reader", lambda view: "> local fresh prompt" in view)
            assert "other folder prompt" not in view, view
            assert view.splitlines()[-1].startswith("Search:"), view
            keys("reader", "Tab")
            view = wait("reader", lambda view: "> other folder prompt" in view)
            assert view.index("local fresh prompt") < view.index(
                "other folder prompt"
            ), view
            keys("reader", "C-r")
            wait("reader", lambda view: "> local fresh prompt" in view)
            tmux("resize-window", "-t", "reader", "-x", "40", "-y", "7")
            view = wait(
                "reader",
                lambda view: (
                    len(view.splitlines()) == 7
                    and view.splitlines()[-1].startswith("Search:")
                ),
            )
            assert "> local fresh prompt" in view, view
            keys("reader", "Enter")
            view = wait(
                "reader",
                lambda view: "local fresh prompt" in view and "Search:" not in view,
            )
            assert "Offline reply" not in view, view

            tmux("resize-window", "-t", "reader", "-x", "100", "-y", "26")
            keys("reader", "C-u")
            for command in ("!printf bash-test", "!!printf excluded-bash-test"):
                type_text("reader", command)
                keys("reader", "Enter")
                wait("reader", lambda view, cmd=command: cmd.split()[-1] in view)
                keys("reader", "C-r")
                wait("reader", lambda view, cmd=command: f"> {cmd}" in view)
                keys("reader", "Escape")
                wait("reader", lambda view: "Search:" not in view)

            send_prompt("reader", "/literal-prompt-history-test")
            keys("reader", "C-r")
            wait("reader", lambda view: "> /literal-prompt-history-test" in view)
            assert list(agent.rglob("*history*.json")) == []
            assert set((agent / "sessions").rglob("*.jsonl")) == set(saved)
            assert {file: file.read_bytes() for file in files} == saved
            keys("reader", "Escape")
            wait("reader", lambda view: "Search:" not in view)
            type_text("reader", "/new")
            keys("reader", "Enter")
            wait(
                "reader", lambda view: "Offline reply" not in view and "(auto)" in view
            )
            keys("reader", "C-r")
            wait("reader", lambda view: "> local fresh prompt" in view)
            keys("reader", "Tab")
            view = wait("reader", lambda view: "> other folder prompt" in view)
            assert (
                "literal-prompt-history-test" not in view
                and "excluded-bash-test" not in view
            ), view
            keys("reader", "Escape")

            type_text("writer", "concurrent local input")
            type_text("other", "concurrent remote input")
            keys("writer", "Enter")
            keys("other", "Enter")
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                contents = [file.read_text() for file in files]
                if any("concurrent local input" in raw for raw in contents) and any(
                    "concurrent remote input" in raw for raw in contents
                ):
                    break
                time.sleep(0.05)
            else:
                raise AssertionError(
                    "Concurrent Pi writes did not reach both session files"
                )
            keys("reader", "C-r")
            wait("reader", lambda view: "> concurrent local input" in view)
            keys("reader", "Tab")
            wait(
                "reader",
                lambda view: (
                    "concurrent local input" in view
                    and "concurrent remote input" in view
                ),
            )
            assert len(list((agent / "sessions").rglob("*.jsonl"))) == 2
            keys("reader", "Escape")
            wait("reader", lambda view: "Search:" not in view)

            # A different process only sees Pi's saved, expanded Skill text.
            command = "/skill:demo history-skill-argument"
            type_text("writer", command)
            keys("writer", "Enter")
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if any(
                    r"<skill name=\"demo\"" in raw and "history-skill-argument" in raw
                    for raw in (file.read_text() for file in files)
                ):
                    break
                time.sleep(0.05)
            else:
                raise AssertionError("Expanded Skill did not reach the session file")
            keys("reader", "C-r")
            wait("reader", lambda view: f"> {command}" in view)
            keys("reader", "Enter")
            wait("reader", lambda view: command in view and "Search:" not in view)
            (agent / "pi-prompt-history.json").write_text(
                '{"excludeSkillPrompts": true}'
            )
            keys("reader", "C-r")
            wait("reader", lambda view: "No matching prompts" in view)
        finally:
            tmux("kill-server", check=False)
    print(f"Pi PTY ({mode}): passed")


if __name__ == "__main__":
    if not PI or not shutil.which("tmux"):
        raise SystemExit("Pi and tmux must both be on PATH")
    for tui_mode in ("fullscreen", "regular"):
        verify(tui_mode)
