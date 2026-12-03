---
"ts-mixin-class": patch
---

Mixins composed through package re-exports now share their common ancestor during C3 replay. Local generic mixins can satisfy published constructor contracts in the editor and during builds, including graphs that register their own atom classes. Conflicting inherited getters produce diagnostics when emitting declarations.
