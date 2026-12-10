---
"ts-mixin-class": patch
---

Large mixin graphs where mixins share dependencies (diamonds) no longer make `tsc --noEmit` and the editor run out of memory, and type-check much faster when mixins declare statics. The plugin works around TypeScript issue #63560 in the TypeScript it runs in; set `TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES=1` to turn this off.
