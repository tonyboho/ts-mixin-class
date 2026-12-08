---
"ts-mixin-class": patch
---

Static members of a `@mixin` class (getters, setters, methods, `static {}` blocks, field initializers and parameter defaults) can pass `this` where the class's static type is expected in builds with emit. An inherited static member receives the subclass that called it. `this.mix` inside a mixin's static member is reported as TS990012, like any other manual `.mix` of a mixin from the same program.
