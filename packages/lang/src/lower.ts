/**
 * `.uwk.ts` → virtual `.ts` lowering (RFC-001). This first slice implements S11:
 * recognize the `process(() => {...})` macro + module-level declarations and wrap
 * them into the canonical `defineProcessor((ctx) => { ...decls; return { process }
 * })` shape that the existing `@unworklet/core` compile pipeline consumes. Sugar
 * passes (operators, index access, $prev, …) transform the AST before the wrap
 * and compose here as they land.
 *
 * The lowered module is plain public-DSL `.ts`: running it makes the same
 * sequence of DSL calls as a hand-written Tier-A processor, so it compiles to a
 * byte-identical `CompiledProcessor` (proven by the golden fingerprint harness).
 */

import ts from "typescript";

import { authoredBindingNames, collectBindingNames } from "./bindings.ts";
import { createAutoNameDeclaration } from "./passes/autoName.ts";
import { sugarTransformer } from "./passes/sugar.ts";
import { buildProgram, type FsSnapshot } from "./program.ts";

/** Authoring identifiers re-exported by `@unworklet/core` (the lowering import set). */
const CORE_AUTHORING_EXPORTS = new Set<string>([
  "defineProcessor",
  "defineSubgraph",
  "instantiate",
  "audioInput",
  "audioOutput",
  "state",
  "param",
  "event",
  "noiseSource",
  "forSample",
  "forIndex",
  "select",
  "pipe",
  "f32",
  "f64",
  "i32",
  "i64",
  "bool",
  "add",
  "sub",
  "mul",
  "div",
  "mod",
  "neg",
  "not",
  "and",
  "or",
  "eq",
  "lt",
  "gt",
  "lte",
  "gte",
  "sin",
  "cos",
  "tan",
  "tanh",
  "exp",
  "log",
  "pow",
  "sqrt",
  "floor",
  "ceil",
  "frac",
  "abs",
  "min",
  "max",
  "clamp",
  "CAPACITY_16",
  "CAPACITY_32",
  "CAPACITY_64",
  "CAPACITY_128",
  "CAPACITY_256",
  "CAPACITY_512",
  "CAPACITY_1024",
  "CAPACITY_2048",
  "CAPACITY_4096",
  "CAPACITY_8192",
  "CAPACITY_16384",
]);

const PROCESS_MACRO = "process";
const MIGRATIONS_MACRO = "migrations";
const OPTIONS_MACRO = "options";

/** A lowering failure carrying a stable id for diagnostics. */
export class LowerError extends Error {
  readonly id: string;
  constructor(
    id: string,
    message: string,
    readonly sourceRange?: { start: number; length: number },
  ) {
    super(message);
    this.id = id;
    this.name = "LowerError";
  }
}

export type LowerOptions = {
  /** Module specifier for the generated import. Defaults to `@unworklet/core`. */
  coreModule?: string;
  /**
   * When set, the processor is emitted as a named `export const <exportName> =
   * defineProcessor(...)` (a valid JS identifier). When omitted, it is emitted as
   * `export default`. The unplugin passes a filename-derived name so the lowered
   * module matches the named-export convention its loader expects.
   */
  exportName?: string;
  /**
   * A captured file-system snapshot (`captureFsSnapshot()`), used to build the
   * type-directed program off-disk — the path that makes `lower()` run in the
   * browser, where there is no `ts.sys` / disk. Omit it in Node (disk-backed).
   */
  snapshot?: FsSnapshot;
  /**
   * @internal Record every disk answer into this snapshot while lowering (Node).
   * Used by `captureFsSnapshot` to capture the type environment — including the
   * lazy `import("...")` resolutions the passes trigger — for later browser replay.
   */
  captureInto?: FsSnapshot;
  /**
   * Absolute path of the `.uwk.ts` file this source came from (disk-backed mode
   * only). When provided, the type-directed program roots its in-memory virtuals
   * in `path.dirname(sourcePath)` so sibling `.uwk.ts` imports resolve — the
   * fix for the cross-file subgraph bare-state auto-read gap (guidance-dogfood
   * F-08). Omit for runtime-compile (browser) paths that forbid cross-file
   * imports; `SELF_DIR` is used as before.
   */
  sourcePath?: string;
};

