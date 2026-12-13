import type * as ts from "typescript"
import { constructionBrandParameterName } from "./construction-brand.js"
import {
    isPackageBaseExpression,
    qualifiedConstructionChainExit,
    type QualifiedBaseChainExit
} from "./construction-chain.js"
import { buildImportedNameMap } from "./import-map.js"
import {
    type ImportMap,
    importedBindingRegistryKey,
    accumulateRegisteredMixinConfig,
    registeredMixinInventoryComplete,
    defaultTransformOptions,
    registryKey,
    uniqueConfigProperties,
    type ConfigProperty,
    type ConstructionBaseRegistry,
    type MixinRegistry,
    type RegisteredMixin,
    type TransformOptions
} from "./model.js"
import { hasInstanceAccessor, normalizePath, shouldSkipFileName } from "./util.js"
import { exportedConfigAliasAvailable, exportedConfigAliasEligible } from "./construction-config.js"
import { collectDeclarationFileConstructionBases, collectDeclarationFileMixinCandidates, type DeclarationMetaResolution } from "./registry-declaration-file.js"
import { getSourceFileFacts, type ClassFacts, type SourceFileFacts } from "./source-file-facts.js"
import type { TypeScript } from "./util.js"

const registryCandidateCache = new WeakMap<ts.SourceFile, Map<string, Candidate[]>>()

export function buildMixinRegistry(
    tsInstance: TypeScript,
    program: ts.Program,
    options: Partial<TransformOptions> = {},
    resolveModuleFileName?: (specifier: string, containingFile: string) => string | undefined
): MixinRegistry {
    const resolvedOptions = {
        ...defaultTransformOptions,
        ...options
    }

    const candidates: Candidate[] = []

    for (const sourceFile of program.getSourceFiles()) {
        if (shouldSkipRegistrySourceFile(sourceFile)) {
            continue
        }

        candidates.push(...cachedSourceFileMixinCandidates(tsInstance, sourceFile, resolvedOptions, { program, resolveModuleFileName }))
    }

    const registry: MixinRegistry = new Map()

    // Per-file import maps, filtered to the names the registry resolves: every dependency
    // name, plus a tracked required base (its ORIGIN is its import binding).
    const importMaps            = new Map<string, ImportMap>()
    const dependencyNamesByFile = new Map<string, Set<string>>()

    for (const candidate of candidates) {
        const names = dependencyNamesByFile.get(candidate.sourceFile.fileName) ?? new Set<string>()

        for (const dependencyName of candidate.dependencyNames) {
            names.add(dependencyName)
        }

        if (tracksRequiredBaseOrigin(candidate)) {
            names.add(candidate.requiredBaseName)
        }

        dependencyNamesByFile.set(candidate.sourceFile.fileName, names)
    }

    const importMapOf = (sourceFile: ts.SourceFile): ImportMap => {
        let importMap = importMaps.get(sourceFile.fileName)

        if (importMap === undefined) {
            importMap = buildImportedNameMap(
                tsInstance,
                sourceFile,
                resolveModuleFileName,
                getSourceFileFacts(tsInstance, sourceFile, resolvedOptions),
                dependencyNamesByFile.get(sourceFile.fileName)
            )
            importMaps.set(sourceFile.fileName, importMap)
        }

        return importMap
    }

    for (const candidate of candidates) {
        registry.set(registryKey(candidate.sourceFile.fileName, candidate.name), {
            fileName                  : candidate.sourceFile.fileName,
            name                      : candidate.name,
            defaultExport             : candidate.defaultExport,
            dependencies              : [],
            requiredBaseName          : candidate.requiredBaseName,
            requiredBaseIsPackageBase : candidate.requiredBaseIsPackageBase,
            // Set at CREATION, before the barrel pass below clones entries.
            requiredBaseOrigin        : tracksRequiredBaseOrigin(candidate)
                ? requiredBaseOrigin(tsInstance, candidate, importMapOf(candidate.sourceFile), resolvedOptions)
                : undefined,
            constructionEnabled     : candidate.constructionEnabled,
            staticNames             : candidate.staticNames,
            hasInstanceAccessor     : candidate.hasInstanceAccessor,
            configProperties        : candidate.configProperties,
            configRequiresArgument  : candidate.configRequiresArgument,
            configAliasAvailable    : candidate.configAliasAvailable,
            generic                 : candidate.generic,
            configInventoryComplete : candidate.configInventoryComplete,
            configMetaAvailable     : candidate.configMetaAvailable
        })

        if (candidate.defaultExport) {
            registry.set(registryKey(candidate.sourceFile.fileName, "default"), registry.get(
                registryKey(candidate.sourceFile.fileName, candidate.name)
            )!)
        }
    }

    // Register re-export aliases so a mixin imported through a barrel resolves: each
    // `export ... from "<module>"` (named, aliased, `export *`, default passthrough,
    // nested) makes the mixin reachable under `registryKey(barrelFile, exportedName)`,
    // pointing at its declaring file's entry. Done before dependency resolution so a
    // mixin DEPENDENCY imported via a barrel resolves too. A barrel that provably
    // forwards the `<Name>Config` alias gets a CLONE flagged `configAliasReExported`
    // (meta availability trimmed to what it forwards), so the alias route may import
    // from the barrel's own specifier; otherwise the shared entry keeps the fact route.
    addReExportAliasKeys(tsInstance, program, registry, barrelForwardingClone)

    // Registry keys a (possibly QUALIFIED) dependency name may resolve to, in priority
    // order: the same file, the named import binding, or — for a dotted `lib.Logger` —
    // the namespace-import member. The first key the registry actually has wins.
    const dependencyCandidateKeys = (
        fileName: string,
        dependencyName: string,
        importMap: ImportMap
    ): string[] => {
        const importedKey = importedBindingRegistryKey(dependencyName, importMap)

        if (dependencyName.includes(".")) {
            return importedKey === undefined ? [] : [ importedKey ]
        }

        const keys = [ registryKey(fileName, dependencyName) ]

        if (importedKey !== undefined) {
            keys.push(importedKey)
        }

        return keys
    }

    for (const candidate of candidates) {
        const fileName = candidate.sourceFile.fileName
        const entry    = registry.get(registryKey(fileName, candidate.name))

        if (entry === undefined) {
            continue
        }

        const importMap = importMapOf(candidate.sourceFile)

        for (const dependencyName of candidate.dependencyNames) {
            const dependency = dependencyCandidateKeys(fileName, dependencyName, importMap)
                .map((key) => registry.get(key))
                .find((entry) => entry !== undefined)

            if (dependency !== undefined) {
                // A barrel is another route to the same runtime class in the C3 graph.
                entry.dependencies.push(registryKey(dependency.fileName, dependency.name))
                continue
            }

            // Only the heritage entry the marker names is the base. Another non-mixin name is
            // an `implements` contract, which emits before 0.0.20 published in the same
            // `interface … extends` list (the base-less mixin's contract used to be taken for
            // its base, failing every consumer with TS2693).
            if (candidate.declarationHeritage && entry.requiredBaseName === undefined &&
                dependencyName === candidate.markerBaseName) {
                entry.requiredBaseName = dependencyName
            }
        }
    }

    // A `.d.ts` mixin's required base is only discovered in the loop above (the heritage
    // entry its marker names) — AFTER the barrel pass cloned the entry for a
    // barrel that forwards its config alias. The clone shares `dependencies` by reference
    // but copied `requiredBaseName` while it was still undefined: a consumer importing the
    // mixin through such a barrel saw NO required base at all. Carry the discovery over.
    for (const entry of registry.values()) {
        if (entry.configAliasReExported === true) {
            const declaring = registry.get(registryKey(entry.fileName, entry.name))

            if (declaring !== undefined && declaring !== entry) {
                entry.requiredBaseName = declaring.requiredBaseName
            }
        }
    }

    return registry
}

