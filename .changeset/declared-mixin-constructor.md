---
"ts-mixin-class": patch
---

With `useDefineForClassFields` enabled, the editor and `tsc --noEmit` now accept a class that implements another `@mixin()` without a spurious TS2612 on its closing brace.
