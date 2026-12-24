---
"ts-mixin-class": patch
---

Methods, static methods, setters and constructors of a `@mixin` class can destructure their parameters with renamings and defaults (`{ a: x }`, `{ b = 1 }`, `[ a = 1 ]`). `tsc` rejected them with TS2842 or TS2371; for static members `tsc --noEmit` and the editor did too, at an unrelated position.

A mixin method may also declare a parameter with a default before a required one. `tsc` reported it as TS1016.
