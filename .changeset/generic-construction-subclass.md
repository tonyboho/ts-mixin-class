---
"ts-mixin-class": patch
---

Generic class registration can return a subclass of a construction class without declaring a constructor. TypeScript still reports TS2545 for incompatible user-written constructors.