/** A top-level `name(...)` macro call (e.g. `process(() => {...})`). */
type MacroCall = { name: string; call: ts.CallExpression };

function topLevelMacroCall(stmt: ts.Statement): MacroCall | undefined {
  if (!ts.isExpressionStatement(stmt)) return undefined;
  const expr = stmt.expression;
  if (!ts.isCallExpression(expr)) return undefined;
  if (!ts.isIdentifier(expr.expression)) return undefined;
  return { name: expr.expression.text, call: expr };
}

function callbackBody(call: ts.CallExpression): ts.Statement[] | undefined {
  const arg = call.arguments[0];
  if (arg === undefined) return undefined;
  if (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)) return undefined;
  if (ts.isBlock(arg.body)) return [...arg.body.statements];
  // Expression-bodied arrow: `process(() => expr)` — wrap as a statement.
  return [ts.factory.createExpressionStatement(arg.body)];
}

/** Collect `@unworklet/core` authoring identifiers actually referenced (excluding
 * property names like `a.state`), so the generated import lists only what's used. */
function collectUsedCoreExports(node: ts.Node): Set<string> {
  const used = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && CORE_AUTHORING_EXPORTS.has(n.text)) {
      const parent = n.parent as ts.Node | undefined;
      const isPropertyName =
        parent !== undefined &&
        ((ts.isPropertyAccessExpression(parent) && parent.name === n) ||
          (ts.isPropertyAssignment(parent) && parent.name === n) ||
          (ts.isBindingElement(parent) && parent.propertyName === n));
      if (!isPropertyName) used.add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return used;
}

/** The module an import declaration names, or undefined when it is not a literal. */
function moduleSpecifierOf(decl: ts.ImportDeclaration): string | undefined {
  const spec = decl.moduleSpecifier;
  return ts.isStringLiteral(spec) ? spec.text : undefined;
}

/** The local binding names a user import introduces (default / namespace / named,
 * each as its in-scope alias). The injected core import drops these so a name the
 * user imports explicitly is never double-bound (e.g. `import { state }`). */
function importBoundNames(
  imports: readonly ts.ImportDeclaration[],
  /**
   * Skip the names a type-only import binds. Those carry no runtime value, so
   * they cannot stand in for a binding the generated code calls — but they do
   * occupy the name, which is why the reserved-binding check counts them.
   */
  options?: { valuesOnly?: boolean },
): Set<string> {
  const names = new Set<string>();
  for (const decl of imports) {
    const clause = decl.importClause;
    if (clause === undefined) continue;
    if (options?.valuesOnly === true && clause.isTypeOnly) continue;
    if (clause.name !== undefined) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      names.add(bindings.name.text);
    } else {
      for (const el of bindings.elements) {
        if (options?.valuesOnly === true && el.isTypeOnly) continue;
        names.add(el.name.text);
      }
    }
  }
  return names;
}

/**
 * Names imported from the core module as VALUES under their own name — the only
 * imports that can stand in for a binding the lowering generates. An alias
 * (`{ defineProcessor as audioInput }`) binds a different export under the name,
 * and a namespace or default import binds the module rather than the export.
 */
function unaliasedCoreValueImports(
  imports: readonly ts.ImportDeclaration[],
  coreModule: string,
): Set<string> {
  const names = new Set<string>();
  for (const decl of imports) {
    if (moduleSpecifierOf(decl) !== coreModule) continue;
    const clause = decl.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    const bindings = clause.namedBindings;
    if (bindings === undefined || ts.isNamespaceImport(bindings)) continue;
    for (const el of bindings.elements) {
      if (el.isTypeOnly) continue;
      if (el.propertyName !== undefined && el.propertyName.text !== el.name.text) continue;
      names.add(el.name.text);
    }
  }
  return names;
}

/**
 * `var` names declared anywhere inside `node`'s own body — `var` is scoped to
 * the enclosing function, not the block it sits in, so `{ var input = 1; }` and
 * a later `return input` are the same binding. Nested functions own theirs.
 */
