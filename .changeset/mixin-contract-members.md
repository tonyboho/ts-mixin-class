---
"ts-mixin-class": patch
---

A `@mixin` no longer takes on the members of the interfaces it `implements`: as on any class, `implements` only checks the mixin. `tsc` now reports the same errors as the editor — a member of the interface that the mixin does not declare is TS2339 when used through the mixin, and a missing required member is also reported where the mixin is used as the interface.

A published mixin without a base of its own that implements an interface can now be applied; its consumers failed with TS2693. This also works with packages built by earlier versions.
