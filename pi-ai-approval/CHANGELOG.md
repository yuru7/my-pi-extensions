# Changelog

## Unreleased

- Review Bash commands by operation and evaluate interactions separately, with whole-command review for unsupported or incomplete analyses.
- Add deterministic Command Bypass patterns with Session, Project, and Global scopes. Use `/pi-ai-approval bypass-rules` to manage patterns.
- Add **Approve once** and a separate **Approve & Bypass** configuration step. Registration requires valid patterns, unchanged input, and successful storage.
- Move Review Information below Reason and ask reviewers to cite command text rather than internal operation IDs.
- Exempt Pi's global configuration directory and the OS temporary directory from private classification, but block detected access to Pi's `auth.json` even when review is bypassed.
- **Breaking:** Rename the `/ai-approval` command to `/pi-ai-approval` without changing configuration file names.
- **Breaking:** Remove natural-language session rules and `/ai-approval session-rules`. Existing rules are not migrated. Configure explicit Bash argument patterns instead.
