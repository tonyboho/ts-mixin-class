import type * as ts from "typescript"

import type { TypeScript } from "./util.js"

type GeneratedAlias = { alias: ts.TypeAliasDeclaration, owner: ts.ClassDeclaration }

const generatedAliases = new WeakMap<ts.SourceFile, GeneratedAlias[]>()

export function generatedConfigAliasOwner(
    tsInstance: TypeScript,
    alias: ts.TypeAliasDeclaration
): ts.ClassDeclaration | undefined {
    const original = tsInstance.getOriginalNode(alias)

    return tsInstance.isClassDeclaration(original) ? original : undefined
}

// Both the emit reparse and the source-view tail reparse discard `.original`. Keep
// the owners of their top-level config companions so a user alias is never filtered.
export function recordGeneratedConfigAliasOrigins(
    tsInstance: TypeScript,
    checkedFile: ts.SourceFile,
    beforeReparse: readonly ts.Statement[],
    afterReparse: readonly ts.Statement[]
): void {
    const owners = new Map<string, ts.ClassDeclaration>()

    for (const statement of beforeReparse) {
        if (tsInstance.isTypeAliasDeclaration(statement)) {
            const owner = generatedConfigAliasOwner(tsInstance, statement)

            if (owner !== undefined) {
                owners.set(statement.name.text, owner)
            }
        }
    }

    if (owners.size === 0) {
        return
    }

    const entries: GeneratedAlias[] = []

    for (const alias of afterReparse) {
        if (tsInstance.isTypeAliasDeclaration(alias)) {
            const owner = owners.get(alias.name.text)

            if (owner !== undefined) {
                entries.push({ alias, owner })
            }
        }
    }

    generatedAliases.set(checkedFile, entries)
}

function containsPosition(node: ts.Node, position: number): boolean {
    return node.pos <= position && position < node.end
}

function isConfigKeyReference(tsInstance: TypeScript, node: ts.Node, position: number): boolean {
    if (!containsPosition(node, position)) {
        return false
    }

    if (tsInstance.isTypeQueryNode(node)) {
        return containsPosition(node.exprName, position)
    }

    if (tsInstance.isComputedPropertyName(node)) {
        return containsPosition(node.expression, position)
    }

    return tsInstance.forEachChild(node, (child) => isConfigKeyReference(tsInstance, child, position) || undefined) === true
}

// A missing computed name is checked on the original member and again in generated
// `typeof key` unions or `[key]` members. Drop an alias diagnostic only when the same
// error is already reported on the owner's real computed member in this batch.
export function removeDuplicateConfigKeyDiagnostics(
    tsInstance: TypeScript,
    checked: readonly ts.Diagnostic[],
    mapped: ts.Diagnostic[]
): ts.Diagnostic[] {
    return mapped.filter((_, index) => {
        const { code, file, start, messageText } = checked[index]

        if ((code !== 2304 && code !== 2552) || file === undefined || start === undefined) {
            return true
        }

        const origin = generatedAliases.get(file)?.find(({ alias }) => isConfigKeyReference(tsInstance, alias.type, start))

        return origin === undefined || !mapped.some((diagnostic, sourceIndex) => {
            const sourceFile  = diagnostic.file
            const sourceStart = diagnostic.start

            if (sourceIndex === index || sourceFile?.fileName !== file.fileName || sourceStart === undefined ||
                diagnostic.code !== code || diagnostic.messageText !== messageText) {
                return false
            }

            return origin.owner.members.some(({ name }) => name !== undefined &&
                tsInstance.isComputedPropertyName(name) && containsPosition(name.expression, sourceStart))
        })
    })
}