// A SOURCE-FILE mixin with a non-package required base named by a plain identifier: the
// base may be an import of the mixin's file, declared in a third module.
function tracksRequiredBaseOrigin(
    candidate: Candidate
): candidate is Candidate & { requiredBaseName: string } {
    return candidate.requiredBaseName !== undefined &&
        !candidate.requiredBaseIsPackageBase &&
        !candidate.declarationHeritage
}

// Where the mixin's file imports its required base from — see
// `RegisteredMixin.requiredBaseOrigin`. Undefined when the base is not an import of the
// file (declared locally: the mixin's own module is the right place to look), is reached
// through a namespace binding, or lives in a declaration file reached by a RELATIVE path
// (not spellable from another file by recomputing the path — the published specifier,
// extension and all, is unknown).
function requiredBaseOrigin(
    tsInstance: TypeScript,
    candidate: Candidate & { requiredBaseName: string },
    importMap: ImportMap,
    options: TransformOptions
): RegisteredMixin["requiredBaseOrigin"] {
    const binding = importMap.get(candidate.requiredBaseName)

    if (binding === undefined || binding.namespace === true) {
        return undefined
    }

    const specifier = getSourceFileFacts(tsInstance, candidate.sourceFile, options).imports
        .find((importFacts) => importFacts.localNames.includes(candidate.requiredBaseName))
        ?.specifier

    if (specifier === undefined) {
        return undefined
    }

    if (specifier.startsWith(".") && /\.d\.[cm]?ts$/.test(binding.resolvedFileName)) {
        return undefined
    }

    return {
        fileName     : binding.resolvedFileName,
        exportedName : binding.importedName,
        specifier
    }
}

