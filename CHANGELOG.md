# ts-mixin-class

## 0.0.20 - 2026-12-13

### Patch Changes

- 75cf7f0: `tsc` and the editor report an unresolved computed config key once at its source reference.
- e473c52: Use `ConstructorWithoutFactory<typeof Parent>` to register subclasses with their own required `.new(config)` keys and keep their exact factory types. The editor displays the factory name and type parameters in direct compatibility errors.
- 6d2d5e6: A mixin imported both through a package re-export and from its own module is treated as one shared ancestor, so mixins built on it compose without applying it twice. Local generic mixins can satisfy constructor types published by another package, in the editor and in builds. Conflicting inherited getters are reported when emitting declarations.
- e49fc0e: With `useDefineForClassFields` enabled, the editor and `tsc --noEmit` now accept a class that implements another `@mixin()` without a spurious TS2612 on its closing brace.
- 4d913ae: With `isolatedDeclarations`, type-checking mixins that declare statics and share dependencies no longer slows down exponentially with the depth of the mixin graph (a graph 16 mixins deep took about 45 seconds and now takes about one).
- b409b65: When a class with required factory config keys is passed or assigned to a construction class with an empty config, the type error explains which keys the factory requires.
- 5487fca: Generic class registration can return a subclass of a construction class without declaring a constructor. TypeScript still reports TS2545 for incompatible user-written constructors.
- aaa7cb0: Find All References on `this.constructor` works when a class combines mixins that each provide a typed constructor.
- 9e025ea: Type errors about a class that applies mixins but declares no members of its own (for example TS2741 "Property 'x' is missing in type …") now name that class, instead of `'}'` or another stray character in the editor and a generated `__Name$base` in `tsc`.
- abab1f6: `tsc` errors about a `@mixin` that does not satisfy an interface it implements (TS2420) now name the mixin instead of a generated class.
- 1e5ade9: `// @ts-ignore` and `// @ts-expect-error` on a `@mixin` class now work in `tsc` as in the editor: between `@mixin()` and the class, above a one-line `@mixin() class`, or after the decorator. A `@ts-expect-error` over a mixin member with an error in its initializer is no longer reported as unused (TS2578), and an unused one at the class header is now reported.
- 8287557: A `@mixin` no longer takes on the members of the interfaces it `implements`: as on any class, `implements` only checks the mixin. `tsc` now reports the same errors as the editor — a member of the interface that the mixin does not declare is TS2339 when used through the mixin, and a missing required member is also reported where the mixin is used as the interface.

  A published mixin without a base of its own that implements an interface can now be applied; its consumers failed with TS2693. This also works with packages built by earlier versions.

- cf48c9d: Mixin instances expose their class's public static members through `this.constructor`, including statics inherited from applied mixins. The constructor property is typed in the editor and emitted declarations.
- f19ea6b: Builds preserve the instance type of a mixin class's `prototype`. Prototype methods retain their return types, and indexing by an arbitrary string requires a string index signature.
- 6177bc7: With `experimentalDecorators`, `this` in a static field initializer of a `@mixin` class is no longer reported as TS2816 in the editor: `@mixin()` alone does not make the class decorated. A mixin that also carries a decorator of your own now gets TS2816 from `tsc` as well, as any decorated class does.
- 791c7e0: Construction classes now have compatible constructor parameter types. Direct construction still reports an error that points to the static `.new()` factory.
- 641e2f3: Static members of a `@mixin` class (getters, setters, methods, `static {}` blocks, field initializers and parameter defaults) can pass `this` where the class's static type is expected in builds with emit. An inherited static member receives the subclass that called it. `this.mix` inside a mixin's static member is reported as TS990012, like any other manual `.mix` of a mixin from the same program.
- c18fb0c: Mixins with compatible static types can now be passed to a generic registration function when their required base comes through `implements`. The build and editor preserve the registered mixin's generic `.new()` type.
- bb9b798: Large mixin graphs where mixins share dependencies (diamonds) no longer make `tsc --noEmit` and the editor run out of memory, and type-check much faster when mixins declare statics. The plugin works around TypeScript issue #63560 in the TypeScript it runs in; set `TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES=1` to turn this off.
- 75cf7f0: `tsc --watch` reports diagnostics at their original source locations and accepts generic subclasses that only inherit a construction class's generated constructor.