function collectFunctionScopedVars(node: ts.Node, into: Set<string>): void {
  const walk = (n: ts.Node): void => {
    // A function, a class static block and a namespace each open their own
    // `var` scope, so a `var` inside one is not the outer scope's.
    if (
      ts.isFunctionLike(n) ||
      ts.isClassStaticBlockDeclaration(n) ||
      ts.isModuleDeclaration(n) ||
      ts.isModuleBlock(n)
    ) {
      return;
    }
    if (
      ts.isVariableDeclarationList(n) &&
      (n.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0
    ) {
      for (const d of n.declarations) {
        collectBindingNames(d.name, into);
      }
    }
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(node, walk);
}

/** The names a statement list binds in the scope it belongs to. */
function statementBoundNames(statements: readonly ts.Statement[]): Set<string> {
  const names = new Set<string>();
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) collectBindingNames(d.name, names);
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt) ||
        ts.isModuleDeclaration(stmt) ||
        // `import helper = Source.helper` binds `helper` here the way an
        // ordinary import binds it at module scope.
        ts.isImportEqualsDeclaration(stmt)) &&
      stmt.name !== undefined &&
      ts.isIdentifier(stmt.name)
    ) {
      names.add(stmt.name.text);
    }
  }
  return names;
}

function generatedHelperBindings(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
  aliases: Map<string, ts.Identifier>,
): ts.TransformerFactory<ts.SourceFile> {
  const bound = authoredBindingNames(sourceFile);
  const imports = sourceFile.statements.filter(ts.isImportDeclaration);
  const typeOnlyNames = importBoundNames(imports);
  for (const name of importBoundNames(imports, { valuesOnly: true })) typeOnlyNames.delete(name);
  const ambientReferences = new Set<ts.Identifier>();
  const collectAmbientReferences = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && typeOnlyNames.has(node.text)) {
      const parent = node.parent;
      const shorthand = ts.isShorthandPropertyAssignment(parent) && parent.name === node;
      // Declaration merging can share a symbol across value and type names.
      // Only value references follow the alias, never declarations or property keys.
      if (
        (!shorthand && "name" in parent && parent.name === node) ||
        ("propertyName" in parent && parent.propertyName === node) ||
        (ts.isQualifiedName(parent) && parent.right === node) ||
        ts.isPartOfTypeNode(node)
      ) {
        return;
      }
      const symbol = shorthand
        ? checker.resolveName(node.text, node, ts.SymbolFlags.Value, false)
        : checker.getSymbolAtLocation(node);
      if (
        symbol !== undefined &&
        symbol === checker.resolveName(node.text, undefined, ts.SymbolFlags.Value, false)
      ) {
        ambientReferences.add(node);
      }
    }
    ts.forEachChild(node, collectAmbientReferences);
  };
  collectAmbientReferences(sourceFile);

  return (context) => {
    const reference = (expression: ts.Expression): ts.Expression => {
      if (
        !ts.isIdentifier(expression) ||
        expression.pos >= 0 ||
        !CORE_AUTHORING_EXPORTS.has(expression.text) ||
        !bound.has(expression.text)
      ) {
        return expression;
      }
      let alias = aliases.get(expression.text);
      if (alias === undefined) {
        alias = ts.factory.createUniqueName(
          `__uwk_${expression.text}`,
          ts.GeneratedIdentifierFlags.Optimistic |
            ts.GeneratedIdentifierFlags.ReservedInNestedScopes,
        );
        aliases.set(expression.text, alias);
      }
      return alias;
    };
    const visit: ts.Visitor = (node) => {
      const visited = ts.visitEachChild(node, visit, context);
      // Only synthesized value references belong to the compiler. Authored calls,
      // property names, and binding patterns must keep their lexical meaning.
      if (ts.isCallExpression(visited)) {
        return ts.factory.updateCallExpression(
          visited,
          reference(visited.expression),
          visited.typeArguments,
          visited.arguments,
        );
      }
      if (ts.isPropertyAccessExpression(visited)) {
        return ts.factory.updatePropertyAccessExpression(
          visited,
          reference(visited.expression),
          visited.name,
        );
      }
      return visited;
    };
    // A type-only import can coexist with the ambient helper's value symbol.
    // That value must follow the generated alias once its ordinary import is omitted.
    const bindAmbientValues: ts.Visitor = (node) => {
      if (ts.isShorthandPropertyAssignment(node) && ambientReferences.has(node.name)) {
        const alias = aliases.get(node.name.text);
        if (alias !== undefined) return ts.factory.createPropertyAssignment(node.name, alias);
      }
      if (ts.isIdentifier(node) && ambientReferences.has(node)) {
        const alias = aliases.get(node.text);
        if (alias !== undefined) return alias;
      }
      return ts.visitEachChild(node, bindAmbientValues, context);
    };
    return (sf) => {
      const generated = ts.visitNode(sf, visit) as ts.SourceFile;
      return ts.visitNode(generated, bindAmbientValues) as ts.SourceFile;
    };
  };
}

