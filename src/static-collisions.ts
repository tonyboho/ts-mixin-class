import type * as ts from "typescript"
import {
    cloneExpressionWithTypeArguments,
    heritageTypeText,
    heritageTypeToTypeReference,
    intersectionOrSingle,
    typeNodeReferencesTypeParameters
} from "./expand-util.js"
import { dottedNameToEntityName, expressionToEntityName } from "./entity-name.js"
import {
    type RequiredBaseValidation,
    type ResolvedMixinRef,
    type StaticCollisionCheckMode,
    type StaticSource
} from "./model.js"
import {
    instanceConflictKeysLocalName,
    staticConflictKeysLocalName,
    uniqueTypeParameterName
} from "./naming.js"
import type { SourceFileFacts } from "./source-file-facts.js"
import { cloneNode, deepCloneNode } from "./util.js"
import { createDiagnosticCarrierStatement } from "./diagnostic-carrier.js"
import { preserveTextRange } from "./text-range.js"
import type { TypeScript } from "./util.js"

// §11.5 / §11.17 — static member collisions between the layers a consumer combines (its
// base and every applied mixin). At runtime a static name resolves to ONE implementation
// (the nearest layer's); the type side intersects them, so two layers declaring the same
// static name with types that do not agree leave the consumer misleadingly typed.
//
// ONE RULE, BOTH PLANES. Which pairs are checked, and how, is decided here once
// (`staticCollisionChecks`) and rendered per plane:
//
//   - the PAIRS: every two static sources whose DECLARED static names may overlap — a
//     known-empty side or a provably empty overlap drops the pair, an unknown side (a
//     `.d.ts` mixin, an imported plain base class) keeps it;
//   - the VERDICT: the checker's, through the mode's conflict-key type
//     (`StaticNeverConflictKeys` — the member types cannot intersect; `StaticStrictConflictKeys`
//     — they are not identical), never the names alone.
//
// Emit carries each check as a never-constrained type parameter of the generated `$base`,
// instantiated in the consumer's heritage (`createStaticCollisionValidations`). Source view
// cannot: that heritage is position-preserved, and identifier-bearing type nodes there would
// be found by navigation. It carries the SAME conditional types as the checked defaults of
// one off-heritage alias (`createStaticCollisionStatements`), pinned onto the same span, so
// both planes report the same diagnostic at the same position.
//
// *Superseded (kept for context):* source view used to decide at transform time, by NAME
// alone — any declared-name overlap between two same-file sources baked the error literal,
// whatever the member types and whatever `staticCollisionCheck` said, and sources declared in
// another file were skipped. So `tsc --noEmit` and the editor disagreed with `tsc` in both
// directions: false errors on compatible same-file statics, and nothing on a real cross-file
// collision.
type StaticCollisionCheck = {
    left         : StaticSource,
    right        : StaticSource,
    knownOverlap : string[] | undefined
}

function staticCollisionChecks(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    extendsType: ts.ExpressionWithTypeArguments | undefined,
    implicitRequiredBase: ts.ExpressionWithTypeArguments | undefined,
    emptyBaseName: string | undefined,
    mixinRefs: ResolvedMixinRef[],
    facts: SourceFileFacts,
    mode: StaticCollisionCheckMode
): StaticCollisionCheck[] {
    if (mode === false) {
        return []
    }

    const sources                        = [
        ...consumerBaseStaticSources(tsInstance, sourceFile, extendsType, implicitRequiredBase, emptyBaseName, facts),
        ...mixinRefs.flatMap((ref) => {
            return mixinStaticSource(tsInstance, ref, facts)
        })
    ]
    const checks: StaticCollisionCheck[] = []

    for (let leftIndex = 0; leftIndex < sources.length; leftIndex++) {
        for (let rightIndex = leftIndex + 1; rightIndex < sources.length; rightIndex++) {
            const left         = sources[leftIndex]
            const right        = sources[rightIndex]
            const knownOverlap = knownStaticNameOverlap(left, right)

            if (knownOverlap === undefined || knownOverlap.length > 0) {
                checks.push({ left, right, knownOverlap })
            }
        }
    }

    return checks
}