## 0.0.19 - 2026-11-16

### Patch Changes

- f644c82: A `@mixin` that reaches `Base` only through a mixin it applies (`@mixin() class B implements A`,
  where `A extends Base`) is now construction-enabled like a plain class consuming `A`: `B.new(...)`
  takes `BConfig` and returns `B` (a generic mixin accepts its type arguments), and direct `new B()`
  is rejected. Previously `B.new` resolved to `A`'s factory unless `B` repeated `extends Base`.

  A mixin's own `static new` no longer conflicts (TS2417) with the generated `.new` of a mixin it
  applies.

- 3f49bd1: A class consuming a published mixin now gets its `.new` even when the mixin's required base is
  a construction class the consumer cannot import — the mixin is imported by a package subpath
  and nothing re-exports its base.
- 4130515: A class consuming an imported mixin now gets its `.new` when the mixin's required base is a
  construction class declared in a third module — the mixin's module no longer has to re-export
  its base. The same applies to a published mixin imported through its package's barrel.
- db321e4: The static member collision check now gives the same result with `tsc`, `tsc --noEmit` and in
  the editor, following the `staticCollisionCheck` option everywhere. `--noEmit` and the editor no
  longer report static members whose types can be combined (default mode), and now report a
  collision between mixins declared in another file. In `"strict"` mode, mixins with unrelated
  statics are no longer reported.

## 0.0.18 - 2026-09-17

### Patch Changes

- 2c8f272: Republishes the package with a resolved `typescript` peer dependency range. 0.0.17 shipped
  `"typescript": "catalog:"` (a pnpm workspace placeholder) and cannot be installed — use
  0.0.18 instead.

## 0.0.17 - 2026-09-17

### Patch Changes

- A member type conflict between a consumer's mixins (two mixins declaring the same
  member with incompatible types) is now reported on the consumer's `implements` list
  and names the consumer. It used to land on whatever statement preceded the class —
  and, in the editor, print a type name read from that statement (`Interface '5' …`)
  with a doubled TS2416.

## 0.0.16 - 2026-07-13

### Patch Changes

- Construction config now travels across source files and package boundaries. Exotic
  config keys — numeric (`public 0!`), string-literal (`public "dash-name"!`), computed
  const-string / unique-symbol keys, and class index signatures — carry with their
  identity, value types and requiredness intact, cross-file and cross-package. Generic
  published contributors instantiate at the use site (`implements Boxed<string>` over a
  `.d.ts` package yields `BoxedConfig<string>` downstream).

- Re-export barrels carry construction. Subclassing a construction base imported through a
  barrel (`export *`, named, or aliased re-export, or a declaration package's entry-point
  barrel) keeps its `.new` and config, and a `.d.ts` mixin re-exported through a package
  barrel is now recognized. A subclass of a default-exported `.d.ts` construction base is
  construction-enabled too, and a package built on top of another construction package is
  itself recognized as a construction base.

- An EMPTY construction config is now exact: `.new()` / `.new({})` stay legal, but an
  unknown key is a type error.

- An ABSTRACT construction class has no callable `.new` (TS2684); a concrete subclass gets
  its own typed factory with the full accumulated config.

- `<Name>Config` and `<Name>ConfigMeta` are reserved next to every construction class — a
  colliding declaration or import is a TS990015 (rename it). Default-exported construction
  classes and mixins are banned (TS990016) — use a named export.

- More collision diagnostics in the editor: incompatible same-named instance members of
  combined mixins are now flagged in the IDE too (including conflicts only a three-plus
  mixin combination exhibits); static-member collisions normalize equivalent key spellings
  (`static foo` vs `static ["foo"]`, `static 0` vs `static "0"`) and detect symbol-keyed
  statics; the manual `.mix` ban (TS990012) now also catches namespace-qualified
  (`lib.Logger.mix(...)`) and parenthesized (`(Logger).mix(...)`) calls.

- For a config key shared across mixins, the nearest declaration in the linearization now
  chooses the key's write type; requiredness stays monotonic regardless of order.

## 0.0.15 - 2026-07-11

### Patch Changes

