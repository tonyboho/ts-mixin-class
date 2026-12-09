import ts from "typescript"

import { positionToLineOffset } from "../tsserver-util.js"
import type { CorpusFile } from "./corpus.js"

// Every identifier occurrence in a corpus file, with the 1-based line/offset the
// language server expects and the exact identifier span — so a quickinfo / rename
// request can be aimed at a real symbol and the response span can be checked to
// land exactly on it.

export type LineOffset = {
    line   : number,
    offset : number
}

export type SymbolSite = {
    fileName            : string,
    name                : string,
    // Position to aim the request at (the first character of the identifier).
    query               : LineOffset,
    // The exact identifier span, for "highlight is exactly on the symbol" checks.
    start               : LineOffset,
    end                 : LineOffset,
    // True when the identifier sits inside a class heritage clause (the base name
    // or a type argument of an `extends`/`implements` clause). Most of these resolve
    // since the navigable-base fast path; the residual gap is `implements` mixin
    // references — see `inClassExtends`.
    inHeritageClause    : boolean,
    // True when the identifier sits in the EXTENDS clause of ANY class — consumers,
    // plain classes and `@mixin` classes alike (the navigable-base fast path covers
    // a well-typed mixin's own required-base heritage too). These positions must
    // resolve — an empty references result there is a regression.
    inClassExtends      : boolean,
    // True when the identifier is the member name of a property access (`obj.member`).
    // An access to a non-existent member has no symbol, so it legitimately returns
    // empty references (e.g. a deliberate negative-test `obj.noSuchStatic`).
    isMemberName        : boolean,
    // The parser represents the receiver keyword in `typeof this` / `typeof this.x` as an
    // Identifier. Native TS returns no references for a bare `typeof this`; for `typeof this.x`
    // inside a class it resolves the receiver to the class itself and returns the CLASS's
    // references — without the keyword site. `typeQueryThisClass` names that class.
    isTypeQueryThis     : boolean,
    typeQueryThisClass? : string,
    staticThisStarts?   : ReadonlySet<number>
}

export function collectIdentifierSites(file: CorpusFile): SymbolSite[] {
    const sourceFile          = ts.createSourceFile(file.fileName, file.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const sites: SymbolSite[] = []

    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text.length > 0) {
            const start = positionToLineOffset(file.text, node.getStart(sourceFile))
            const end   = positionToLineOffset(file.text, node.getEnd())

            sites.push({
                fileName         : file.fileName,
                name             : node.text,
                query            : start,
                start,
                end,
                inHeritageClause : ts.findAncestor(node, (ancestor) => ts.isHeritageClause(ancestor)) !== undefined,
                inClassExtends   : isInClassExtendsClause(node),
                isMemberName     : ts.isPropertyAccessExpression(node.parent) && node.parent.name === node,
                ...typeQueryThisFacts(node),
                staticThisStarts : ts.isClassLike(node.parent) && node.parent.name === node
                    ? classStaticThisStarts(node.parent, sourceFile)
                    : undefined
            })
        }

        ts.forEachChild(node, visit)
    }

    visit(sourceFile)

    return sites
}

function typeQueryThisFacts(node: ts.Identifier): { isTypeQueryThis: boolean, typeQueryThisClass?: string } {
    if (node.text !== "this") {
        return { isTypeQueryThis: false }
    }

    let entity: ts.EntityName = node

    while (ts.isQualifiedName(entity.parent) && entity.parent.left === entity) {
        entity = entity.parent
    }

    if (!ts.isTypeQueryNode(entity.parent) || entity.parent.exprName !== entity) {
        return { isTypeQueryThis: false }
    }

    return { isTypeQueryThis: true, typeQueryThisClass: ts.findAncestor(node, ts.isClassLike)?.name?.text }
}

// Native Find All References on a class declaration includes the literal `this` tokens in
// its static method/accessor bodies. TypeScript stops that search at nested functions and
// classes (addClassStaticThisReferences). Index exact source positions for that class only.
function classStaticThisStarts(declaration: ts.ClassLikeDeclaration, file: ts.SourceFile): Set<number> {
    const starts = new Set<number>()
    const visit  = (node: ts.Node): void => {
        if (node.kind === ts.SyntaxKind.ThisKeyword) {
            starts.add(node.getStart(file))
        } else if (!ts.isFunctionLike(node) && !ts.isClassLike(node)) {
            ts.forEachChild(node, visit)
        }
    }

    for (const member of declaration.members) {
        if ((ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
            member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) && member.body
        ) {
            ts.forEachChild(member.body, visit)
        }
    }

    return starts
}

function isInClassExtendsClause(node: ts.Node): boolean {
    const clause = ts.findAncestor(node, (ancestor) => ts.isHeritageClause(ancestor))

    return clause !== undefined &&
        clause.token === ts.SyntaxKind.ExtendsKeyword &&
        ts.isClassDeclaration(clause.parent)
}

export function sameLineOffset(left: LineOffset, right: LineOffset): boolean {
    return left.line === right.line && left.offset === right.offset
}
