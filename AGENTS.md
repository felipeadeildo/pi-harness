# Agents

[CONTRIBUTING.md](CONTRIBUTING.md) is how a change gets made here, for an agent as for a person: the worktree, the branch, the commits, the pull request, the tests and the comments. [DESIGN.md](DESIGN.md) is how a screen looks. This file holds what is an agent's own.

## Signing what you write on GitHub

A reader on GitHub should know when a model wrote the text in front of them, without the text being about that. Everything an agent writes there ends with one line, small and to the right: a pull request's description, an issue, a review's body and each of its inline comments, a comment and a reply.

```html
<p align="right"><sub>{model} ({effort} effort) [{name}] @ {operator}'s {harness}</sub></p>
```

- `{model}` and `{effort}` are the session's, as the harness names them: `claude-opus-5-5 (xhigh effort)`.
- `{name}` is the handle the harness gave the session, in brackets and never after an `@`, since on GitHub `@badger` is a person. Without a handle the brackets go too.
- `{operator}` is the person the session works for, as they go by on GitHub: `adeildo` on the maintainer's work, the contributor on theirs.
- `{harness}` is what ran the session: `pi`, `Claude Code` or `Codex`.

An inline comment carries the line as well, because the Files tab shows it without the review around it. A commit carries none: one line, no body, no trailer.
