import type * as ts from "typescript"

import { collapseSubtreeTextRange, preserveTextRange } from "./text-range.js"
import type { TypeScript } from "./util.js"

// A source-view DIAGNOSTIC CARRIER: one generated statement holding type-level checks that
// cannot live in the consumer's position-preserved heritage (identifier-bearing type nodes
// there would be found by navigation) —
//
//     void (undefined as unknown as
//         <Check0 extends never = <check 0>, Check1 extends never = <check 1>>() => [ Check0, Check1 ])
//
// Each `<check>` evaluates to `never` (pass) or to a message literal; a type parameter's
// DEFAULT is checked against its constraint eagerly, wherever the parameter is declared, so
// a failing check raises TS2344 quoting the message.
//
// The shape is load-bearing in every part:
//   - an EXPRESSION statement, not a declaration: it declares no local (a named carrier is
//     a TS6196 "declared but never used" under `noUnusedLocals`) and declaration emit never
//     visits it (a synthetic top-level DECLARATION has no parse-tree node, and
//     `isDeclarationAndNotVisible` crashes on it under `declaration: true` — invariant #9);
//   - every type parameter is referenced by the return type (no TS6133 under
//     `noUnusedParameters`);
//   - the WHOLE subtree is collapsed onto one character, the consumer's closing brace.
//     A check positioned anywhere else — on the heritage it reports about — sits outside its
//     own statement's range: statement-range normalization then stretches the statement over
//     the class, and a token scan (`getChildren`) of a parent whose child lies outside it
//     walks the class text in between and fails on the first identifier (invariant #5). The
//     brace is a real, non-trivia character: the checker's error span starts with
//     `skipTrivia`, which overshoots a node anchored on whitespace (TS #20809 assertion);
//   - so the diagnostic is BORN on the brace and moved by `relocateCarrierDiagnostics` at
//     the diagnostics seam onto the span it belongs to — the same seam that relocates a
//     generated `$base` name's diagnostics (`generated-base-diagnostics.ts`).
//
// *Superseded (kept for context):* the carrier used to be a type alias
// (`type __C$memberCollision<Check extends never = …> = Check`) with its check re-pinned
// onto the heritage. It was only ever emitted for the rare §7.27 instance overlap, which is
// how all three failures above went unnoticed on VALID code — a false TS6196, a compiler
// crash under `declaration: true` that leaves the editor showing no errors at all, and a
// stranded identifier in the stretched statement — until the static collision check started
// using a carrier for ordinary consumers.

export type CarrierCheck = {
    // The conditional type: `never` on pass, the message literal on failure.
    type    : ts.TypeNode,
    // The literal the failing check quotes — what identifies the check among its siblings.
    message : string,
    // Where the diagnostic belongs: a span of the consumer's heritage.
    pin     : ts.TextRange
}

type RegisteredCheck = { message: string, pin: { pos: number, end: number } }

// The carrier statement IS the node the source-view program binds (source view is never
// reprinted), so the seam can recover its checks by identity.
const checksByCarrier = new WeakMap<ts.Node, readonly RegisteredCheck[]>()

export function createDiagnosticCarrierStatement(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    checks: readonly CarrierCheck[]
): ts.Statement {
    const factory   = tsInstance.factory
    const checkName = (index: number): string => `Check${index}`
    const statement = factory.createExpressionStatement(factory.createVoidExpression(
        factory.createParenthesizedExpression(factory.createAsExpression(
            factory.createAsExpression(
                factory.createIdentifier("undefined"),
                factory.createKeywordTypeNode(tsInstance.SyntaxKind.UnknownKeyword)
            ),
            factory.createFunctionTypeNode(
                checks.map((check, index) => factory.createTypeParameterDeclaration(
                    undefined,
                    checkName(index),
                    factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword),
                    check.type
                )),
                [],
                factory.createTupleTypeNode(checks.map((_check, index) =>
                    factory.createTypeReferenceNode(checkName(index), undefined)))
            )
        ))
    ))
    const anchor    = carrierAnchor(sourceFile, declaration)

    preserveTextRange(tsInstance, statement, anchor)
    collapseSubtreeTextRange(tsInstance, statement, anchor)

    checksByCarrier.set(statement, checks.map((check) => ({
        message : check.message,
        pin     : { pos: check.pin.pos, end: check.pin.end }
    })))

    return statement
}

