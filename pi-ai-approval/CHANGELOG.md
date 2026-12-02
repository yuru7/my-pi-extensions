# Changelog

## Unreleased

- Review Bash commands by operation and evaluate interactions separately, with whole-command review for unsupported or incomplete analyses.
- Add deterministic Command Bypass patterns with Session, Project, and Global scopes. Use `/ai-approval bypass-rules` to manage patterns.
- Add **Approve once** and a separate **Approve & Bypass** configuration step. Registration requires valid patterns, unchanged input, and successful storage.
- **Breaking:** Remove natural-language session rules and `/ai-approval session-rules`. Existing rules are not migrated. Configure explicit Bash argument patterns instead.
