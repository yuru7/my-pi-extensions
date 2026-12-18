# pi-native-notify

A Pi extension that sends a native OS notification or a terminal bell (BEL) when a long-running task completes or when Pi waits for your input.

Repository: [yuru7/my-pi-extensions](https://github.com/yuru7/my-pi-extensions)

> **Note:** The developer has only verified this extension on WSL2. Other platforms are implemented, but have not been tested on real devices by the author.

Completion is detected with `agent_settled`, not `agent_end`. Notifications are not sent while a retry, a re-run after compaction, or a queued follow-up is still pending. After the full run has actually finished, a notification is sent when either of the following is true:

- The terminal is unfocused (regardless of elapsed time)
- Elapsed time is at or above the threshold (default **30 seconds**; notifies even while focused)

Waiting for input is detected with `ui_prompt_start`, which Pi fires around blocking `ctx.ui` prompts (`select`, `confirm`, `input`, `editor`, and `custom`). A notification is sent when the terminal is unfocused, and nothing is sent while it is focused:

- The approval dialog from [pi-ai-approval](https://github.com/yuru7/my-pi-extensions/tree/main/pi-ai-approval) is covered automatically, because it uses the same `ctx.ui` API. No extension depends on the other
- Other extensions' prompts, such as a question tool, notify in the same way
- The time threshold does not apply. A request for a decision notifies as soon as it appears

## Supported platforms (OS notifications)

| Environment | Notification method |
| --- | --- |
| Windows | Toast notification via PowerShell |
| WSL | Windows notification via `powershell.exe` |
| Linux | `notify-send` |
| macOS | `osascript` `display notification` |

The OS is detected automatically. WSL is treated separately from regular Linux and prefers Windows notifications. Notification sound follows each OS's standard notification settings.

## Requirements

Pi 0.84.4 or later is required for waiting-for-input notifications. On older versions only completion notifications are sent.

Terminal bell mode only requires a terminal on standard output. It does not use the OS notification commands below.

### Windows / WSL

- Windows PowerShell (`powershell.exe`)
- When used from WSL, notifications must be enabled on the Windows side
- If `powershell.exe` is not on PATH, set an absolute path in `powershellPath` in the config file

### Linux

- `notify-send` (freedesktop.org Desktop Notifications)
- Ubuntu / Debian example: `sudo apt install libnotify-bin`
- If it is not installed, notifications are skipped. Pi's agent run itself does not fail

### macOS

- `osascript` (preinstalled)

## Installation

```bash
pi install npm:pi-native-notify
```

After installing, restart Pi or run `/reload`. Because the package includes the `pi-package` keyword, it will also appear on [Pi Packages](https://pi.dev/packages) after publication.

## Quick Start

After `/reload`, keep using Pi as usual. Notifications are sent automatically when a run settles, and when Pi waits for your input while the terminal is unfocused — no extra command is required.

Test your current notification method:

```text
/notify-test
```

This tests the selected method immediately, regardless of focus or elapsed time. Pi shows the detected environment and notification backend in the chat, plus the command used for OS notifications. The details are not sent to the model.

To change the notification method or the threshold:

```text
/notify-settings
```

- **Notification method:** Choose **OS notification** (default) or **Terminal bell (BEL)**. BEL writes a single ASCII `0x07` byte to the terminal instead of sending an OS notification. The terminal or multiplexer decides whether it produces a sound, a visual alert, or neither. No byte is written if standard output is not a terminal.
- **Threshold:** Change how long a run must take to notify while focused (default 30 seconds). `0` notifies on every `agent_settled`. Invalid values leave the setting unchanged.

## Configuration

Focus detection uses the terminal's DECSET 1004 (`ESC[I` / `ESC[O`). Terminals that do not support it are not treated as unfocused; only the elapsed-time threshold applies. In tmux, `set -g focus-events on` is required.

Config file:

```text
~/.pi/agent/notify-settings.json
```

Example for terminal bell mode (`"native"` selects OS notifications and is the default):

```json
{
  "thresholdSeconds": 30,
  "notificationMode": "bell"
}
```

To set the `powershell.exe` path explicitly on WSL:

```json
{
  "thresholdSeconds": 30,
  "powershellPath": "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
}
```

Changes made via `/notify-settings` take effect immediately and persist across Pi restarts. The config is also re-read on every notification, so direct edits apply without `/reload`.

### Per-session labels and bodies

Add a `labels` map to set a label and body templates by path. The longest matching path prefix of the Pi session directory wins:

```json
{
  "labels": {
    "/home/me/projects/demo": {
      "label": "demo",
      "doneBody": "{label} - {event}",
      "waitingBody": "{label}: {title}"
    }
  }
}
```

Tokens: `{prompt}`, `{title}`, `{label}`, `{window}`, `{session}`, `{project}`, `{event}` (`done` or `waiting`). Bodies are whitespace-collapsed, truncated to 50 characters, and fall back to the default text when empty. Without a matching entry, the default title and body are unchanged.

### tmux window in the title and click-to-select (Windows/WSL)

Set `"tmux": true` to append the tmux window to the Windows toast title (`Done - 3:window-name`) and attach a `wslagent://select?window=@N&pane=%P` launch URI. Clicking the toast requires a protocol handler for `wslagent://` installed on Windows; without one, notifications still show normally.

## OS notification message

- Completion: title `Done - Pi`, body is the target prompt (newlines are collapsed to spaces; truncated if longer than 50 characters. If unavailable, `Task completed`)
- Waiting for input: title `Waiting - Pi`, and the body is the first line of the prompt title (50 characters max; `Waiting for your input` when the prompt has no title)
- Windows / WSL toast identity: app name `Pi`, with a small π icon. This is registered per-user in the Windows registry (`HKCU`) so the toast does not appear as PowerShell

## Troubleshooting

### Debugging notifications

Run `/notify-test` and check the reported backend and result. For OS notifications, the report also shows the command used.

### No notification on Windows

- Check that notifications are not turned off in Settings
- Focus assist / quiet hours may hide notifications
- This extension does not depend on PowerShell execution policy; it runs a self-contained `-Command`. No external modules are required

### No notification from WSL

- Check that notifications are allowed on the Windows side
- Windows may list a new sender named **Pi**. Allow it under Settings → System → Notifications
- From the terminal, confirm that `powershell.exe -NoProfile -Command "echo ok"` works
- If it does not, set an absolute path in `powershellPath`

### Toast still shows as PowerShell

The toast uses a custom AppId (`Pi.NativeNotify`). If that registry registration fails, it falls back to PowerShell. Run `/notify-test` and check whether the Windows toast script contains `AppUserModelId`. Group Policy that blocks HKCU writes can cause this fallback.

### notify-send is missing on Linux

Notifications are skipped, and a diagnostic message is shown the first time only.

```bash
sudo apt install libnotify-bin
```

A Desktop Notification Service must also be running (GNOME / KDE / XFCE, and so on).

### No notification on macOS

- In System Settings → Notifications, check that the notification source (Script Editor / osascript) is allowed
- When launched from a terminal or IDE, that app's notification permission may be required

### No notification sound

In OS notification mode, check your OS notification sound settings. In BEL mode, check your terminal's bell settings and, if applicable, whether tmux forwards the bell. A successful `/notify-test` in BEL mode means the byte was written, not that the terminal played a sound.

### Config file is not saved

- Check that you have write permission to `~/.pi/agent/`
- Invalid values entered via `/notify-settings` do not update the file

### No notification for short tasks

While you are looking at the terminal, runs shorter than 30 seconds are not notified by default. If you have switched to another window, short tasks are still notified. Use `/notify-settings` to change the threshold.

If unfocus is not detected in tmux, check `set -g focus-events on`.

### No notification when Pi waits for input

Waiting-for-input notifications are sent only while the terminal is unfocused. If unfocus is never detected — a terminal without DECSET 1004 support, or tmux without `set -g focus-events on` — no notification is sent.

## Development

```bash
cd pi-native-notify
node --test tests
```

Notification failures do not fail Pi's agent run.