// Walks every module's `export ... from` re-exports and, for each re-exported symbol the
// map already registers under its DECLARING file, adds an alias key
// `registryKey(reExportingFile, exportedName) -> entry`. Uses the type-checker
// (original-program symbols) to follow alias chains — so named, aliased (`as`),
// `export *`, default-passthrough, and nested barrels all resolve uniformly. The match
// is by declaring file + symbol name, not by class declaration: a `.d.ts` mixin
// declares as an interface + const pair, and the registry lookup is the filter anyway.
// Serves both class registries (mixins AND construction bases — the map only needs
// `registryKey`-shaped keys) and the construction-base CANDIDATE map. The checker is
// fetched lazily and only files that actually re-export are inspected, so a project of
// direct imports pays effectively nothing.
//
// `barrelAliasEntry`, when given, decides the VALUE stored under the alias key from the
// declaring entry and what the barrel provably forwards besides the class — the config
// alias / meta companions (see `reExportForwardsName`). The final registries clone the
// entry with `configAliasReExported` there; the candidate map shares the entry as is.
function addReExportAliasKeys<Entry>(
    tsInstance: TypeScript,
    program: ts.Program,
    registry: Map<string, Entry>,
    barrelAliasEntry?: (entry: Entry, forwards: { config: boolean, meta: boolean }) => Entry
): void {
    let checker: ts.TypeChecker | undefined

    for (const sourceFile of program.getSourceFiles()) {
        const hasReExport = sourceFile.statements.some((statement) =>
            tsInstance.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined)

        if (!hasReExport) {
            continue
        }

        // eslint-disable-next-line align-assignments/align-assignments
        checker ??= program.getTypeChecker()

        const moduleSymbol = checker.getSymbolAtLocation(sourceFile)

        if (moduleSymbol === undefined) {
            continue
        }

        for (const exported of checker.getExportsOfModule(moduleSymbol)) {
            // A named/aliased/default re-export is an alias symbol (follow it); a `export *`
            // re-export surfaces the ORIGINAL symbol directly (not an alias), so resolve the
            // alias only when there is one.
            const target = (exported.flags & tsInstance.SymbolFlags.Alias) === 0
                ? exported
                : checker.getAliasedSymbol(exported)

            for (const declaration of target.declarations ?? []) {
                const declaringFileName = declaration.getSourceFile().fileName

                // Only a symbol declared in ANOTHER file is a re-export; a locally-declared
                // export is already registered under its own key.
                if (declaringFileName === sourceFile.fileName) {
                    continue
                }

                const entry = registry.get(registryKey(declaringFileName, target.name))

                if (entry === undefined) {
                    continue
                }

                const aliasKey = registryKey(sourceFile.fileName, exported.name)

                if (!registry.has(aliasKey)) {
                    registry.set(aliasKey, barrelAliasEntry === undefined ? entry : barrelAliasEntry(entry, {
                        config : reExportForwardsName(tsInstance, checker, sourceFile, `${target.name}Config`, declaringFileName, new Set()),
                        meta   : reExportForwardsName(tsInstance, checker, sourceFile, `${target.name}ConfigMeta`, declaringFileName, new Set())
                    }))
                }

                break
            }
        }
    }
}

// The alias-key VALUE for the final registries: a barrel that provably forwards the
// declaring `<Name>Config` alias yields a CLONE routed through the barrel (see
// `configAliasReExported` in model.ts), any other barrel shares the declaring entry —
// its fileName mismatch keeps the alias-route gates on the fact route.
function barrelForwardingClone<Entry extends {
    configAliasAvailable?  : boolean,
    configMetaAvailable?   : boolean,
    configAliasReExported? : boolean
}>(entry: Entry, forwards: { config: boolean, meta: boolean }): Entry {
    return forwards.config && entry.configAliasAvailable === true
        ? {
            ...entry,
            configAliasReExported : true,
            configMetaAvailable   : entry.configMetaAvailable === true && forwards.meta
        }
        : entry
}

