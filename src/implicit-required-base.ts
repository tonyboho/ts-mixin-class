import type * as ts from "typescript"
import { buildImportedNameMap } from "./import-map.js"
import {
    substituteTypeParameterReferences,
    typeNodeReferencesTypeParameters,
    useSiteTypeParameterSubstitutions
} from "./expand-util.js"
import { requiredBaseType } from "./heritage.js"
import { linearizeDependencies } from "./linearization.js"
import {
    type FileMixinContext,
    type ImportMap,
    type ResolvedMixinRef
} from "./model.js"
import type { RequiredBaseInstantiation } from "./required-base-plan.js"
import type { SourceFileFacts } from "./source-file-facts.js"
import { deepCloneNode } from "./util.js"
import type { TypeScript } from "./util.js"

// The IMPLICIT required base of a class that declares no `extends` of its own: the base its
// applied mixins require, expressed as a heritage node in THIS file's scope. Shared by both
// expanders — a consumer materializes it into its generated heritage; a `@mixin` (whose
// runtime base is supplied by whoever applies it) only ANALYSES it, to decide whether it is
// construction-enabled and to fold the base's config into its own `.new`.

// The selected constraint's base as an heritage node for THIS file: the existing
// clone/alias path when `instantiation` is `raw`, the use-site-instantiated argument
// list otherwise, and NOTHING when the constraint is inexpressible here — dropping the
// type-level base beats leaking a foreign type parameter (the members still flow through
// each mixin's own generated interface; the plan/runtime side is untouched).
export function instantiatedRequiredBaseTypeOfRef(
    tsInstance: TypeScript,
    context: FileMixinContext,
    ref: ResolvedMixinRef,
    allowImportedBase: boolean,
    instantiation: RequiredBaseInstantiation | undefined,
    registerImport = true
): ts.ExpressionWithTypeArguments | undefined {
    // The package `Base` is never generic and always expressible — whatever the selected
    // constraint's own instantiation says. Load-bearing when `Base` STANDS IN for an
    // unimportable published base (`importedRequiredBaseRef`): that base may be generic
    // (`Stored<T>`), and its type arguments must not land on `Base`.
    if (isImportedPackageBaseRef(ref)) {
        return requiredBaseTypeOfRef(tsInstance, context, ref, allowImportedBase, registerImport)
    }

    if (instantiation === undefined) {
        return undefined
    }

    const requiredBase = requiredBaseTypeOfRef(tsInstance, context, ref, allowImportedBase, registerImport)

    if (requiredBase === undefined || instantiation.raw) {
        return requiredBase
    }

    return tsInstance.factory.createExpressionWithTypeArguments(
        deepCloneNode(tsInstance, requiredBase.expression),
        instantiation.typeArguments
    )
}

function isImportedPackageBaseRef(ref: ResolvedMixinRef): boolean {
    return ref.declaration === undefined && ref.requiredBase?.isPackageBase === true
}