// EMIT plane: one never-constrained type parameter of the generated `$base` per check,
// with the conditional type as the argument the consumer's rewritten heritage passes.
export function createStaticCollisionValidations(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    extendsType: ts.ExpressionWithTypeArguments | undefined,
    implicitRequiredBase: ts.ExpressionWithTypeArguments | undefined,
    emptyBaseName: string | undefined,
    mixinRefs: ResolvedMixinRef[],
    generatedRange: ts.TextRange,
    facts: SourceFileFacts,
    mode: StaticCollisionCheckMode
): RequiredBaseValidation[] {
    if (mode === false) {
        return []
    }

    return staticCollisionChecks(
        tsInstance,
        sourceFile,
        extendsType,
        implicitRequiredBase,
        emptyBaseName,
        mixinRefs,
        facts,
        mode
    ).map((check, index) => ({
        typeParameter : preserveTextRange(
            tsInstance,
            tsInstance.factory.createTypeParameterDeclaration(
                undefined,
                uniqueTypeParameterName(declaration, `__mixinStaticCollision${index}`),
                tsInstance.factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword),
                undefined
            ),
            generatedRange
        ),
        typeArgument : preserveTextRange(
            tsInstance,
            createStaticCollisionDiagnosticType(tsInstance, declaration, check, mode, cloneNode),
            generatedRange
        )
    }))
}

// SOURCE-VIEW plane: the same checks as the emit plane's, in one diagnostic carrier
// (`diagnostic-carrier.ts`) — so the consumer's heritage carries no validation at all (it
// keeps the navigable fast path), and each failing check is reported on the heritage span
// the emit plane reports at. The type nodes are DEEP clones: a `typeof` node shared between
// two checks breaks binding (invariant #1).
export function createStaticCollisionStatements(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    extendsType: ts.ExpressionWithTypeArguments | undefined,
    implicitRequiredBase: ts.ExpressionWithTypeArguments | undefined,
    emptyBaseName: string | undefined,
    mixinRefs: ResolvedMixinRef[],
    pinRange: ts.TextRange,
    facts: SourceFileFacts,
    mode: StaticCollisionCheckMode
): ts.Statement[] {
    if (mode === false) {
        return []
    }

    const checks = staticCollisionChecks(
        tsInstance,
        sourceFile,
        extendsType,
        implicitRequiredBase,
        emptyBaseName,
        mixinRefs,
        facts,
        mode
    )

    if (checks.length === 0) {
        return []
    }

    return [ createDiagnosticCarrierStatement(tsInstance, sourceFile, declaration, checks.map((check) => ({
        type    : createStaticCollisionDiagnosticType(tsInstance, declaration, check, mode, deepCloneNode),
        message : staticCollisionDiagnosticMessage(declaration, check, mode),
        pin     : pinRange
    }))) ]
}

function consumerBaseStaticSources(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    extendsType: ts.ExpressionWithTypeArguments | undefined,
    implicitRequiredBase: ts.ExpressionWithTypeArguments | undefined,
    emptyBaseName: string | undefined,
    facts: SourceFileFacts
): StaticSource[] {
    const baseType = extendsType ?? implicitRequiredBase

    if (baseType === undefined) {
        if (emptyBaseName === undefined) {
            return []
        }

        return [ {
            name        : emptyBaseName,
            typeNode    : tsInstance.factory.createTypeQueryNode(tsInstance.factory.createIdentifier(emptyBaseName)),
            staticNames : new Set()
        } ]
    }

    return [ {
        // The implicit base is a generated node (often a `<Mixin>$requiredBase` alias) with
        // no source text to quote.
        name : extendsType === undefined
            ? "the base class its mixins require"
            : heritageTypeText(tsInstance, sourceFile, baseType),
        typeNode    : tsInstance.factory.createTypeQueryNode(expressionToEntityName(tsInstance, baseType.expression)),
        staticNames : staticNamesOfBaseExpression(tsInstance, baseType.expression, facts)
    } ]
}

function mixinStaticSource(
    tsInstance: TypeScript,
    ref: ResolvedMixinRef,
    facts: SourceFileFacts
): StaticSource[] {
    if (ref.localValueName === undefined) {
        return []
    }

    return [ {
        name        : ref.className,
        typeNode    : tsInstance.factory.createTypeQueryNode(dottedNameToEntityName(tsInstance, ref.localValueName)),
        // A same-file mixin answers from its facts; an imported source-file mixin from the
        // registry (`ref.staticNames`); a `.d.ts` mixin is unknown.
        staticNames : ref.declaration === undefined
            ? ref.staticNames
            : facts.classesByDeclaration.get(ref.declaration)?.staticNames
    } ]
}

