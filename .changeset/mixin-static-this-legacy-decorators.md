---
"ts-mixin-class": patch
---

With `experimentalDecorators`, `this` in a static field initializer of a `@mixin` class is no longer reported as TS2816 in the editor: `@mixin()` alone does not make the class decorated. A mixin that also carries a decorator of your own now gets TS2816 from `tsc` as well, as any decorated class does.
