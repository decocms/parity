# React

Causes and fixes by check. Not wired yet: see `SKILL.md`.

- **`audit-console`, hydration.** Causes: `Date.now()` or `Math.random()` in the render,
  `dangerouslySetInnerHTML` with data from the request, a value only the client has. Fixes: move client-only
  code into `useEffect`, use the same seed on both sides, or `suppressHydrationWarning`.
