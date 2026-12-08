---
"ts-mixin-class": patch
---

A mixin imported both through a package re-export and from its own module is treated as one shared ancestor, so mixins built on it compose without applying it twice. Local generic mixins can satisfy constructor types published by another package, in the editor and in builds. Conflicting inherited getters are reported when emitting declarations.