function makeCoreImport(
  names: readonly string[],
  coreModule: string,
  aliases: ReadonlyMap<string, ts.Identifier>,
): ts.ImportDeclaration {
  const specifiers = names.map((name) =>
    ts.factory.createImportSpecifier(false, undefined, ts.factory.createIdentifier(name)),
  );
  for (const [name, alias] of aliases) {
    specifiers.push(
      ts.factory.createImportSpecifier(false, ts.factory.createIdentifier(name), alias),
    );
  }
  return ts.factory.createImportDeclaration(
    undefined,
    ts.factory.createImportClause(false, undefined, ts.factory.createNamedImports(specifiers)),
    ts.factory.createStringLiteral(coreModule),
  );
}

function makeDefineProcessor(
  declarations: readonly ts.Statement[],
  processBody: readonly ts.Statement[],
  optionsArg: ts.Expression | undefined,
  exportName: string | undefined,
): ts.Statement {
  const processArrow = ts.factory.createArrowFunction(
    undefined,
    undefined,
    [],
    undefined,
    ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
    ts.factory.createBlock(processBody, true),
  );
  const returnObject = ts.factory.createReturnStatement(
    ts.factory.createObjectLiteralExpression(
      [ts.factory.createPropertyAssignment("process", processArrow)],
      true,
    ),
  );
  const ctxParam = ts.factory.createParameterDeclaration(
    undefined,
    undefined,
    ts.factory.createIdentifier("ctx"),
  );
  const bodyArrow = ts.factory.createArrowFunction(
    undefined,
    undefined,
    [ctxParam],
    undefined,
    ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
    ts.factory.createBlock([...declarations, returnObject], true),
  );
  const args = optionsArg === undefined ? [bodyArrow] : [bodyArrow, optionsArg];
  const call = ts.factory.createCallExpression(
    ts.factory.createIdentifier("defineProcessor"),
    undefined,
    args,
  );
  if (exportName !== undefined) {
    return ts.factory.createVariableStatement(
      [ts.factory.createToken(ts.SyntaxKind.ExportKeyword)],
      ts.factory.createVariableDeclarationList(
        [ts.factory.createVariableDeclaration(exportName, undefined, undefined, call)],
        ts.NodeFlags.Const,
      ),
    );
  }
  return ts.factory.createExportAssignment(undefined, false, call);
}

/** Build the optional `defineProcessor` options arg from `migrations()` / `options()`. */
function makeOptionsArg(
  migrations: ts.Expression | undefined,
  options: ts.Expression | undefined,
): ts.Expression | undefined {
  const props: ts.ObjectLiteralElementLike[] = [];
  if (migrations !== undefined) {
    props.push(ts.factory.createPropertyAssignment("migrations", migrations));
  }
  if (options !== undefined) {
    props.push(ts.factory.createSpreadAssignment(options));
  }
  if (props.length === 0) return undefined;
  return ts.factory.createObjectLiteralExpression(props, true);
}

/** A synthesized `const <varName> = <factory>({ channels, name });` declaration.
 * Built with the factory (not parsed) so it carries no source positions — the
 * printer must generate its text from structure, not read a foreign source. */
