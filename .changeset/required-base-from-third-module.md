---
"ts-mixin-class": patch
---

A class consuming an imported mixin now gets its `.new` when the mixin's required base is a
construction class declared in a third module — the mixin's module no longer has to re-export
its base. The same applies to a published mixin imported through its package's barrel.