function staticNamesOfBaseExpression(
    tsInstance: TypeScript,
    expression: ts.Expression,
    facts: SourceFileFacts
): Set<string> | undefined {
    if (!tsInstance.isIdentifier(expression)) {
        return undefined
    }

    return facts.classesByName.get(expression.text)?.staticNames
}

// The DECLARED static names two sources share: undefined when it cannot be known (either
// side's names are unknown and the other declares some), empty when provably none. A source
// that declares NO static of its own shares nothing, whatever the other side is — the
// statics it merely inherits belong to another source (its dependency, in the same list) or
// to its own required base.
function knownStaticNameOverlap(
    left: StaticSource,
    right: StaticSource
): string[] | undefined {
    if (left.staticNames?.size === 0 || right.staticNames?.size === 0) {
        return []
    }

    if (left.staticNames === undefined || right.staticNames === undefined) {
        return undefined
    }

    return [ ...left.staticNames ].filter((name) => right.staticNames?.has(name) === true)
}

// `[ConflictKeys<typeof Left, typeof Right>] extends [never] ? never : "<message>"` — the
// mode's conflict-key type decides; the message is a literal the TS2344 quotes.
function createStaticCollisionDiagnosticType(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    check: StaticCollisionCheck,
    mode: Exclude<StaticCollisionCheckMode, false>,
    clone: <Node extends ts.Node>(tsInstance: TypeScript, node: Node) => Node
): ts.TypeNode {
    const factory = tsInstance.factory

    return factory.createConditionalTypeNode(
        factory.createTupleTypeNode([
            factory.createTypeReferenceNode(staticConflictKeysLocalName(mode), [
                clone(tsInstance, check.left.typeNode),
                clone(tsInstance, check.right.typeNode)
            ])
        ]),
        factory.createTupleTypeNode([
            factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword)
        ]),
        factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword),
        factory.createLiteralTypeNode(factory.createStringLiteral(
            staticCollisionDiagnosticMessage(declaration, check, mode)
        ))
    )
}

