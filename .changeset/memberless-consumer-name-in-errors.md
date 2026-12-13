---
"ts-mixin-class": patch
---

Type errors about a class that applies mixins but declares no members of its own (for example TS2741 "Property 'x' is missing in type …") now name that class, instead of `'}'` or another stray character in the editor and a generated `__Name$base` in `tsc`.
