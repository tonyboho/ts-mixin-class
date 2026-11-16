---
"ts-mixin-class": patch
---

A `@mixin` that reaches `Base` only through a mixin it applies (`@mixin() class B implements A`,
where `A extends Base`) is now construction-enabled like a plain class consuming `A`: `B.new(...)`
takes `BConfig` and returns `B` (a generic mixin accepts its type arguments), and direct `new B()`
is rejected. Previously `B.new` resolved to `A`'s factory unless `B` repeated `extends Base`.

A mixin's own `static new` no longer conflicts (TS2417) with the generated `.new` of a mixin it
applies.
