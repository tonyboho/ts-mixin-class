import type * as ts from "typescript"
import { dottedExpressionText } from "./entity-name.js"
import { cloneExpressionWithTypeArguments, heritageTypeToTypeReference } from "./expand-util.js"
import type { TransformOptions } from "./model.js"
import { mixinInstanceConstructorLocalName } from "./naming.js"
import { getSourceFileFacts, qualifiedLocalClassFacts, type ClassFacts, type SourceFileFacts } from "./source-file-facts.js"
import { collapseSubtreeTextRange, generatedTextRange, preserveTextRange } from "./text-range.js"
import { hasModifier, propertyNameText } from "./util.js"
import type { TypeScript } from "./util.js"

export type ConstructorIndex = {
    hasIndexedHeritage(fileName: string, declaration: ts.ClassDeclaration): boolean,
    cacheKey(file: ts.SourceFile): string
}

// Query the original program for imported bases and interfaces. A source mixin's
// implements clause is not inherited in that program, so visit its heritage too.
export function createConstructorIndex(
    tsInstance: TypeScript,
    program: ts.Program,
    options: TransformOptions
): ConstructorIndex {
    const checker             = program.getTypeChecker()
    const keyType             = checker.getStringLiteralType("constructor")
    const indexedDeclarations = new WeakMap<ts.ClassDeclaration, boolean>()
    const indexedPositions    = new WeakMap<ts.SourceFile, Set<number>>()
    const visiting            = new Set<ts.ClassDeclaration>()

    const hasIndex = (declaration: ts.ClassDeclaration): boolean => {
        const cached = indexedDeclarations.get(declaration)

        if (cached !== undefined || visiting.has(declaration)) {
            return cached ?? false
        }

        visiting.add(declaration)
        let indexed = false

        try {
            indexed = declaration.heritageClauses?.some((clause) => clause.types.some((heritage) => {
                const type = checker.getTypeAtLocation(heritage)

                return checker.getIndexInfosOfType(type).some((info) => checker.isTypeAssignableTo(keyType, info.keyType)) ||
                    (type.getSymbol()?.declarations?.some((base) => tsInstance.isClassDeclaration(base) && hasIndex(base)) ?? false)
            })) ?? false
        } catch {
            // The original editor program can be incomplete. Keep the local syntactic check.
        } finally {
            visiting.delete(declaration)
        }

        indexedDeclarations.set(declaration, indexed)

        return indexed
    }

    const positionsIn = (file: ts.SourceFile): Set<number> => {
        const cached = indexedPositions.get(file)

        if (cached !== undefined) {
            return cached
        }

        const positions = new Set<number>()

        for (const declaration of getSourceFileFacts(tsInstance, file, options).classesByDeclaration.keys()) {
            if (hasIndex(declaration)) {
                positions.add(declaration.pos)
            }
        }

        indexedPositions.set(file, positions)

        return positions
    }

    return {
        hasIndexedHeritage(fileName, declaration) {
            const file = program.getSourceFile(fileName)

            return file !== undefined && positionsIn(file).has(declaration.pos)
        },
        cacheKey(file) {
            return [ ...positionsIn(file) ].join(",")
        }
    }
}

function constructorPropertyName(tsInstance: TypeScript): ts.ComputedPropertyName {
    return tsInstance.factory.createComputedPropertyName(tsInstance.factory.createStringLiteral("constructor"))
}

function constructorType(
    tsInstance: TypeScript,
    classType: ts.TypeNode
): ts.TypeReferenceNode {
    return tsInstance.factory.createTypeReferenceNode(mixinInstanceConstructorLocalName, [ classType ])
}

function couldIndexConstructor(tsInstance: TypeScript, type: ts.TypeNode | undefined): boolean {
    if (type !== undefined && tsInstance.isUnionTypeNode(type)) {
        return type.types.some((part) => couldIndexConstructor(tsInstance, part))
    }

    return type?.kind !== tsInstance.SyntaxKind.NumberKeyword && type?.kind !== tsInstance.SyntaxKind.SymbolKeyword
}

function hasConstructorIndex(tsInstance: TypeScript, members: readonly ts.Node[]): boolean {
    return members.some((member) => tsInstance.isIndexSignatureDeclaration(member) &&
        !hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword) &&
        couldIndexConstructor(tsInstance, member.parameters[0]?.type))
}

function isConstructorProperty(tsInstance: TypeScript, name: ts.PropertyName): boolean {
    return tsInstance.isComputedPropertyName(name)
        ? tsInstance.isStringLiteralLike(name.expression) && name.expression.text === "constructor"
        : propertyNameText(tsInstance, name) === "constructor"
}

