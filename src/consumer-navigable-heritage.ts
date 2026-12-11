import type * as ts from "typescript"
import { constructionHeadType, type ConstructionBrand } from "./construction-brand.js"
import { createStaticsBag, mixinStaticsTypes } from "./consumer-base-heritage.js"
import { expressionToEntityName } from "./entity-name.js"
import { type ResolvedMixinRef } from "./model.js"
import { anyConstructorLocalName } from "./naming.js"
import { collapseSubtreeTextRange, preserveSubtreeTextRange, preserveTextRange, zeroWidthRange } from "./text-range.js"
import { cloneNode, deepCloneNode, stripVarianceAnnotations } from "./util.js"
import type { TypeScript } from "./util.js"

// The SOURCE-VIEW "navigable base" fast path of the consumer expansion: the consumer
// re-extends the real base under a single-source cast, with every token of the source
// base expression position-pinned so navigation lands on the real base class instead of
// a generated `$base`. The emit-plane heritage builders (and the shared cast heads /
// statics bags this module reuses) live in `consumer-base-heritage.ts`.

// Source-view "navigable base" fast path. When a consumer has an explicit
// `extends Base` (or `extends ns.Base`) and produces no diagnostic validations
// (i.e. well-typed code), we skip the generated `$base` indirection entirely: the
// consumer's own heritage becomes `extends (Base as unknown as <cast>)` with the
// REAL base expression pinned onto the source base position, so go-to-definition /
// find-all-references / quickinfo on the base name reach the real base class
// instead of the internal `$base`. The cast (see createNavigableConsumerBaseCastType)
// carries the base + every mixin instance and the statics, so `super.<mixinMember>`,
// statics and own members all keep resolving.
//
// A GENERIC consumer threads its type parameters through the cast's construct
// signature (declared on the signature — never in the base expression scope, which
// TS2562 forbids) and passes them back as heritage TYPE ARGUMENTS:
// `extends (Base as unknown as (new <T>(...) => Base & Mixin<T>) & statics)<T>`.
// A CONSTRUCTION consumer's cast head carries the direct-`new` brand (or the
// permissive construct for a manual-constructor consumer) inside that same
// signature — the mirror of the emitted `$base_base` type.
//
// Position handling: the real base identifier is pinned onto the source base name
// (`extends Base` → the `Base` token; for a qualified `ns.Base` every step of the
// chain is pinned onto its own source token) so navigation lands there. The
// synthetic `as unknown as <cast>` type machinery covers the remainder of the
// source heritage-type span (the `<...>` type arguments and trailing trivia) so no
// source text is stranded in a SyntaxList gap (invariant #5) while no synthetic
// node overlaps the base name itself.
// `mixinStatics` is set for a `@mixin` class (its own heritage takes this same fast
// path): its metadata statics extend the cast's statics intersection, and the
// dependency bags then drop their `RuntimeMixinClass` markers, which the mixin's own
// metadata re-states (as in the emit factory). The extra members are fully synthetic
// and join the uniform cast stamp.
export function navigableConsumerBaseClassHeritage(
    tsInstance: TypeScript,
    extendsType: ts.ExpressionWithTypeArguments,
    mixinHeritage: ts.ExpressionWithTypeArguments[],
    linearizedMixinRefs: ResolvedMixinRef[],
    generatedHeritageTypeRange: ts.ExpressionWithTypeArguments,
    typeParameters: readonly ts.TypeParameterDeclaration[] | undefined,
    construction: ConstructionBrand | undefined,
    mixinStatics?: ts.TypeNode[]
): ts.HeritageClause {
    const factory = tsInstance.factory

    const fullRange      = generatedHeritageTypeRange
    const baseExpression = pinnedQualifierExpression(tsInstance, extendsType.expression)
    // The transform runs over a layered clone whose nodes carry `.original` links to
    // the parse tree — ranges resolve through them (sourceRangeOf); the arguments
    // themselves are ALWAYS threaded (the signature's carrier arity must match even
    // when no positions are recoverable in a transient edit state).
    const sourceArguments = [ ...(extendsType.typeArguments ?? []) ]
    const firstArgument   = sourceArguments.length > 0 ? sourceRangeOf(sourceArguments[0]) : undefined
    const lastArgument    = sourceArguments.length > 0 ? sourceRangeOf(sourceArguments[sourceArguments.length - 1]) : undefined
    const argsRegion      = firstArgument !== undefined && lastArgument !== undefined &&
        firstArgument.pos >= 0 && lastArgument.end >= 0
        ? { pos: firstArgument.pos, end: lastArgument.end }
        : undefined
    const cast            = createNavigableConsumerBaseCastType(
        tsInstance,
        extendsType,
        mixinHeritage,
        linearizedMixinRefs,
        typeParameters,
        construction,
        mixinStatics
    )
    const castType        = cast.type
    const innerAs         = factory.createAsExpression(
        baseExpression,
        factory.createKeywordTypeNode(tsInstance.SyntaxKind.UnknownKeyword)
    )
    const outerAs         = factory.createAsExpression(innerAs, castType)

    // Heritage type arguments instantiate the cast's generic construct signature: the
    // consumer's own type parameters first (a generic consumer threads them through the
    // signature — TS2562 bans them only in the base expression), then one PINNED CLONE
    // of each source base type argument, feeding the signature's inert carrier
    // parameters. The clones re-pin onto their originals 1:1 (the implements-clause
    // convention), and because heritage type arguments live in CLASS scope, quickinfo /
    // navigation / rename on a `T` inside `extends Base<T>` resolve exactly like the
    // user wrote them — the cast itself stays position-invisible.
    // WIDTH-1 anchors, never zero width: a zero-width real range makes the checker
    // treat the reference as MISSING and silently resolve it to `any`, which then
    // instantiates every base/mixin member type to `any`. The anchor is the FIRST
    // character of the base expression: position lookups there descend into the base
    // expression (an earlier sibling covering the same span), and no anchor END sits
    // on a token boundary a hover could prefer — so navigation never lands on these.
    const referenceAnchor         = { pos: Math.max(fullRange.pos, fullRange.end - 1), end: fullRange.end }
    const consumerParamReferences = (typeParameters ?? []).map((typeParameter) => {
        const reference = factory.createTypeReferenceNode(cloneNode(tsInstance, typeParameter.name), undefined)

        preserveTextRange(tsInstance, reference, referenceAnchor)
        preserveTextRange(tsInstance, reference.typeName, referenceAnchor)

        return reference as ts.TypeNode
    })
    const pinnedSourceArguments = sourceArguments.map((typeArgument) => {
        const clone  = deepCloneNode(tsInstance, typeArgument)
        const origin = sourceRangeOf(typeArgument)

        preserveSubtreeTextRange(
            tsInstance,
            clone,
            origin.pos >= 0 && origin.end >= 0 ? origin : referenceAnchor
        )

        return clone as ts.TypeNode
    })
    // Argument order mirrors the signature (carriers FIRST, consumer parameters
    // after) so the pinned clones lead the array POSITIONALLY as well — they absorb
    // the argument region in the SyntaxList scan, the end-anchored references trail.
    const typeArguments = consumerParamReferences.length + pinnedSourceArguments.length === 0
        ? undefined
        : [ ...pinnedSourceArguments, ...consumerParamReferences ]
    const extendsExpr   = factory.createExpressionWithTypeArguments(outerAs, typeArguments)

    // Position layout — three forces, satisfied together:
    //   - the CHECKER: no zero-width real range anywhere in the cast (`nodeIsMissing`
    //     treats such a node as missing and drops it — the construct signature would
    //     vanish and the consumer lose every base/mixin member), so the WHOLE cast is
    //     stamped uniformly over the heritage span;
    //   - the TRIVIA scan (tsserver getChildren): no positive GAP between a node's
    //     span and its children's spans may contain an identifier — identical ranges
    //     cannot gap (a fully synthetic cast would instead be stamped by the
    //     synthetic-descendant pass, which skips NodeArrays inconsistently and opens
    //     exactly such gaps);
    //   - POSITION LOOKUP: the cast must stay position-INVISIBLE, so the `as`
    //     expression chain is narrowed to the base token span — a lookup inside the
    //     `<...>` region falls past it to the pinned heritage type arguments.
    collapseSubtreeTextRange(tsInstance, castType, { pos: fullRange.pos, end: fullRange.end })

    // The heritage type-argument NodeArray spans the source argument region (or
    // anchors zero-width at the heritage end without one): getChildren reconstructs a
    // SyntaxList from NodeArray.pos, and a synthetic array would be stamped over the
    // whole span, breaking child ordering.
    if (extendsExpr.typeArguments !== undefined) {
        preserveTextRange(
            tsInstance,
            extendsExpr.typeArguments,
            argsRegion !== undefined ? { pos: argsRegion.pos, end: fullRange.end } : referenceAnchor
        )
    }

    // The `(base as unknown as <cast>)` chain owns exactly the base token span; the
    // `unknown` keyword anchors zero-width right after it. Everything after the base
    // tokens (`<...>`) belongs to the pinned heritage type arguments, so a position
    // there never descends into the cast.
    const baseEnd = baseExpression.end >= 0 ? baseExpression.end : fullRange.end

    preserveTextRange(tsInstance, innerAs, { pos: fullRange.pos, end: baseEnd })
    preserveTextRange(tsInstance, innerAs.type, zeroWidthRange(baseEnd))
    preserveTextRange(tsInstance, outerAs, { pos: fullRange.pos, end: baseEnd })

    // The factory parenthesizes the `as` chain under the type-argument list — the
    // wrapper must share the narrowed span, or its child gap strands the `<...>` text.
    if ((extendsExpr.expression as ts.Node) !== outerAs) {
        preserveTextRange(tsInstance, extendsExpr.expression, { pos: fullRange.pos, end: baseEnd })
    }

    preserveTextRange(tsInstance, extendsExpr, fullRange)

    const heritageClause = factory.createHeritageClause(tsInstance.SyntaxKind.ExtendsKeyword, [ extendsExpr ])

    preserveTextRange(tsInstance, heritageClause.types, fullRange)

    return preserveTextRange(tsInstance, heritageClause, fullRange)
}

