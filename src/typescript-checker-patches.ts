// =============================================================================
// Runtime workaround for https://github.com/microsoft/TypeScript/issues/63560
//
// The checker builds a synthetic union/intersection property by CONCATENATING the
// `declarations` of every constituent property, without removing duplicates
// (`createUnionOrIntersectionProperty` → `addRange`). Mapped types (`Omit`, `Pick`) carry
// those arrays over. The generated statics intersections meet the same declaration once per
// path through the mixin dependency graph, so in a diamond-shaped graph the arrays grow
// exponentially: source view runs out of memory from ~40 mixins, and a graph where every
// mixin declares a static does so in both planes.
//
// Upstream fixed it by deduplicating while accumulating (PR #63908), but only in the Go
// compiler (TypeScript 7.1+). The 6.0 line will not get it, and ts-patch cannot load 7.x.
// The checker function itself is not reachable from a plugin, but every checker creates its
// symbols through the shared object allocator, which TypeScript exposes for exactly this kind
// of instrumentation (`addObjectAllocatorPatcher`, also used by its debug helpers). The patch
// swaps in a symbol constructor whose TRANSIENT symbols (every synthetic property is one)
// deduplicate `declarations` on assignment. Concatenations then start from duplicate-free
// arrays and stay bounded by the number of distinct declarations, the same bound as upstream.
//
// The patch is process-wide for the TypeScript instance the plugin runs in, so it also affects
// other programs in that process (tsserver projects without the plugin included). That is
// acceptable because upstream made the same change in its own checker: dropping a duplicate
// declaration does not change any type, only the size of the array.
//
// Opt out with `TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES=1`; it is read when a TypeScript instance
// is patched (the first program transform in a process). Remove this module once the
// supported TypeScript line carries the fix.
// =============================================================================

import type { TypeScript } from "./util.js"

type Declarations = readonly unknown[] | undefined

interface SymbolConstructorLike {
    new (flags: number, name: string): object,
    prototype : object
}

interface ObjectAllocatorLike {
    getSymbolConstructor(): SymbolConstructorLike
}

interface ObjectAllocatorHooks {
    addObjectAllocatorPatcher? : (patcher: (allocator: ObjectAllocatorLike) => void) => void
}

interface TransientSymbolStorage {
    mixinClassDeclarations? : Declarations
}

const patchedInstances    = new WeakSet<object>()
const patchedConstructors = new WeakSet<SymbolConstructorLike>()
// Arrays already known to be duplicate-free, with the length they had when checked. The
// checker appends to some arrays in place (late-bound members, `mergeSymbol`), so a changed
// length is checked again.
const uniqueLengths = new WeakMap<readonly unknown[], number>()

export function installTypeScriptCheckerPatches(tsInstance: TypeScript): void {
    if (patchedInstances.has(tsInstance)) {
        return
    }

    patchedInstances.add(tsInstance)

    if (process.env["TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES"] === "1") {
        return
    }

    const hooks = tsInstance as unknown as ObjectAllocatorHooks

    // Internal API: degrade to the unpatched checker if a future TypeScript drops it.
    if (typeof hooks.addObjectAllocatorPatcher !== "function") {
        return
    }

    const transientFlag = tsInstance.SymbolFlags.Transient

    // Called now and after every later `setObjectAllocator` (tsserver installs the services
    // allocator, whose symbol class carries the language-service methods).
    hooks.addObjectAllocatorPatcher((allocator) => {
        const current = allocator.getSymbolConstructor()

        if (patchedConstructors.has(current)) {
            return
        }

        const patched = deduplicatingSymbolConstructor(current, transientFlag)

        allocator.getSymbolConstructor = () => patched
    })
}

function deduplicatingSymbolConstructor(base: SymbolConstructorLike, transientFlag: number): SymbolConstructorLike {
    // Subclasses, so every symbol keeps the methods of the current symbol class (the services
    // one in tsserver). A derived constructor allocates nothing before `super`, so redirecting
    // a transient symbol costs no throwaway object (a plain factory function called with `new`
    // would allocate one per symbol).
    class DeduplicatingSymbol extends base {
        constructor(flags: number, name: string) {
            if (new.target === DeduplicatingSymbol && (flags & transientFlag) !== 0) {
                return new TransientSymbol(flags, name)
            }

            super(flags, name)
        }
    }

    // Bound (non-transient) symbols keep plain data-property `declarations`: the binder never
    // stores duplicates, and their reads are the hottest. Transient symbols get the accessor;
    // the base constructor's own `this.declarations = undefined` already goes through it, so
    // no instance gets a data property that would bypass it.
    class TransientSymbol extends DeduplicatingSymbol {}

    Object.defineProperty(TransientSymbol.prototype, "declarations", {
        configurable : true,
        enumerable   : true,
        get(this: TransientSymbolStorage): Declarations {
            return this.mixinClassDeclarations
        },
        set(this: TransientSymbolStorage, value: Declarations) {
            this.mixinClassDeclarations = uniqueDeclarations(value)
        }
    })

    patchedConstructors.add(DeduplicatingSymbol)

    return DeduplicatingSymbol
}

function uniqueDeclarations(value: Declarations): Declarations {
    if (value === undefined || value.length < 2 || uniqueLengths.get(value) === value.length) {
        return value
    }

    const distinct = new Set(value)
    const unique   = distinct.size === value.length ? value : [ ...distinct ]

    uniqueLengths.set(unique, unique.length)

    return unique
}