// Whether `barrel` makes `name` importable by re-export alone: a full `export *` chain
// down to the declaring module, or explicit un-renamed `export { name } from` listings
// along the way. SYNTACTIC on purpose: a generated `<Name>Config` does not exist in the
// original program (it appears when the declaring file transforms), so the checker
// cannot resolve it — but an `export *` forwards whatever the declaring module exports
// once the transform has run. Whether the declaring module actually EXPORTS the name is
// the caller's judgement (`configAliasAvailable` / `configMetaAvailable`).
function reExportForwardsName(
    tsInstance: TypeScript,
    checker: ts.TypeChecker,
    barrel: ts.SourceFile,
    name: string,
    declaringFileName: string,
    seen: Set<string>
): boolean {
    if (seen.has(barrel.fileName)) {
        return false
    }

    seen.add(barrel.fileName)

    for (const statement of barrel.statements) {
        if (!tsInstance.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) {
            continue
        }

        // `export * as ns from` wraps the exports in a namespace — `name` is not
        // importable bare through it.
        if (statement.exportClause !== undefined && tsInstance.isNamespaceExport(statement.exportClause)) {
            continue
        }

        // A NAMED clause forwards only what it lists, and only UN-RENAMED (the generated
        // import spells the declaring `<Name>Config` name).
        if (statement.exportClause !== undefined &&
            !statement.exportClause.elements.some((element) =>
                element.name.text === name && (element.propertyName?.text ?? element.name.text) === name)
        ) {
            continue
        }

        const targetSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier)
        const targetFile   = targetSymbol?.declarations?.find((declaration) => tsInstance.isSourceFile(declaration))

        if (targetFile === undefined || !tsInstance.isSourceFile(targetFile)) {
            continue
        }

        if (normalizePath(targetFile.fileName) === normalizePath(declaringFileName) ||
            reExportForwardsName(tsInstance, checker, targetFile, name, declaringFileName, seen)
        ) {
            return true
        }
    }

    return false
}

export type Candidate = {
    sourceFile                : ts.SourceFile,
    name                      : string,
    dependencyNames           : string[],
    requiredBaseName          : string | undefined,
    requiredBaseIsPackageBase : boolean,
    // `.d.ts` mixins only — see `RegisteredMixin.constructionEnabled`.
    constructionEnabled?      : boolean,
    // Source-file mixins only — see `RegisteredMixin.staticNames`.
    staticNames?              : string[],
    // See `RegisteredMixin.hasInstanceAccessor`.
    hasInstanceAccessor?      : boolean,
    configProperties          : ConfigProperty[],
    // `.d.ts` construction mixins only — see `RegisteredMixin.configRequiresArgument`.
    configRequiresArgument?   : boolean,
    declarationHeritage       : boolean,
    // `.d.ts` mixins only: the required base the `RuntimeMixinClass<Base>` marker names, as
    // written in that file. Undefined for a bare marker — the mixin declares no base.
    markerBaseName?           : string,
    defaultExport             : boolean,
    // See `RegisteredMixin.configAliasAvailable` / `.generic` / `.configInventoryComplete`
    // / `.configMetaAvailable`.
    configAliasAvailable?     : boolean,
    generic?                  : boolean,
    configInventoryComplete?  : boolean,
    configMetaAvailable?      : boolean
}