function makeAudioDecl(
  varName: string,
  factory: string,
  channels: number,
  port: string,
): ts.Statement {
  const call = ts.factory.createCallExpression(ts.factory.createIdentifier(factory), undefined, [
    ts.factory.createObjectLiteralExpression(
      [
        ts.factory.createPropertyAssignment("channels", ts.factory.createNumericLiteral(channels)),
        ts.factory.createPropertyAssignment("name", ts.factory.createStringLiteral(port)),
      ],
      false,
    ),
  ]);
  return ts.factory.createVariableStatement(
    undefined,
    ts.factory.createVariableDeclarationList(
      [ts.factory.createVariableDeclaration(varName, undefined, undefined, call)],
      ts.NodeFlags.Const,
    ),
  );
}

/** Whether a top-level statement exports something (an `export` modifier, or a
 * bare `export { ... }` / `export default`). Used to tell a library module (no
 * `process()`, but exports a value) from a no-op file (neither). */
function isExportedStatement(stmt: ts.Statement): boolean {
  if (ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt)) return true;
  const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
  return mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

/** Whether any of `nodes` contains a call to the bare identifier `calleeName`. */
function referencesCall(nodes: readonly ts.Node[], calleeName: string): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === calleeName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  for (const n of nodes) visit(n);
  return found;
}

