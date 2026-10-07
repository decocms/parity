# HTMX / Islands


| Symptom | Root cause | Fix in the framework | How to validate |
|---|---|---|---|
| ~14% of htmx usages (`oob-swap` + `unmatched`) have no automatic codemod | No clean React equivalent for out-of-band swapping of multiple disconnected nodes | ❌ No fix in the framework — design limitation (React has no out-of-band swap equivalent), not a bug to fix | Take an inventory of htmx usage on the site before estimating the migration timeline |
| State is lost on F5, React Compiler optimizations do not kick in | The handler rewritten by the migrator still mutates the DOM directly (`button.dataset.loading = "true"`) instead of React state | ❌ No fix in the framework — output quality of the migration script's codemod (`blocks-cli`), not a framework runtime bug | Grep for direct mutation of `dataset`/`style`/`classList` in migrated handlers |
| Listener memory leak | `removeEventListener` called with a new anonymous function, not the original reference | ❌ No fix in the framework — pattern error in the site's code, not a framework API | Grep for `addEventListener`/`removeEventListener` with different inline functions |
| Ambiguous listener behaviour under SSR | Bare `addEventListener` (without `window.`) at module scope | ❌ No fix in the framework — site code pattern | Grep for `addEventListener(` without an object prefix |