// Program-wide map of ordinary (non-mixin) classes that transitively extend the
// package `Base`. Built once per program so a cross-file `extends`/required-base
// reference can be recognised as a construction base (and its accumulated config
// fields read) without re-analysing the defining file.
export function buildConstructionBaseRegistry(
    tsInstance: TypeScript,
    program: ts.Program,
    options: Partial<TransformOptions> = {},
    resolveModuleFileName?: (specifier: string, containingFile: string) => string | undefined,
    mixinRegistry?: MixinRegistry
): ConstructionBaseRegistry {
    const resolvedOptions = {
        ...defaultTransformOptions,
        ...options
    }

    type ConstructionBaseCandidate = {
        fileName                      : string,
        name                          : string,
        baseName                      : string | undefined,
        extendsPackageBase            : boolean,
        // The accumulated config of a QUALIFIED base (`extends data.Model`) resolved
        // through the file's local namespace index. A qualified chain is resolved right
        // here at collection time (nested classes are never candidates themselves), so
        // its contribution rides on the candidate instead of the `resolve` recursion.
        qualifiedBaseConfigProperties : ConfigProperty[],
        ownConfigProperties           : ConfigProperty[],
        mixinDependencyNames          : string[],
        importMap                     : ImportMap,
        // See `ConstructionBaseEntry.configAliasAvailable` (export/top-level/no-static-new/
        // no-collision computed at collection; construction-enabledness comes from
        // `isBaseDescendant` at resolve time).
        configAliasEligible           : boolean,
        // The class's OWN inventory is provably whole: no index signatures, and any
        // qualified chain's local levels likewise (see `ConstructionBaseEntry
        // .configInventoryComplete`; mixins and the base chain fold in at resolve time).
        ownInventoryComplete          : boolean
    }

    const candidatesByKey                         = new Map<string, ConstructionBaseCandidate>()
    const candidates: ConstructionBaseCandidate[] = []

    // The candidate key a class's base reference resolves to through the file's imports:
    // a plain identifier through its named-import binding, a dotted name (`lib.Model`)
    // through its namespace-import binding (exactly one dot — candidates are top-level
    // classes of their module). Same-file resolution is the caller's concern.

    // The name a class's base reference contributes to import-level resolution: the
    // identifier text, or — for a QUALIFIED base — where its local chain leaves the file
    // (an imported identifier / the dotted namespace-import member; the package `Base`
    // exit needs no name). The exit walk also carries the chain's local config.
    const classBaseResolution = (
        sourceFile: ts.SourceFile,
        classFacts: ClassFacts,
        facts: SourceFileFacts
    ): { baseName: string | undefined, qualifiedExit: QualifiedBaseChainExit | undefined } => {
        const baseExpression = classFacts.extendsType!.expression

        if (tsInstance.isIdentifier(baseExpression)) {
            return { baseName: baseExpression.text, qualifiedExit: undefined }
        }

        // A QUALIFIED base (`extends data.Model`) is resolved right here at collection
        // time (a nested class is never a candidate itself): the local walk
        // (`qualifiedConstructionChainExit`) follows the chain to where it leaves the
        // file — the package `Base` import, or an unresolved reference that becomes the
        // candidate's `baseName` for the ordinary imported-candidate resolution. The
        // chain's LOCAL levels contribute `qualifiedBaseConfigProperties`; the imported
        // tail comes from `resolve`.
        const qualifiedExit = qualifiedConstructionChainExit(
            tsInstance,
            sourceFile,
            classFacts.extendsType!,
            resolvedOptions,
            facts
        )

        return { baseName: qualifiedExit?.unresolvedName, qualifiedExit }
    }

    const collectFileCandidates = (sourceFile: ts.SourceFile): void => {
        const facts = getSourceFileFacts(tsInstance, sourceFile, resolvedOptions)
        let importMap: ImportMap | undefined

        for (const classFacts of facts.classes) {
            if (classFacts.name === undefined ||
                classFacts.hasMixinDecorator ||
                classFacts.extendsType === undefined
            ) {
                continue
            }

            // eslint-disable-next-line align-assignments/align-assignments
            importMap ??= buildImportedNameMap(tsInstance, sourceFile, resolveModuleFileName, facts)

            const { baseName, qualifiedExit } = classBaseResolution(sourceFile, classFacts, facts)
            const baseExpression              = classFacts.extendsType.expression

            const candidate: ConstructionBaseCandidate = {
                fileName           : sourceFile.fileName,
                name               : classFacts.name,
                baseName,
                extendsPackageBase : isPackageBaseExpression(tsInstance, baseExpression, resolvedOptions, facts) ||
                    qualifiedExit?.isPackageBase === true,
                qualifiedBaseConfigProperties : qualifiedExit?.configProperties ?? [],
                ownConfigProperties           : classFacts.configProperties,
                mixinDependencyNames          : [
                    ...classFacts.implementsIdentifierNames,
                    ...classFacts.implementsQualifiedNames
                ],
                importMap,
                configAliasEligible  : exportedConfigAliasEligible(tsInstance, sourceFile, classFacts),
                ownInventoryComplete : classFacts.indexSignatures.length === 0 &&
                    (qualifiedExit === undefined || qualifiedExit.inventoryComplete)
            }

            candidates.push(candidate)
            candidatesByKey.set(registryKey(sourceFile.fileName, classFacts.name), candidate)
        }
    }

    // Phase 1: files that mention the package — the cheap text prefilter admits every
    // file that can possibly anchor a chain (the package `Base` import lives in one).
    const packageFreeSourceFiles: ts.SourceFile[] = []

    for (const sourceFile of program.getSourceFiles()) {
        if (shouldSkipRegistrySourceFile(sourceFile) || sourceFile.isDeclarationFile) {
            continue
        }

        if (sourceFile.text.includes(resolvedOptions.packageName)) {
            collectFileCandidates(sourceFile)
        } else {
            packageFreeSourceFiles.push(sourceFile)
        }
    }

    // Phase 2: a construction chain may pass through a PACKAGE-FREE file (one that only
    // imports its base from a sibling module) — its consumers must still be registered
    // or subclassing them from yet another file silently loses construction. Admit, to a
    // fixpoint, every remaining file with a top-level class whose base reference
    // resolves through its imports into an already-collected candidate (files admitted
    // in one round can anchor chains for the next). The raw statement scan keeps the
    // common case cheap: a file with no import or no extending top-level class is
    // dismissed without building facts.
    const chainCandidateFiles = packageFreeSourceFiles.filter((sourceFile) =>
        sourceFile.statements.some((statement) => tsInstance.isImportDeclaration(statement)) &&
        sourceFile.statements.some((statement) =>
            tsInstance.isClassDeclaration(statement) && statement.heritageClauses !== undefined))

    const fileChainsIntoCandidates = (sourceFile: ts.SourceFile): boolean => {
        const facts = getSourceFileFacts(tsInstance, sourceFile, resolvedOptions)
        let importMap: ImportMap | undefined

        for (const classFacts of facts.classes) {
            if (classFacts.name === undefined ||
                classFacts.hasMixinDecorator ||
                classFacts.extendsType === undefined
            ) {
                continue
            }

            const { baseName } = classBaseResolution(sourceFile, classFacts, facts)

            if (baseName === undefined) {
                continue
            }

            // eslint-disable-next-line align-assignments/align-assignments
            importMap ??= buildImportedNameMap(tsInstance, sourceFile, resolveModuleFileName, facts)

            const key = importedBindingRegistryKey(baseName, importMap)

            if (key !== undefined && candidatesByKey.has(key)) {
                return true
            }
        }

        return false
    }

    let pendingChainFiles = chainCandidateFiles

    for (;;) {
        // A chain may pass through a BARREL: the base import resolves to the re-exporting
        // file, so the candidate map needs the barrel alias keys for both the admission
        // test above and the `resolve` recursion below. Refreshed each round (idempotent)
        // — a candidate admitted in one round may reach the next one's file through a
        // barrel of its own.
        addReExportAliasKeys(tsInstance, program, candidatesByKey)

        const keptChainFiles: ts.SourceFile[] = []
        let admittedAnything                  = false

        for (const sourceFile of pendingChainFiles) {
            if (fileChainsIntoCandidates(sourceFile)) {
                collectFileCandidates(sourceFile)
                admittedAnything = true
            } else {
                keptChainFiles.push(sourceFile)
            }
        }

        if (!admittedAnything || keptChainFiles.length === 0) {
            break
        }

        pendingChainFiles = keptChainFiles
    }

    // The last admitting round breaks without a refresh — top up so `resolve` sees
    // aliases for candidates admitted in it.
    addReExportAliasKeys(tsInstance, program, candidatesByKey)

    const resolved = new Map<string, { isBaseDescendant: boolean, configProperties: ConfigProperty[], inventoryComplete: boolean }>()

    const candidateMixinConfig = (candidate: ConstructionBaseCandidate): ConfigProperty[] => {
        if (mixinRegistry === undefined) {
            return []
        }

        return uniqueConfigProperties(candidate.mixinDependencyNames.flatMap((name) => {
            // Same resolution order as the dependency loop above: same file, then the named
            // import binding or a QUALIFIED `lib.Logger` through its namespace import.
            const keys        = name.includes(".") ? [] : [ registryKey(candidate.fileName, name) ]
            const importedKey = importedBindingRegistryKey(name, candidate.importMap)

            if (importedKey !== undefined) {
                keys.push(importedKey)
            }

            const registeredKey = keys.find((key) => mixinRegistry.has(key))

            return registeredKey === undefined
                ? []
                : accumulateRegisteredMixinConfig(registeredKey, mixinRegistry, new Set())
        }))
    }

    // The construction config an ordinary class contributes on its own: its public
    // fields plus those of every mixin it consumes (transitively). Without the mixin
    // half, subclassing an imported construction *consumer* would drop the base's
    // mixin config from the subclass's `.new`. NEAREST-first (the
    // `uniqueConfigProperties` contract): own, then mixins, then the qualified chain.
    const ownPlusMixinConfig = (candidate: ConstructionBaseCandidate): ConfigProperty[] =>
        uniqueConfigProperties([
            ...candidate.ownConfigProperties,
            ...candidateMixinConfig(candidate),
            ...candidate.qualifiedBaseConfigProperties
        ])

    // The completeness half of `ownPlusMixinConfig`: an `implements` name outside the
    // mixin registry is an interface (it contributes no config), so only RESOLVED mixin
    // dependencies are judged. Mirrors `candidateMixinConfig`'s resolution order.
    const ownPlusMixinInventoryComplete = (candidate: ConstructionBaseCandidate): boolean =>
        candidate.ownInventoryComplete &&
        (mixinRegistry === undefined || candidate.mixinDependencyNames.every((name) => {
            const keys        = name.includes(".") ? [] : [ registryKey(candidate.fileName, name) ]
            const importedKey = importedBindingRegistryKey(name, candidate.importMap)

            if (importedKey !== undefined) {
                keys.push(importedKey)
            }

            const registeredKey = keys.find((key) => mixinRegistry.has(key))

            return registeredKey === undefined ||
                registeredMixinInventoryComplete(registeredKey, mixinRegistry, new Set())
        }))

    const resolve = (
        candidate: ConstructionBaseCandidate,
        seen: Set<string>
    ): { isBaseDescendant: boolean, configProperties: ConfigProperty[], inventoryComplete: boolean } => {
        const key    = registryKey(candidate.fileName, candidate.name)
        const cached = resolved.get(key)

        if (cached !== undefined) {
            return cached
        }

        if (seen.has(key)) {
            return {
                isBaseDescendant  : false,
                configProperties  : ownPlusMixinConfig(candidate),
                inventoryComplete : ownPlusMixinInventoryComplete(candidate)
            }
        }

        seen.add(key)

        if (candidate.extendsPackageBase) {
            const result = {
                isBaseDescendant  : true,
                configProperties  : ownPlusMixinConfig(candidate),
                inventoryComplete : ownPlusMixinInventoryComplete(candidate)
            }

            resolved.set(key, result)

            return result
        }

        const baseCandidate = candidate.baseName === undefined
            ? undefined
            : candidatesByKey.get(registryKey(candidate.fileName, candidate.baseName)) ??
                resolveImportedConstructionBaseCandidate(candidate, candidatesByKey)

        if (baseCandidate === undefined) {
            const result = {
                isBaseDescendant  : false,
                configProperties  : ownPlusMixinConfig(candidate),
                inventoryComplete : ownPlusMixinInventoryComplete(candidate)
            }

            resolved.set(key, result)

            return result
        }

        const baseResolved = resolve(baseCandidate, seen)
        const result       = {
            isBaseDescendant  : baseResolved.isBaseDescendant,
            // Own-plus-mixin leads: nearer than the resolved base chain (nearest-first).
            configProperties  : uniqueConfigProperties([ ...ownPlusMixinConfig(candidate), ...baseResolved.configProperties ]),
            inventoryComplete : ownPlusMixinInventoryComplete(candidate) && baseResolved.inventoryComplete
        }

        resolved.set(key, result)

        return result
    }

    function resolveImportedConstructionBaseCandidate(
        candidate: ConstructionBaseCandidate,
        byKey: Map<string, ConstructionBaseCandidate>
    ): ConstructionBaseCandidate | undefined {
        if (candidate.baseName === undefined) {
            return undefined
        }

        const key = importedBindingRegistryKey(candidate.baseName, candidate.importMap)

        return key === undefined ? undefined : byKey.get(key)
    }

    const registry: ConstructionBaseRegistry = new Map()

    for (const candidate of candidates) {
        const entry = resolve(candidate, new Set())

        if (!entry.isBaseDescendant) {
            continue
        }

        registry.set(registryKey(candidate.fileName, candidate.name), {
            fileName                : candidate.fileName,
            name                    : candidate.name,
            isBaseDescendant        : true,
            configProperties        : entry.configProperties,
            // A base-descendant IS construction-enabled, so eligibility is the whole test.
            configAliasAvailable    : candidate.configAliasEligible,
            configInventoryComplete : entry.inventoryComplete,
            // The meta companion shares the alias's availability gates.
            configMetaAvailable     : candidate.configAliasEligible
        })
    }

    // Construction bases published as declarations: an emitted `.d.ts` construction
    // class already carries its FULLY aggregated config on the generated `static
    // new(props: Pick<Self, …>)`, so it is registered directly (no recursion needed) and
    // a subclass in another package can read its inherited config from the registry.
    for (const sourceFile of program.getSourceFiles()) {
        // The prefilter accepts the generated brand-parameter marker besides the package
        // name: a SECOND-generation `.d.ts` (built on top of another construction
        // package) imports only that package and never mentions the transformer itself —
        // its construction classes still carry the brand.
        if (!sourceFile.isDeclarationFile ||
            shouldSkipRegistrySourceFile(sourceFile) ||
            !(
                sourceFile.text.includes(resolvedOptions.packageName) ||
                sourceFile.text.includes(constructionBrandParameterName)
            )
        ) {
            continue
        }

        for (const constructionBase of collectDeclarationFileConstructionBases(tsInstance, sourceFile, { program, resolveModuleFileName })) {
            const entry = {
                fileName                : sourceFile.fileName,
                name                    : constructionBase.name,
                isBaseDescendant        : true,
                configProperties        : constructionBase.configProperties,
                configRequiresArgument  : constructionBase.configRequiresArgument,
                configAliasAvailable    : constructionBase.configAliasAvailable,
                configInventoryComplete : constructionBase.configInventoryComplete,
                configMetaAvailable     : constructionBase.configMetaAvailable
            }

            // No "default"-name aliasing here (unlike the mixin registry's line for
            // default-exported mixins): a default-exported CONSTRUCTION value is banned at
            // its own build (TS990016 — the epic's decision 2 reversed §13.9), so a
            // published `.d.ts` can only carry named construction bases.
            registry.set(registryKey(sourceFile.fileName, constructionBase.name), entry)
        }
    }

    // Re-export aliases for the transform-time lookups (`resolveCrossFileConstructionBase`
    // keys by the file an import RESOLVES to): a construction base subclassed through a
    // barrel — a source one or a package's `export *` entry-point `.d.ts` — must resolve
    // to its declaring file's entry, or the subclass is silently never expanded. Barrels
    // that forward the config alias route it through their own specifier (see the mixin
    // registry's call above).
    addReExportAliasKeys(tsInstance, program, registry, barrelForwardingClone)

    return registry
}