export function firstRequiredBaseType(
    tsInstance: TypeScript,
    context: FileMixinContext,
    mixinRefs: ResolvedMixinRef[],
    directHeritageByRef?: ReadonlyMap<ResolvedMixinRef, ts.ExpressionWithTypeArguments>,
    registerImport = true
): ts.ExpressionWithTypeArguments | undefined {
    for (const ref of mixinRefs) {
        const requiredBase = requiredBaseTypeOfRef(tsInstance, context, ref, true, registerImport)

        if (requiredBase === undefined) {
            continue
        }

        // A generic mixin's declared base references ITS OWN type parameters, which do
        // not exist in the consumer's scope — cloned as-is it fails with TS2304 (local
        // declaration) or TS2314 (a bare generic cross-file alias) on a generated line.
        // Instantiate from the direct use site when the arguments are spelled out;
        // otherwise skip the ref — the runtime scan owns the base anyway (this fallback
        // only runs without a selected plan).
        if (isImportedPackageBaseRef(ref)) {
            return requiredBase
        }

        if (ref.declaration === undefined) {
            const instantiation = context.crossFile?.requiredBases.importedBaseInstantiation(
                ref.key,
                directHeritageByRef?.get(ref)
            ) ?? { raw: true as const }

            if (instantiation === undefined) {
                continue
            }

            return instantiation.raw
                ? requiredBase
                : tsInstance.factory.createExpressionWithTypeArguments(
                    deepCloneNode(tsInstance, requiredBase.expression),
                    instantiation.typeArguments
                )
        }

        const ownParameterNames = new Set(
            (ref.declaration.typeParameters ?? []).map((parameter) => parameter.name.text)
        )

        if (ownParameterNames.size === 0 ||
            !typeNodeReferencesTypeParameters(tsInstance, requiredBase, ownParameterNames)
        ) {
            return requiredBase
        }

        const substitutions = useSiteTypeParameterSubstitutions(ref.declaration, directHeritageByRef?.get(ref))

        if (substitutions === undefined) {
            continue
        }

        return tsInstance.factory.createExpressionWithTypeArguments(
            deepCloneNode(tsInstance, requiredBase.expression),
            requiredBase.typeArguments?.map((argument) =>
                substituteTypeParameterReferences(tsInstance, deepCloneNode(tsInstance, argument), substitutions))
        )
    }

    return undefined
}

// `registerImport: false` keeps the lookup PURE: an imported ref's base is named by its
// generated alias (`Mixin$requiredBase`) without registering the alias import — for a
// caller that only analyses the node and never splices it into the tree (an import
// nothing references would otherwise be emitted).
export function requiredBaseTypeOfRef(
    tsInstance: TypeScript,
    context: FileMixinContext,
    ref: ResolvedMixinRef | undefined,
    allowImportedBase = true,
    registerImport = true
): ts.ExpressionWithTypeArguments | undefined {
    if (ref === undefined) {
        return undefined
    }

    if (ref.declaration !== undefined) {
        return requiredBaseType(tsInstance, ref.declaration)
    }

    if (!allowImportedBase || ref.requiredBase === undefined) {
        return undefined
    }

    if (registerImport && ref.requiredBase.import !== undefined) {
        context.usedFactoryImports.set(
            `${ref.requiredBase.import.specifier}:${ref.requiredBase.import.localName}`,
            ref.requiredBase.import
        )
    }

    return tsInstance.factory.createExpressionWithTypeArguments(
        tsInstance.factory.createIdentifier(ref.requiredBase.localName),
        undefined
    )
}

// Base import map for the consumer, augmented with the generated aliases of any
// cross-file required bases (e.g. `Mixin$requiredBase`). The implicit required
// base produced by `firstRequiredBaseType` uses that alias as its identifier, so
// mapping it back to the imported class lets construction-base resolution reach
// the cross-file registry entry.
export function consumerBaseImportMap(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    context: FileMixinContext,
    mixinRefs: ResolvedMixinRef[],
    facts: SourceFileFacts
): ImportMap | undefined {
    const crossFile = context.crossFile

    if (crossFile === undefined) {
        return undefined
    }

    const baseImportMap = buildImportedNameMap(tsInstance, sourceFile, crossFile.resolveModuleFileName, facts)

    for (const ref of mixinRefs) {
        const requiredBase = ref.requiredBase

        if (requiredBase?.import === undefined) {
            continue
        }

        const resolvedFileName = crossFile.resolveModuleFileName(requiredBase.import.specifier, sourceFile.fileName)

        if (resolvedFileName === undefined) {
            continue
        }

        baseImportMap.set(requiredBase.localName, {
            resolvedFileName,
            importedName : requiredBase.import.importedName,
            typeOnly     : false
        })
    }

    return baseImportMap
}

