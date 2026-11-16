---
"ts-mixin-class": patch
---

The static member collision check now gives the same result with `tsc`, `tsc --noEmit` and in
the editor, following the `staticCollisionCheck` option everywhere. `--noEmit` and the editor no
longer report static members whose types can be combined (default mode), and now report a
collision between mixins declared in another file. In `"strict"` mode, mixins with unrelated
statics are no longer reported.
