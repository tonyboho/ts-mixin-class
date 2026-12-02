---
"ts-mixin-class": patch
---

Mixins with compatible static types can now be passed to a generic registration function when their required base comes through `implements`. The build and editor preserve the registered mixin's generic `.new()` type.
