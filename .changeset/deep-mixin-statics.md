---
"ts-mixin-class": patch
---

With `isolatedDeclarations`, type-checking mixins that declare statics and share dependencies no longer slows down exponentially with the depth of the mixin graph (a graph 16 mixins deep took about 45 seconds and now takes about one).
