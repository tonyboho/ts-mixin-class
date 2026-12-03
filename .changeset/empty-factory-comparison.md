---
"ts-mixin-class": patch
---

When a class with required factory config keys is passed or assigned to a construction class with an empty config, the type error explains which keys the factory requires.