- f7fa11a: Base-less consumers now reuse a mixin's canonical application instead of each growing its
  own private copy: a mixin's member decorators, static field initializers and `static {}`
  blocks run once (not once per consumer), and inherited static state is shared — exactly the
  semantics of a hand-written `extends`, and consistent with consumers of a mixin that has a
  required base (which already shared its application). Fewer classes are created at runtime.

## 0.0.14 - 2026-07-11

### Patch Changes

- ed94e5c: Fixed generic required bases across package boundaries: a generic mixin consumed from a
  published package (declarations only) previously broke its consumers with spurious errors
  (`Generic type requires 1 type argument(s)` and related fallout) whenever the consumer had
  no explicit base, and a valid explicit base could fail the build. The required-base
  constraint is now recovered from the published interface (which retains the type-parameter
  mapping), so such consumers compile, get the most specific base selected at compile time,
  and mismatches are reported with the instantiated base named — same behavior as within one
  project.
- 1699964: Fixed generic required bases: a generic mixin's required base (`@mixin class M<T> extends
Base<T>`) is now resolved at the use site (`implements M<U>` or `implements M<string>`),
  transitively. Previously a consumer of such a mixin without an explicit base was rejected
  with spurious errors (`Cannot find name 'T'`); now it compiles, picks the most specific
  base across generic inheritance chains at compile time, mismatched explicit bases are
  reported in both the build and the editor naming the instantiated requirement, and
  incompatible concrete instantiations are rejected with a clear compile error.
- 6cde379: Fixed required-base selection: the effective base class of a consumer is now the most
  specific one among all required bases of its mixins, transitively. Previously the first
  base found was used, so composing mixins whose required bases inherit from each other
  could pick the wrong base; genuinely incompatible required bases are now rejected with
  a clear compile error.
- 9d03103: Fixed an editor crash: a half-typed `[` inside a class body (parsed as an incomplete index
  signature) could crash a build that runs the transformer while a file with nested mixin
  consumers was being edited; the transform now skips the malformed subtree for that
  keystroke instead.

## 0.0.13 - 2026-07-08

### Patch Changes

- 529f61c: Faster per-file transform. The compile-time C3 linearization now caches the merge of a
  whole dependency list (not just each dependency's own linearization), so a class whose
  order is computed several times per pass — and identical dependency lists shared across
  consumers — reuse one result. The facts pass skips its whole-tree walk when the file
  text proves it holds no nested or expression classes, and the import-pruning reference
  walk collects only the names import management actually asks about. On the largest
  transform benchmark this cuts the pass by ~28% (source view) and ~26% (emit), with no
  change to emitted output.

## 0.0.12 - 2026-07-07

### Patch Changes

- a4d83d4: The injected helper-type imports (`AnyConstructor`, `ClassStatics`, `MixinFactory`,
  `RuntimeMixinClass`, ...) now ride reserved `__X__` aliases, like the value helpers always
  did. A file declaring its own type under one of those names — or importing the helper from
  the package itself — used to fail with TS2440/TS2300 as soon as it also declared a mixin or
  consumer; the public helper names now stay free for user code.

## 0.0.11 - 2026-07-07

### Patch Changes

- Internal source reorganization — modules regrouped by concern along the emit / source-view
  planes. No public API or transform-behavior change.

## 0.0.10 - 2026-07-07

### Patch Changes

- 9f109b5: Base-name navigation in a consumer's `extends` clause now works for every
  consumer — generic, `Base`-construction and qualified (`extends ns.Base`) — including
  inside the base's `<...>` type arguments (go-to-definition, references, rename,
  quickinfo).
- e494841: Base-name navigation now also works on a `@mixin` class's own `extends` clause
  (`@mixin class Tagged extends RequiredBase`), generic mixins included — completing
  base-name navigation for every well-typed heritage clause with an explicit base.
- b1f9bf6: Qualified bases are now full construction bases. A consumer extending through a
  local namespace (`extends data.Model`), a namespace import (`extends lib.Widget`), or a
  chain over an imported intermediate base gets the generated `static new` and
  `<Name>Config` with the whole chain's config keys — cross-file subclassing included.
  Chains also survive a module that imports nothing from the package itself.
- 2e2088a: **Source map support.** A build that runs the transformer used to emit broken
  maps — positions below the first generated insertion drifted, so breakpoints and stack
  traces lied. Emitted maps now compose back to the real source, and a file the transform
  leaves untouched emits byte-identical to a plugin-less build. Covers `sourceMap`,
  `inlineSourceMap`, `inlineSources` and `declarationMap`.

## 0.0.9 - 2026-07-06

### Patch Changes

- Point package metadata at the standalone repository.

## 0.0.8 - 2026-07-03

### Patch Changes

- 6cfe4a9: Support **qualified mixin references** — a consumer can reference a mixin
  through a namespace import (`implements lib.Logger`) or a local namespace
  (`implements NS.Tagger`). Such a consumer used to be left untransformed and failed with
  a bare TS2420. A consumer that applies a qualified mixin declared **above** its own
  `namespace` block is now rejected with a clear diagnostic instead of emitting code that
  crashes at runtime.
- 004a456: Construction classes are now built **only** through their generated
  `.new(...)`; a direct `new X()` is a compile-time error (it silently bypassed
  `initialize()` before). A `@mixin` may now declare its own constructor — it is preserved
  and runs during construction.
- 5c913f9: Fix a mixin's own **parameter properties**
  (`constructor(public label: string = …)`) missing from the type under `tsc` — the value
  existed at runtime but the consumer saw a TS2339. They now appear as members, with
  `readonly` preserved.
- f3e0ade: Reject an **instantiated namespace merged with a `@mixin` class** (the
  static-helper pattern) with a clear diagnostic (TS990009) — the merge silently lost the
  namespace's members. A type-only namespace merge stays legal.
- 05aae8c: A mixin's **accessors now keep real `get`/`set` types** on consumers — a split
  get/set pair keeps its distinct read and write types instead of collapsing to one
  property. New diagnostic **TS990010**: a class field shadowing a mixin's accessor (or
  the reverse) in a way that would misbehave at runtime is rejected under
  `useDefineForClassFields`.
- 1d4f91f: **Auto-accessors** (`accessor x: T`) on a mixin are handled as real accessors
  on consumers, and **variance annotations** (`in`/`out`) on a generic mixin's type
  parameters no longer break the build.
- eef7179: Work around a TypeScript 6.0 crash when a mixin declares a **`this`-typed
  accessor** (`get self(): this`); consumers narrow it the same way.
- f6b0703: Fixes — a mixin or consumer declared in a **`switch` case/`default` clause** was
  silently not expanded, and the editor **offered internal helper names** in completions.
  New diagnostic **TS990008**: a class applying a local mixin declared **later in the same
  scope** (which would crash at runtime) is flagged on both `tsc` and the editor.
- dc007ad: Checker error messages that embed a base-class name now show **your** class
  names instead of internal generated names, on both `tsc` and the editor (the override
  family TS4113/TS4114/TS4117, member-compat TS2416/TS2417). The generated `.new`'s name
  and the `<Class>Config` alias also render correctly in editor hovers and signature help.
- bd0ab09: Fix a tsserver crash (`Debug Failure`) on every edit in a package using
  `moduleResolution` `node16`/`nodenext`, which made the editor **silently show no errors
  at all**.
- 8b6c847: A **generic construction-base mixin**
  (`@mixin() class Stash<T> extends Base`) now has the full construction surface — a typed
  `.new<T>` and `<Mixin>Config<T>` — instead of falling back to an untyped base.
  `static mix` on a `@mixin` is now a reserved name (it is the framework's application
  method); `static new` is not reserved, and a user's own `static new` overrides the
  generated one.
- a593eb1: Support **`isolatedDeclarations: true`** on the `tsc` layer — a program using
  the transformer builds cleanly under the option. Adds the public type `Mix<M, B>` for
  annotating a manual `M.mix(B)` in an external consumer.
- 1c1e072: Fix a plain nested class whose name **collides with a `@mixin` in a sibling
  scope** making a neighbouring consumer expand against the wrong class — it failed to
  build and crashed at runtime. Such a consumer is now left as ordinary TypeScript.
- 13dd85f: Reject a **manual `.mix(...)` on a mixin declared in your own program** with a
  clear diagnostic (TS990012) naming the `implements` fix — inside a transformer project
  mixins compose through the class heritage. `.mix` remains supported for external
  consumers of the published declarations.
- 2646f38: Fix **user decorators on a `@mixin` class** being silently dropped from the
  build output (both decorator modes).
- 32c28f3: A mixin's **member decorators** now work in legacy `experimentalDecorators`
  mode too.
- d5f04a4: A mixin's own `static` body can now reach its base's and dependencies' statics
  through **`super`** on the `tsc` build (including `super.new(...)`), matching the editor;
  an incompatible static override is now a build error (TS2417) instead of passing
  silently.
- cabad6d: The transformer's structural errors are now real TypeScript diagnostics with
  **stable codes (TS990001–TS990007)** and precise spans, instead of a generic TS2344.
  Because they run after type-checking, they can no longer be silenced with
  `@ts-expect-error`.
- 77f8ab3: A `@mixin` or a mixin consumer may now be declared **anywhere a class
  declaration is legal** — inside a function body or block, not just at the top level — on
  both `tsc` and the editor. Class expressions remain unsupported but now get a clear
  diagnostic instead of a bare TS2420.
- e885d94: Spec — **`noImplicitOverride` extends to mixin-member overrides**: an unmarked
  override is TS4114 and you mark it `override` as with a real base; the `override`
  modifier is also accepted in the default config.
- 2ec4e84: New diagnostic **TS990011**: an accessor override that declares fewer halves
  than it overrides (e.g. get-only over a get/set pair) silently kills the missing half at
  runtime — this narrowing is now rejected on mixin layers. Extending (adding halves)
  stays legal.
- 503616b: A **`static {}` block on a `@mixin` class** is now supported (previously
  rejected with TS990004); it runs once per base the mixin is applied over.

## 0.0.7 - 2026-06-27

### Patch Changes

- 3399077: Always name the `<Class>Config` alias in `<Class>.new({ ... })` errors. When a
  config mixed required and optional fields, a call missing a required key reported
  `... but required in type 'Pick<Class, ...>'` instead of naming the alias; the generated
  `<Class>Config` name is now used throughout the message, including the nested "but
  required in type ..." line. Quickinfo on such a config also resolves to its field shape
  (`{ id: string; label?: string }`) rather than an opaque `Pick<...> & Partial<...>`.
  Configs that are entirely required or entirely optional are unchanged.
- e1e2b6e: Name the generated `<Class>Config` alias in the editor. A failing
  `<Class>.new({ ... })`, or any reference to the config type, used to show a meaningless
  `}` where the alias name belongs; the IDE now reads the real `<Class>Config` name in
  diagnostics, hovers, and quickinfo — generics included.

  This adds a companion language-service plugin. Register it next to the program transform
  in `tsconfig.json` so editor navigation (go-to-definition, find-references, rename) stays
  clean for the generated aliases:

  ```json
  {
    "compilerOptions": {
      "plugins": [
        { "transform": "ts-mixin-class", "transformProgram": true },
        { "name": "ts-mixin-class/language-service-plugin" }
      ]
    }
  }
  ```

  It is optional but recommended.

- 601cd69: Add the `fillMissedInitializersWith` compiler-plugin option. For classes that
  extend `Base` (directly or transitively), every instance field left without an
  initializer is given an explicit default in the emitted code, so each instance keeps a
  stable object shape (monomorphic property access in V8). The fill uses a non-null
  assertion (`undefined!` / `null!`), so the field's declared type is never widened.

  Three modes: `"undefined"` (default), `"null"`, and `"nothing"` (off). The fill applies
  to fields of every visibility — public, protected, private, or unmarked — and only where
  no initializer was written: a field with an explicit initializer is left untouched, so
  `public id: number = undefined` stays a type error.

- 937d5f7: Mark a required construction-config key with the definite-assignment `!`. A
  public field declared `id!: T` is a required key in the generated `<Class>Config`; every
  other public field is optional. The `!` reads as "supplied from outside" — exactly what
  `.new({ ... })` provides — and lets the field skip an initializer without a strict
  property-initialization error. A `!` field may still carry a default (`id!: T = ...`),
  even though TypeScript normally forbids `!` together with an initializer: the default is
  applied during construction while `.new({ ... })` still requires the key.

## 0.0.6 - 2026-06-26

### Patch Changes

- c72ad4f: Speed up `instanceof` checks on mixin classes.
- e6198fb: Precompute C3 linearization at compile time. The mixin order is now resolved
  once during compilation and emitted as a compact replay plan, so at runtime the
  inheritance chain is assembled by replaying that plan instead of running the full C3
  algorithm — removing the per-declaration linearization cost.

  Two compile-time flags (environment variables read by the compiler and baked into the
  emitted code) control the behavior:

  - `TS_MIXIN_VERIFY_LINEARIZATION` (on by default) — re-checks every replayed order
    against C3 at runtime and throws on a mismatch. Set it to `0` when building for
    production to drop the check.
  - `TS_MIXIN_DISABLE_LINEARIZATION_PLAN` — set it to `1` to emit code that ignores the
    plan and runs C3 at runtime instead, as an escape hatch.

  Mixin-only linearization conflicts (a `@mixin` class with inconsistent dependency order
  and no consumer) are now reported at compile time in both `tsc --noEmit` and emit mode.

## 0.0.5 - 2026-06-20

### Patch Changes

- a3d64e9: Fix the IDE showing **no errors at all** in a mixin file when the tsconfig has
  `"declaration": true`. A generated `static new` made the editor's diagnostics crash, so
  it silently dropped every error while `tsc` still reported the real ones.
- e420562: Fix `tsc` reporting a mixin file's type errors on the **wrong line**. The emit
  step rewrites the file and shifts line numbers; errors are now mapped back to their real
  source position, so `tsc`, CI and the editor agree.
- a1fe63c: Make `tsc` flag a `@mixin` class that doesn't satisfy the interface it
  `implements`, matching the editor. A missing or mismatched member used to stay green
  under `tsc`/CI while the editor showed it red.
- ba0b58b: Let a generic `@mixin` class forward its own type parameter into a generic base
  (`@mixin() class M<T> extends Base<T>`), which previously failed to compile in both `tsc`
  and the editor. A concrete argument (`extends Base<string>`) already worked.
- 1cfac9a: Make the base name navigable in a consumer's `extends` clause.
  Go-to-definition, find-all-references and quickinfo on `Base` in
  `class Consumer extends Base implements Mixin` now reach the real `class Base` instead of
  an internal helper (common non-generic case).

## 0.0.4 - 2026-06-18

### Patch Changes

- f16e682: Fix the editor transform throwing while you type a half-finished
  `@mixin class X extends `. The crash took down the whole language server, so unrelated
  construction-base classes lost their generated `static new` until a restart.
- 569cea8: Fix an editor crash (quickinfo/rename) in a file that applies a mixin by hand
  with `Mixin.mix(Base)`.
- 0dcbf00: Fix an editor crash (quickinfo/rename) on a `@mixin` class name when the class
  had a decorator and/or type parameters.
- 007e915: Fix an editor crash (go-to-definition/rename) on a construction-base mixin's
  `Mixin.new(...)`.
- 040bf9e: Fix an editor crash navigating a generic construction-base mixin or consumer.
- d36daf6: Fix editor crashes navigating an `implements`-only mixin consumer; it now keeps
  its real `implements` clause, matching `tsc`.
- ba5bd30: Fix editor navigation on a consumer class's own name (clicking it did nothing)
  and quickinfo on a later type parameter wrongly resolving to the first one.
- ef94ba7: Fix a remaining editor crash on a consumer whose mixins can't be ordered (a C3
  conflict).
- 1a0c13e: Fix many editor crashes (go-to-definition/rename/quickinfo) across mixin
  symbols — generic type parameters, mixin base classes, and implements-only consumer
  constructors.
- 22d3655: Fix two editor hover-highlight glitches: a consumer's type-parameter hover
  covering the whole `<T, A>` list, and a mixin's `extends Base` hover spanning the entire
  clause.
- 1a37c05: Collect a construction-base mixin's `new` config from its full mixin chain, so
  `Mixin.new({ deepProp })` no longer rejects a property mixed in indirectly.
- 8dc3b8a: Fix `Mixin.new()` on a standalone construction-base mixin returning `Base`
  instead of the mixin's own type. Also removed the `instance-type` construction config
  mode (and the `constructionConfig` option); public-only config is now the only behavior.

## 0.0.3 - 2026-06-16

### Patch Changes

- Set up the publishing process (Changesets, shared ESLint config, pre-release gate) and
  internal cleanup.