// The navigable clone of the source base expression, position-pinned so navigation
// lands on every token of it — each identifier on EXACTLY its own source token, so a
// find-all-references / rename span never swallows the `<...>` type-argument tail
// (the source type-argument nodes are reused inside the cast at their real
// positions, so that tail stays owned by positioned nodes; the stretched ancestors
// claim the punctuation between). A qualified base (`ns.Base`, arbitrarily deep)
// pins each qualifier step the same way — this is what the old shallow clone lacked
// (its inner `Base` sat at `[-1, -1]`, unreachable for navigation).
// The qualifier chain below the outermost name: every node keeps its exact source range.
function pinnedQualifierExpression(tsInstance: TypeScript, expression: ts.Expression): ts.Expression {
    if (tsInstance.isPropertyAccessExpression(expression) && tsInstance.isIdentifier(expression.name)) {
        return preserveTextRange(
            tsInstance,
            tsInstance.factory.createPropertyAccessExpression(
                pinnedQualifierExpression(tsInstance, expression.expression),
                preserveTextRange(tsInstance, cloneNode(tsInstance, expression.name), sourceRangeOf(expression.name))
            ),
            sourceRangeOf(expression)
        )
    }

    return preserveTextRange(tsInstance, cloneNode(tsInstance, expression), sourceRangeOf(expression))
}

