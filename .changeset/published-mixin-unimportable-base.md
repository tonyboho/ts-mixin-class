---
"ts-mixin-class": patch
---

A class consuming a published mixin now gets its `.new` even when the mixin's required base is
a construction class the consumer cannot import — the mixin is imported by a package subpath
and nothing re-exports its base.
