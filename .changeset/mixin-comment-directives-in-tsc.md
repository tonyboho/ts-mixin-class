---
"ts-mixin-class": patch
---

`// @ts-ignore` and `// @ts-expect-error` on a `@mixin` class now work in `tsc` as in the editor: between `@mixin()` and the class, above a one-line `@mixin() class`, or after the decorator. A `@ts-expect-error` over a mixin member with an error in its initializer is no longer reported as unused (TS2578), and an unused one at the class header is now reported.