// What a `@mixin` WITHOUT its own `extends` inherits from the mixins it applies, for the
// construction pipeline — the mixin-side counterpart of the consumer's implicit required
// base. `Base`-reachability "directly or transitively, via a consumed mixin" is one rule
// for both class kinds: a mixin reaching the package `Base` only through a dependency is
// construction-enabled exactly like a plain consumer of that dependency.
export type InheritedConstructionBase = {
    // ANALYSIS-ONLY heritage node: never spliced into the generated tree and registering
    // no import (the mixin's runtime base is supplied by whoever applies it, and its
    // instance type already flows through the dependencies' own interfaces). Feeds the
    // construction opt-in walk and the base layer of the mixin's config.
    implicitRequiredBase : ts.ExpressionWithTypeArguments | undefined,
    // The file's import map plus the cross-file required-base aliases the node above may
    // be spelled with — what resolves it against the construction-base registry.
    baseImportMap        : ImportMap | undefined,
    // Some linearized dependency requires the package `Base` itself (recorded on an
    // IMPORTED ref; a local one is reached through `implicitRequiredBase`).
    requiresPackageBase  : boolean
}

export function inheritedConstructionBase(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    context: FileMixinContext,
    dependencyHeritage: ts.ExpressionWithTypeArguments[],
    dependencyRefs: ResolvedMixinRef[],
    facts: SourceFileFacts
): InheritedConstructionBase {
    if (dependencyRefs.length === 0) {
        return {
            implicitRequiredBase : undefined,
            baseImportMap        : consumerBaseImportMap(tsInstance, sourceFile, context, [], facts),
            requiresPackageBase  : false
        }
    }

    let linearized: ResolvedMixinRef[]

    try {
        linearized = linearizeDependencies(dependencyRefs.map((ref) => ref.key), context)
    } catch {
        // A conflicting dependency set is diagnosed by the caller; the direct refs still
        // answer the opt-in question for the (broken) class.
        linearized = dependencyRefs
    }

    // Same lexical substitution as the consumer: the linearization is KEY-resolved, the
    // resolution lexical (a nested mixin shadowing a same-named top-level one).
    const directRefByKey      = new Map(dependencyRefs.map((directRef) => [ directRef.key, directRef ]))
    const linearizedForPlan   = linearized.map((ref) => directRefByKey.get(ref.key) ?? ref)
    const directHeritageByRef = new Map(
        dependencyRefs.flatMap((directRef, index) => {
            const heritage = dependencyHeritage[index]

            return heritage === undefined ? [] : [ [ directRef, heritage ] as const ]
        })
    )
    // Resolved the way a CONSUMER with this `implements` list resolves — each direct ref
    // with its use-site heritage — not through the mixin's OWN ref (the resolution its
    // diagnostics and plan use): there the mixin's type parameters stay symbolic and carry
    // no node, so a generic base threaded through a dependency (`implements Stored<V>`,
    // `Stored<T> extends Model<T>`) could not be spelled as `Model<V>`. The use-site
    // arguments are the mixin's own heritage nodes, in scope wherever its config is.
    const requiredBaseResolution = context.crossFile?.requiredBases.resolveDirectRefs(
        sourceFile.fileName,
        dependencyRefs.map((ref, index) => ({ ref, heritage: dependencyHeritage[index] }))
    )
    const selectedRef            = context.crossFile?.requiredBases.planSelection(
        sourceFile.fileName,
        linearizedForPlan,
        requiredBaseResolution
    ).selectedRef

    return {
        implicitRequiredBase : selectedRef !== undefined
            ? instantiatedRequiredBaseTypeOfRef(
                tsInstance,
                context,
                selectedRef,
                true,
                requiredBaseResolution?.selected === undefined
                    ? undefined
                    : context.crossFile?.requiredBases.instantiateBase(requiredBaseResolution.selected),
                false
            )
            : firstRequiredBaseType(tsInstance, context, linearizedForPlan, directHeritageByRef, false),
        baseImportMap       : consumerBaseImportMap(tsInstance, sourceFile, context, linearized, facts),
        requiresPackageBase : linearized.some((ref) => ref.requiredBase?.isPackageBase === true)
    }
}