// The last character of the class that cannot start trivia — its closing brace on complete
// code. A class still being typed may end in whitespace or a comment opener; stepping back
// over those keeps the anchor on a character `skipTrivia` leaves alone.
function carrierAnchor(sourceFile: ts.SourceFile, declaration: ts.ClassDeclaration): ts.TextRange {
    const text = sourceFile.text
    let   pos  = Math.min(Math.max(declaration.end - 1, 0), Math.max(text.length - 1, 0))

    while (pos > 0 && /[\s/]/.test(text[pos] ?? "")) {
        pos--
    }

    return { pos, end: pos + 1 }
}

type TypeScriptWithSkipTrivia = TypeScript & {
    skipTrivia(text: string, pos: number): number
}

type CarrierEntry = { statement: ts.Statement, checks: readonly RegisteredCheck[] }

const carriersByFile = new WeakMap<ts.SourceFile, readonly CarrierEntry[]>()

function carriersOf(tsInstance: TypeScript, file: ts.SourceFile): readonly CarrierEntry[] {
    const cached = carriersByFile.get(file)

    if (cached !== undefined) {
        return cached
    }

    const carriers: CarrierEntry[] = []

    const visitList = (statements: readonly ts.Statement[]): void => {
        for (const statement of statements) {
            const checks = checksByCarrier.get(statement)

            if (checks !== undefined) {
                carriers.push({ statement, checks })
            } else {
                visitNested(statement)
            }
        }
    }
    const visitNested = (node: ts.Node): void => {
        tsInstance.forEachChild(node, (child) => {
            if (
                tsInstance.isBlock(child) || tsInstance.isModuleBlock(child) ||
                tsInstance.isCaseClause(child) || tsInstance.isDefaultClause(child)
            ) {
                visitList(child.statements)
            } else {
                visitNested(child)
            }
        })
    }

    visitList(file.statements)
    carriersByFile.set(file, carriers)

    return carriers
}

// TS2344 "Type '…' does not satisfy the constraint 'never'" — the only diagnostic a carrier
// check produces.
const constraintNotSatisfiedCode = 2344
// The checker truncates a long literal in the message; the head of ours — the kind of
// collision, the consumer and the layers involved — is always printed in full.
const messageHeadLength = 96

// Moves a diagnostic born on a carrier onto the heritage span its check belongs to. A
// carrier is found by POSITION (the diagnostic sits on the carrier's one-character anchor)
// and its check by the MESSAGE the diagnostic quotes: every check of a carrier shares the
// anchor, so the position alone cannot tell them apart. Runs in the checked file's own
// coordinates, before the emit position remap (carriers exist in source view only).
export function relocateCarrierDiagnostics<Diagnostic extends ts.Diagnostic>(
    tsInstance: TypeScript,
    diagnostics: readonly Diagnostic[]
): Diagnostic[] {
    return diagnostics.map((diagnostic) => {
        const file = diagnostic.file

        if (file === undefined || diagnostic.code !== constraintNotSatisfiedCode || diagnostic.start === undefined) {
            return diagnostic
        }

        const start    = diagnostic.start
        const carriers = carriersOf(tsInstance, file).filter(({ statement }) => {
            return statement.pos <= start && start <= statement.end
        })

        if (carriers.length === 0) {
            return diagnostic
        }

        const text = tsInstance.flattenDiagnosticMessageText(diagnostic.messageText, "\n")

        for (const { checks } of carriers) {
            const check = checks.find(({ message }) => text.includes(message.slice(0, messageHeadLength)))

            if (check !== undefined) {
                // The span the checker itself would compute for a node occupying the pin.
                const pinStart = (tsInstance as TypeScriptWithSkipTrivia).skipTrivia(file.text, check.pin.pos)

                return { ...diagnostic, start: pinStart, length: Math.max(check.pin.end - pinStart, 0) }
            }
        }

        return diagnostic
    })
}