// The node's real source range. The transform runs over a LAYERED CLONE of the source
// file whose factory clones drop positions ([-1, -1]) but keep `.original` links to the
// parse tree — walk them until a positioned node appears. A node with no positioned
// original anywhere (a transient edit state) is returned as-is: the pin degrades to the
// synthetic range, which the descendant-range pass later collapses onto the heritage
// span — the pre-fix behaviour.
function sourceRangeOf(node: ts.Node): ts.TextRange {
    let current: ts.Node | undefined = node

    while (current !== undefined && (current.pos < 0 || current.end < 0)) {
        current = (current as { original?: ts.Node }).original
    }

    return current ?? node
}

// The cast for the navigable fast path is "single source": unlike the `$base`
// split (a generated interface for instance members + a class for statics), here
// the consumer extends this cast directly, so the cast's constructor instance type
// must carry the base AND every applied mixin's instance members — that is what a
// `super.<mixinMember>` access resolves against. Statics are deliberately
// `Omit<typeof X, "prototype" | "new">` property bags carrying NO construct
// signature — a second construct signature (e.g. a bare `typeof Base`) would
// compete with the instance constructor and strand the mixin members, breaking
// `super.<mixinMember>`, `implements` and `override` (TS2720/TS4112).
//
// A GENERIC consumer's instance types reference the consumer's type parameters, which
// a base expression must not do (TS2562) — so the construct signature declares its
// OWN type parameters (clones of the consumer's, variance stripped), shadowing the
// class scope; the heritage instantiates them back via type arguments.
//
// A CONSTRUCTION consumer's head is the branded (or permissive) construct signature
// plus the base's `Omit<typeof Base, "prototype">` statics — exactly the `$base`
// cast head, except the construct returns the full base & mixins instance
// intersection (there is no `$base` interface to carry it here). The mapped-type
// `Omit` drops `typeof Base`'s public construct signature, keeping the cast single
// source.
// The single-source navigable cast. Its construct signature is generic when the
// consumer is generic OR the source base has type arguments: the consumer's own type
// parameters are cloned onto the signature (shadowing the class scope, dodging
// TS2562), and one INERT CARRIER parameter is appended per source base type argument
// — semantically unused, they exist so the heritage can pass the position-pinned
// argument clones as type arguments (class-scoped, navigation-visible) without
// disturbing the instantiation of the consumer parameters. The base/mixin instance
// references inside use fully synthetic deep clones (sharing the source nodes would
// let the cast's uniform stamp mutate the parse tree — the kept implements clause
// and the replaced extends both borrow from it).
function createNavigableConsumerBaseCastType(
    tsInstance: TypeScript,
    extendsType: ts.ExpressionWithTypeArguments,
    mixinHeritage: ts.ExpressionWithTypeArguments[],
    linearizedMixinRefs: ResolvedMixinRef[],
    typeParameters: readonly ts.TypeParameterDeclaration[] | undefined,
    construction: ConstructionBrand | undefined,
    mixinStatics: ts.TypeNode[] | undefined
): { type: ts.TypeNode } {
    const factory = tsInstance.factory
    // Built FRESH per use site — a type node cannot appear in two tree positions.
    const dependencyStatics = (): ts.TypeNode[] => [
        ...mixinStaticsTypes(tsInstance, linearizedMixinRefs, mixinStatics !== undefined),
        ...mixinStatics ?? []
    ]

    const clonedTypeReference = (heritageType: ts.ExpressionWithTypeArguments): ts.TypeNode =>
        factory.createTypeReferenceNode(
            expressionToEntityName(tsInstance, heritageType.expression),
            heritageType.typeArguments?.map((typeArgument) => deepCloneNode(tsInstance, typeArgument))
        )
    const instanceTypes       = [
        clonedTypeReference(extendsType),
        ...mixinHeritage.map(clonedTypeReference)
    ]
    const instanceType        = instanceTypes.length === 1
        ? instanceTypes[0]
        : factory.createIntersectionTypeNode(instanceTypes)
    const carrierParameters   = (extendsType.typeArguments ?? []).map((typeArgument, index) =>
        factory.createTypeParameterDeclaration(
            undefined,
            `__BaseTypeArgument${index}`,
            undefined,
            undefined
        ))
    const ownParameters       = (typeParameters ?? []).map((typeParameter) =>
        stripVarianceAnnotations(tsInstance, deepCloneNode(tsInstance, typeParameter)))
    // Carriers FIRST: the heritage passes the pinned source-argument clones first
    // (position order), the consumer parameters after — the signature must match.
    const signatureTypeParameters = ownParameters.length + carrierParameters.length === 0
        ? undefined
        : [ ...carrierParameters, ...ownParameters ]

    if (construction !== undefined) {
        return {
            type : factory.createIntersectionTypeNode([
                constructionHeadType(
                    tsInstance,
                    expressionToEntityName(tsInstance, extendsType.expression),
                    construction,
                    instanceType,
                    signatureTypeParameters
                ),
                ...dependencyStatics()
            ])
        }
    }

    const instanceConstructor = signatureTypeParameters === undefined
        ? factory.createTypeReferenceNode(anyConstructorLocalName, [ instanceType ])
        : factory.createConstructorTypeNode(
            undefined,
            signatureTypeParameters,
            [ factory.createParameterDeclaration(
                undefined,
                factory.createToken(tsInstance.SyntaxKind.DotDotDotToken),
                "args",
                undefined,
                factory.createArrayTypeNode(factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword))
            ) ],
            instanceType
        )
    const staticsTypes        = [
        createStaticsBag(tsInstance, expressionToEntityName(tsInstance, extendsType.expression)),
        ...dependencyStatics()
    ]

    return {
        type : factory.createIntersectionTypeNode([ instanceConstructor, ...staticsTypes ])
    }
}