// §7.27 — the source-view NAVIGABLE FAST PATH's instance-member collision check. The fast
// path types the consumer's base as an intersection, where two contributors' incompatible
// same-named instance members silently collapse to a `never`-typed member — the emit plane's
// (and the source-view slow path's) `$base` interface raises TS2320 instead. This emits ONE
// check per consumer, in a diagnostic carrier (`createDiagnosticCarrierStatement`):
//
//     [ ConflictingInstanceKeys<Base & M1 & M2> ] extends [ never ] ? never : "<msg>"
//
// A conflict raises TS2344 carrying the literal message, pinned onto the offending heritage
// reference.
// LINEAR by design (2026-07 review insight): the whole combined intersection is inspected
// for `never`-collapsed keys at once — no pairwise sweep, and combination-only conflicts
// (`{1|2} & {2|3} & {1|3}`) that no pair exhibits are caught too. Gated on facts: emitted
// only when at least two SAME-FILE contributors' instance names overlap (ordinary consumers
// emit nothing; imported contributors still participate in the combined type, but cannot
// gate). A contributor whose heritage references the consumer's own type parameters is
// skipped — those are unbound outside the class body.
export function createInstanceCollisionStatements(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    extendsType: ts.ExpressionWithTypeArguments | undefined,
    mixinHeritageTypes: readonly ts.ExpressionWithTypeArguments[],
    facts: SourceFileFacts
): ts.Statement[] {
    const consumerName = declaration.name?.text

    if (consumerName === undefined) {
        return []
    }

    const ownTypeParameterNames = new Set(
        (declaration.typeParameters ?? []).map((typeParameter) => typeParameter.name.text)
    )
    const contributorTypes      = [
        ...(extendsType === undefined ? [] : [ extendsType ]),
        ...mixinHeritageTypes
    ].filter((heritageType) => !typeNodeReferencesTypeParameters(tsInstance, heritageType, ownTypeParameterNames))

    if (contributorTypes.length < 2) {
        return []
    }

    // The facts gate: names declared by at least TWO same-file contributors. Imported
    // contributors have no collected facts and cannot gate (mirrors the static check's
    // source-view behavior of skipping unknown sources).
    const knownContributors = contributorTypes.flatMap((heritageType) => {
        if (!tsInstance.isIdentifier(heritageType.expression)) {
            return []
        }

        const classFacts = facts.classesByName.get(heritageType.expression.text)

        return classFacts === undefined
            ? []
            : [ { heritageType, name: heritageType.expression.text, instanceNames: classFacts.instanceNames } ]
    })
    const seenNames        = new Set<string>()
    const overlappingNames = new Set<string>()
    let   pinContributor: ts.ExpressionWithTypeArguments | undefined

    for (const contributor of knownContributors) {
        for (const name of contributor.instanceNames) {
            if (seenNames.has(name)) {
                overlappingNames.add(name)
                // eslint-disable-next-line align-assignments/align-assignments
                pinContributor ??= contributor.heritageType
            }
        }

        contributor.instanceNames.forEach((name) => seenNames.add(name))
    }

    if (overlappingNames.size === 0 || pinContributor === undefined) {
        return []
    }

    const factory      = tsInstance.factory
    const combinedType = intersectionOrSingle(
        tsInstance,
        contributorTypes.map((heritageType) =>
            heritageTypeToTypeReference(tsInstance, cloneExpressionWithTypeArguments(tsInstance, heritageType)))
    )
    const conflictKeys = factory.createTypeReferenceNode(instanceConflictKeysLocalName, [ combinedType ])
    const message      = instanceCollisionDiagnosticMessage(
        consumerName,
        knownContributors.map((contributor) => contributor.name),
        [ ...overlappingNames ]
    )
    const checkType    = factory.createConditionalTypeNode(
        factory.createTupleTypeNode([ conflictKeys ]),
        factory.createTupleTypeNode([ factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword) ]),
        factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword),
        factory.createLiteralTypeNode(factory.createStringLiteral(message))
    )

    // Reported on the first heritage reference that re-declares an already-seen member
    // name, so the TS2344 lands on the user's `implements …` entry instead of an artifact
    // position.
    return [ createDiagnosticCarrierStatement(tsInstance, sourceFile, declaration, [
        { type: checkType, message, pin: pinContributor }
    ]) ]
}

function instanceCollisionDiagnosticMessage(
    consumerName: string,
    contributorNames: string[],
    overlappingNames: string[]
): string {
    return "Instance mixin member collision. " +
        `Consumer ${consumerName} combines ${contributorNames.join(", ")}, which declare instance member(s) ` +
        `whose types do not merge: ${overlappingNames.join(", ")}. ` +
        "The combined member type collapses to 'never', so no value can satisfy every layer. " +
        "Fix: align the member types, or remove one mixin from the implements list."
}

// The message states the rule that fired: under "never" the member types cannot be
// combined at all; under "strict" they merely differ. The declared names both sources share
// are listed when known — one name is exact, several are the candidates (the checker's
// verdict covers the pair, not each name).
function staticCollisionDiagnosticMessage(
    declaration: ts.ClassDeclaration,
    check: StaticCollisionCheck,
    mode: Exclude<StaticCollisionCheckMode, false>
): string {
    const consumerName = declaration.name?.text ?? "<anonymous consumer>"
    const overlap      = check.knownOverlap ?? []
    const names        = overlap.length === 0
        ? "one or more static members"
        : overlap.length === 1
            ? overlap[0]
            : `one or more of ${overlap.join(", ")}`
    const rule         = mode === "strict"
        ? "which both declare static member(s) with the same name and different types"
        : "which both declare static member(s) with the same name and incompatible types"
    const fix          = mode === "strict"
        ? "give the static members the same type"
        : "make the static member types compatible"

    return "Static mixin member collision. " +
        `Consumer ${consumerName} combines ${check.left.name} and ${check.right.name}, ${rule}: ${names}. ` +
        "Runtime inheritance can only keep one implementation for a static name, so this would make the generated class misleadingly typed. " +
        `Fix: rename one static member, ${fix}, or remove one mixin from the implements list.`
}

