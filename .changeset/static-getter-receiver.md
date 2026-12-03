---
"ts-mixin-class": patch
---

A static mixin getter can pass `this` where its class's static type is expected during builds with emit. An inherited getter receives the subclass that called it.