// Unlike Object's implicit constructor property, an explicit member would be
// required to satisfy a string index signature. Preserve that index contract.
export function canDeclareMixinConstructor(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    facts: SourceFileFacts,
    constructorIndex?: ConstructorIndex
): boolean {
    return !hasConstructorIndex(tsInstance, declaration.members) && !declaration.members.some((member) =>
        member.name !== undefined && isConstructorProperty(tsInstance, member.name) &&
        !hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword)) &&
        constructorIndex?.hasIndexedHeritage(sourceFile.fileName, declaration) !== true &&
        !localHeritageHasConstructorIndex(
            tsInstance,
            sourceFile,
            declaration.heritageClauses?.flatMap((clause) => [ ...clause.types ]) ?? [],
            facts
        )
}

// Per file: whether the local class a heritage NAME resolves to reaches an index signature
// that could cover "constructor" — through its own members, the mixins it implements or its
// extends chain. Memoized per name: every mixin and consumer of a file asks about the same
// dependency closure, and walking that closure afresh for each class made the check
// quadratic in the graph. A cycle (only possible in already-diagnosed code) reads the
// in-progress entry as "no index".
const localConstructorIndexByName = new WeakMap<SourceFileFacts, Map<string, boolean>>()

function localHeritageHasConstructorIndex(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    heritage: readonly ts.ExpressionWithTypeArguments[],
    facts: SourceFileFacts
): boolean {
    let cache = localConstructorIndexByName.get(facts)

    if (cache === undefined) {
        cache = new Map()
        localConstructorIndexByName.set(facts, cache)
    }

    const memo   = cache
    const byName = (name: string, resolve: () => ClassFacts | undefined): boolean => {
        const cached = memo.get(name)

        if (cached !== undefined) {
            return cached
        }

        memo.set(name, false)

        const local  = resolve()
        const result = local !== undefined && (
            hasConstructorIndex(tsInstance, local.indexSignatures) ||
            local.implementsIdentifierNames.some((implemented) => byName(implemented, () => facts.classesByName.get(implemented))) ||
            (local.extendsType !== undefined && byType(local.extendsType))
        )

        memo.set(name, result)

        return result
    }
    const byType = (type: ts.ExpressionWithTypeArguments): boolean => {
        const expression = type.expression

        if (tsInstance.isIdentifier(expression)) {
            return byName(expression.text, () => facts.classesByName.get(expression.text))
        }

        const dotted = dottedExpressionText(tsInstance, expression)

        return dotted !== undefined && byName(dotted, () => qualifiedLocalClassFacts(tsInstance, sourceFile, expression, facts))
    }

    return heritage.some(byType)
}

export function mixinConstructorSignature(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    classType: ts.TypeNode
): ts.PropertySignature {
    const factory = tsInstance.factory

    return preserveTextRange(
        tsInstance,
        factory.createPropertySignature(
            [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
            constructorPropertyName(tsInstance),
            undefined,
            constructorType(tsInstance, classType)
        ),
        generatedTextRange(sourceFile, declaration.members.end)
    )
}

export function addMixinConstructorMember(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    members: ts.NodeArray<ts.ClassElement>,
    className: string
): ts.NodeArray<ts.ClassElement> {
    const factory = tsInstance.factory
    const member  = factory.createPropertyDeclaration(
        [ factory.createToken(tsInstance.SyntaxKind.DeclareKeyword), factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
        constructorPropertyName(tsInstance),
        undefined,
        constructorType(tsInstance, factory.createTypeQueryNode(factory.createIdentifier(className))),
        undefined
    )

    // The parser sets this flag on declared fields. The TS2612 check reads it directly.
    const nodeFlags = tsInstance.NodeFlags as typeof ts.NodeFlags & { Ambient: ts.NodeFlags }
    ;(member as { flags: ts.NodeFlags }).flags |= nodeFlags.Ambient

    collapseSubtreeTextRange(tsInstance, member, generatedTextRange(sourceFile, declaration.members.end))

    return preserveTextRange(tsInstance, factory.createNodeArray([ ...members, member ]), members)
}

// A generated heritage interface re-declares the slot when multiple mixin instance
// types contribute it. The factual class inherits the statics of all of those layers.
export function mergedMixinConstructorSignatures(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    heritage: ts.ExpressionWithTypeArguments[],
    facts: SourceFileFacts,
    indexedHeritage: boolean
): ts.PropertySignature[] {
    if (heritage.length < 2 || indexedHeritage || localHeritageHasConstructorIndex(tsInstance, sourceFile, heritage, facts)) {
        return []
    }

    const factory = tsInstance.factory
    const types   = heritage.map((type) => factory.createIndexedAccessTypeNode(
        heritageTypeToTypeReference(tsInstance, cloneExpressionWithTypeArguments(tsInstance, type)),
        factory.createLiteralTypeNode(factory.createStringLiteral("constructor"))
    ))

    return [ factory.createPropertySignature(
        [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
        constructorPropertyName(tsInstance),
        undefined,
        factory.createIntersectionTypeNode(types)
    ) ]
}