/** Lower a `.uwk.ts` source string to a virtual `.ts` module string. */
export function lower(source: string, options: LowerOptions = {}): string {
  const coreModule = options.coreModule ?? "@unworklet/core";
  // Build the type-directed program, then run the sugar passes (their type
  // queries hit the pristine source). The remaining split / wrap / ambient logic
  // operates on the desugared statements.
  const { program, checker, sourceFile } = buildProgram(source, {
    snapshot: options.snapshot,
    record: options.captureInto,
    sourcePath: options.sourcePath,
  });
  const autoNameDeclaration = createAutoNameDeclaration(program, coreModule);
  const generatedAliases = new Map<string, ts.Identifier>();
  const sf = ts.transform(sourceFile, [
    sugarTransformer(checker),
    generatedHelperBindings(checker, sourceFile, generatedAliases),
  ]).transformed[0] as ts.SourceFile;

  let processBody: ts.Statement[] | undefined;
  let processCount = 0;
  const declarations: ts.Statement[] = [];
  const userImports: ts.ImportDeclaration[] = [];
  let migrationsArg: ts.Expression | undefined;
  let optionsObject: ts.Expression | undefined;

  for (const stmt of sf.statements) {
    const macro = topLevelMacroCall(stmt);
    if (macro?.name === PROCESS_MACRO) {
      processCount += 1;
      const body = callbackBody(macro.call);
      if (body === undefined) {
        throw new LowerError(
          "uwk-bad-process",
          "process(...) must take an arrow or function callback",
        );
      }
      processBody = body;
      continue;
    }
    if (macro?.name === MIGRATIONS_MACRO) {
      migrationsArg = macro.call.arguments[0];
      continue;
    }
    if (macro?.name === OPTIONS_MACRO) {
      optionsObject = macro.call.arguments[0];
      continue;
    }
    if (ts.isImportDeclaration(stmt)) {
      // A .uwk.ts is ambient — the @unworklet/core DSL needs no import — but a
      // user import (sharing constants / params / helpers from a sibling file)
      // must survive at module scope, NOT be moved into the defineProcessor
      // callback (an illegal nested import). Keep it at the top of the lowered
      // module; the bindings it introduces stay in scope for the callback by
      // closure. The lowered module is emitted next to the source, so a relative
      // specifier resolves unchanged.
      userImports.push(stmt);
      continue;
    }
    declarations.push(autoNameDeclaration(stmt));
  }

  const importedNames = importBoundNames(userImports, { valuesOnly: true });
  // A generated alias supplies its helper without double-binding an authored
  // type-only import under the ordinary helper name.
  for (const name of importBoundNames(userImports)) {
    if (generatedAliases.has(name)) importedNames.add(name);
  }

  if (processCount === 0) {
    // No process() = a "library module": emit the (already-desugared) top-level
    // declarations + exports as a plain module — no defineProcessor wrap, no
    // synthesized ambient stereo I/O. Consumed via a normal import (e.g. a file
    // that `export`s a defineSubgraph; a processor file imports it and places
    // instances with instantiate()).
    if (migrationsArg !== undefined || optionsObject !== undefined) {
      throw new LowerError(
        "uwk-options-without-process",
        "migrations() / options() are processor-only — a .uwk.ts with no process() " +
          "call is a library module and cannot carry them.",
      );
    }
    if (!declarations.some(isExportedStatement)) {
      throw new LowerError(
        "uwk-empty",
        "a .uwk.ts must contain a process(() => {...}) call, or export at least one " +
          "value (e.g. `export const x = defineSubgraph(...)`).",
      );
    }
    const used = collectUsedCoreExports(sf);
    for (const name of importedNames) used.delete(name);
    for (const name of statementBoundNames(declarations)) used.delete(name);
    const importDecl = makeCoreImport([...used].sort(), coreModule, generatedAliases);
    const lowered = ts.factory.updateSourceFile(sf, [...userImports, importDecl, ...declarations]);
    const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
    return printer.printFile(lowered);
  }
  if (processCount > 1) {
    throw new LowerError(
      "uwk-multiple-process",
      "a .uwk.ts file must contain exactly one process(...) call",
    );
  }

  if (declarations.some(isExportedStatement)) {
    throw new LowerError(
      "uwk-export-unsupported",
      "A processor .uwk.ts with process() cannot contain authored module exports. " +
        "Move shared values and types to a separate shared module and import them into the processor. " +
        "A library-only .uwk.ts without process() can export values and types.",
    );
  }

  // Reject options() / migrations() that reference a processor-body binding: the
  // declarations are moved into the defineProcessor callback, but the options
  // argument is attached outside it, so such a reference would be out of scope at
  // module evaluation. (Reported by @codex on #12.)
  const bodyBindings = statementBoundNames(declarations);
  for (const stmt of declarations) {
    if (!ts.isFunctionLike(stmt)) collectFunctionScopedVars(stmt, bodyBindings);
  }
  const bodySymbols = new Set(
    checker
      .getSymbolsInScope(sourceFile, ts.SymbolFlags.Value | ts.SymbolFlags.Alias)
      .filter((symbol) => bodyBindings.has(symbol.getName())),
  );
  // Symbol queries belong to the pristine AST; sugar can synthesize references
  // without checker bindings. Only the final call of each macro is emitted.
  const originalMacros = sourceFile.statements.map(topLevelMacroCall);
  const optionRefs = (name: string): string[] => {
    const expr = originalMacros.findLast((macro) => macro?.name === name)?.call.arguments[0];
    if (expr === undefined) return [];
    const hits = new Set<string>();
    const visit = (n: ts.Node): void => {
      if (ts.isPartOfTypeNode(n)) return;
      if (ts.isIdentifier(n)) {
        const symbol =
          ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
            ? checker.getShorthandAssignmentValueSymbol(n.parent)
            : checker.getSymbolAtLocation(n);
        if (symbol !== undefined && bodySymbols.has(symbol)) hits.add(n.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(expr);
    return [...hits];
  };
  const referenced = [...new Set([...optionRefs(MIGRATIONS_MACRO), ...optionRefs(OPTIONS_MACRO)])];
  if (referenced.length > 0) {
    throw new LowerError(
      "uwk-options-binding",
      `options() / migrations() cannot reference a processor-body binding (${referenced
        .map((n) => `\`${n}\``)
        .join(", ")}): declarations are moved into the defineProcessor callback, so the ` +
        "reference would be out of scope. Inline the value, or move the binding into the object literal.",
    );
  }

  // S12: inject ambient stereo input / out when the file declares neither, so a
  // Tier-C .uwk.ts needs no explicit I/O. An explicit declaration suppresses it.
  const needInput = !referencesCall(declarations, "audioInput");
  const needOutput = !referencesCall(declarations, "audioOutput");
  const ambient: ts.Statement[] = [];
  if (needInput) {
    ambient.push(makeAudioDecl("input", "audioInput", 2, "input"));
  }
  if (needOutput) {
    ambient.push(makeAudioDecl("out", "audioOutput", 2, "out"));
  }
  const allDeclarations = [...ambient, ...declarations];

  // The lowering writes code of its own: the `defineProcessor` wrapper, and —
  // when the file declares no audio I/O — the ambient `input` / `out` and the
  // factories they call. A file that binds one of those names would have the
  // generated code resolve to ITS binding, exporting something that is not a
  // processor or wiring I/O that is not the DSL's. Refuse instead: the name is
  // only reserved when the lowering is actually about to generate it, so
  // `const out = audioOutput(...)` — which suppresses the injection — is
  // unaffected.
  const generatedBindings = new Set<string>(["defineProcessor"]);
  if (needInput) {
    generatedBindings.add("input");
    generatedBindings.add("audioInput");
  }
  if (needOutput) {
    generatedBindings.add("out");
    generatedBindings.add("audioOutput");
  }
  // Any local binding of a generated name collides — a declaration, an import
  // from elsewhere, or a type-only import (erased, so it supplies no value, yet
  // it still occupies the name beside the injected import). The one exception
  // is a VALUE import of the same name from the core: that is the very binding
  // the generated code wants, and the injected import stands down for it.
  // That exemption requires the local name and the imported export to be the
  // SAME: `{ defineProcessor as audioInput }` binds `audioInput` to the wrong
  // factory, and the ambient declaration would call it.
  const coreValueImports = unaliasedCoreValueImports(userImports, coreModule);
  const boundHere = statementBoundNames(declarations);
  // A `var` nested in a control statement binds at module scope and, once the
  // statement moves into the callback, shadows the injected import there.
  for (const stmt of declarations) {
    if (ts.isFunctionLike(stmt)) continue;
    collectFunctionScopedVars(stmt, boundHere);
  }
  for (const name of importBoundNames(userImports)) {
    if (!coreValueImports.has(name)) boundHere.add(name);
  }
  const reserved = [...generatedBindings].find((name) => boundHere.has(name));
  if (reserved !== undefined) {
    throw new LowerError(
      "uwk-reserved-binding",
      `\`${reserved}\` is generated by the lowering in this file, so binding that name here — ` +
        `by declaration or by import from another module — would take its place. Rename it, or ` +
        `import it under an alias. (The ambient \`input\` / \`out\` and their factories are only ` +
        `generated when the file declares no audio I/O of its own.)`,
    );
  }

  const used = collectUsedCoreExports(sf);
  if (needInput) used.add("audioInput");
  if (needOutput) used.add("audioOutput");
  used.add("defineProcessor");
  // Exclude imports already represented by authored bindings or generated aliases;
  // their specifier identifiers are included by `collectUsedCoreExports`.
  for (const name of importedNames) used.delete(name);
  // A declaration inside the wrapper shadows the import for the whole body.
  for (const name of statementBoundNames(declarations)) used.delete(name);
  const importDecl = makeCoreImport([...used].sort(), coreModule, generatedAliases);
  const optionsArg = makeOptionsArg(migrationsArg, optionsObject);
  // A filename-derived export name can match a name this module already binds
  // at its top level (`tanh.uwk.ts` calling `tanh`, `onepole.uwk.ts` importing
  // `onepole`), which is a duplicate declaration and fails to load. Suffix it,
  // as a reserved-word filename is, so it still points back at the file.
  // Generated `__uwk_*` aliases are unique names the printer renames around
  // every other binding, the export included, so they never force a suffix.
  const moduleBindings = new Set([...used, ...importBoundNames(userImports)]);
  let exportName = options.exportName;
  while (exportName !== undefined && moduleBindings.has(exportName)) exportName += "Processor";
  const exported = makeDefineProcessor(allDeclarations, processBody!, optionsArg, exportName);

  const lowered = ts.factory.updateSourceFile(sf, [...userImports, importDecl, exported]);
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  return printer.printFile(lowered);
}
