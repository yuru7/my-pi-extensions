"""Run with python3 on a POSIX machine with Pi installed; no model or Bash tool executes."""

import errno
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import tempfile
import termios
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def smoke_extension() -> str:
    def source(name: str) -> str:
        return json.dumps(str(REPO / "src" / name))

    return f"""import {{ showApprovalPrompt }} from {source("approval-prompt.ts")};
import {{ BypassStore }} from {source("bypass-store.ts")};
import {{ analyzeShell }} from {source("shell-review.ts")};
export default function(pi) {{
  pi.registerCommand("wave-smoke", {{ handler: async (_, ctx) => {{
    const command = "git status";
    const store = new BypassStore();
    const outcome = await showApprovalPrompt({{tool: "bash", cwd: ctx.cwd, payload: {{command}}}},
      {{risk_level: "medium", instruction_alignment: "direct", action_summary: "TUI fixture", rationale: "No command will execute"}},
      undefined, ctx, {{bypass: {{patterns: ["git status *"], operations: analyzeShell(command).operations, store, prepare() {{}} }}}});
    ctx.ui.notify(`SMOKE RESULT: ${{outcome.kind}}`);
  }} }});
}}"""


def main() -> None:
    executable = shutil.which("pi")
    if not executable:
        raise SystemExit("Pi is not installed")
    with tempfile.TemporaryDirectory(prefix="pi-bypass-tui-") as temp:
        root = Path(temp)
        mock = root / "smoke.ts"
        mock.write_text(smoke_extension(), encoding="utf-8")
        pi = os.path.realpath(executable)
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(root)
            os.environ["TERM"] = "xterm-256color"
            os.execv(
                pi,
                [
                    pi,
                    "--offline",
                    "--agent-dir",
                    str(root / "agent"),
                    "--no-approve",
                    "--no-session",
                    "--no-extensions",
                    "--no-mcp",
                    "--no-context-files",
                    "--no-skills",
                    "--no-themes",
                    "--no-prompt-templates",
                    "--tui-mode",
                    "regular",
                    "-e",
                    str(REPO / "extensions/index.ts"),
                    "-e",
                    str(mock),
                ],
            )
        stream = bytearray()

        def pump(seconds: float) -> None:
            deadline = time.monotonic() + seconds
            while (remaining := deadline - time.monotonic()) > 0:
                if not select.select([fd], [], [], remaining)[0]:
                    break
                try:
                    data = os.read(fd, 65536)
                except OSError as error:
                    if error.errno == errno.EIO:
                        break
                    raise
                if not data:
                    break
                stream.extend(data)

        def send(keys: bytes) -> None:
            os.write(fd, keys)
            pump(0.7)

        try:
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 14, 48, 0, 0))
            pump(3)
            for keys in (b"/wave-smoke\r", b"\x1b[B", b"\x1b[B", b"\r", b"\t", b"\x13"):
                send(keys)
            project = root / ".pi" / "pi-ai-approval.json"
            assert project.exists(), stream[-6000:].decode(errors="replace")
            assert json.loads(project.read_text(encoding="utf-8"))[
                "bypassCommands"
            ] == ["git status *"]
            for keys in (b"/pi-ai-approval bypass-rules\r", b"\x1b[B", b"\r"):
                send(keys)
            output = stream.decode(errors="replace")
            assert "Manage Command Bypass" in output
            assert "Project Command Bypass" in output
            print(
                "Pi TUI smoke passed (48×14): mock approval, Project registration, rule manager"
            )
        finally:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)
            os.close(fd)


if __name__ == "__main__":
    main()