function cachedSourceFileMixinCandidates(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    options: TransformOptions,
    resolution?: DeclarationMetaResolution
): Candidate[] {
    const cacheKey = registryCandidateCacheKey(sourceFile, options)
    const cached   = registryCandidateCache.get(sourceFile)?.get(cacheKey)

    if (cached !== undefined) {
        return cached
    }

    const candidates      = collectSourceFileMixinCandidates(tsInstance, sourceFile, options, resolution)
    const cachedByOptions = registryCandidateCache.get(sourceFile) ?? new Map<string, Candidate[]>()

    cachedByOptions.set(cacheKey, candidates)
    registryCandidateCache.set(sourceFile, cachedByOptions)

    return candidates
}

function collectSourceFileMixinCandidates(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    options: TransformOptions,
    resolution?: DeclarationMetaResolution
): Candidate[] {
    if (sourceFile.isDeclarationFile) {
        return collectDeclarationFileMixinCandidates(tsInstance, sourceFile, options, resolution)
    }

    if (!sourceFile.text.includes(options.packageName)) {
        return []
    }

    const facts = getSourceFileFacts(tsInstance, sourceFile, options)

    if (facts.mixinDecoratorImports.identifiers.size === 0 && facts.mixinDecoratorImports.namespaces.size === 0) {
        return []
    }

    const candidates: Candidate[] = []

    for (const classFacts of facts.classes) {
        if (classFacts.name === undefined || !classFacts.hasMixinDecorator) {
            continue
        }

        candidates.push({
            sourceFile,
            name            : classFacts.name,
            dependencyNames : [
                ...classFacts.implementsIdentifierNames,
                ...classFacts.implementsQualifiedNames
            ],
            requiredBaseName          : classFacts.requiredBaseName,
            requiredBaseIsPackageBase : classFacts.extendsType !== undefined &&
                isPackageBaseExpression(tsInstance, classFacts.extendsType.expression, options, facts),
            staticNames             : [ ...classFacts.staticNames ].sort(),
            hasInstanceAccessor     : hasInstanceAccessor(tsInstance, classFacts.declaration.members),
            configProperties        : classFacts.configProperties,
            declarationHeritage     : false,
            defaultExport           : classFacts.defaultExport,
            configAliasAvailable    : exportedConfigAliasAvailable(tsInstance, sourceFile, classFacts, options, facts),
            generic                 : (classFacts.declaration.typeParameters?.length ?? 0) > 0,
            // Source facts see every key, so the own inventory is complete exactly when
            // there is no index signature (`ConfigProperty[]` cannot represent one).
            configInventoryComplete : classFacts.indexSignatures.length === 0,
            // The meta companion shares the alias's availability gates (exported,
            // construction-enabled, reserved name free).
            configMetaAvailable     : exportedConfigAliasAvailable(tsInstance, sourceFile, classFacts, options, facts)
        })
    }

    return candidates
}

function registryCandidateCacheKey(sourceFile: ts.SourceFile, options: TransformOptions): string {
    return sourceFile.isDeclarationFile
        ? [ "declaration", options.packageName ].join("|")
        : [ options.packageName, options.decoratorName ].join("|")
}

function shouldSkipRegistrySourceFile(sourceFile: ts.SourceFile): boolean {
    if (sourceFile.isDeclarationFile) {
        return !/\.[cm]?tsx?$/.test(normalizePath(sourceFile.fileName))
    }

    return shouldSkipFileName(sourceFile.fileName)
}
