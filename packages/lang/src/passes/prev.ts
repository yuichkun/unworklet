/**
 * `$prev` pass (RFC-001 S8) — the one structural pass. Inside a `defineSubgraph`
 * method, `$prev` is the method's previous-call return value. For each method
 * that uses it:
 *
 *   1. inject an anonymous `const __prev_N = state.<T>(0)` into the subgraph's
 *      declaration scope (the factory arrow's body),
 *   2. rewrite `$prev` → `__prev_N.read()`,
 *   3. wrap the return: `(p) => e` → `(p) => { const __r = e; __prev_N.write(__r); return __r; }`.
 *
 * The slot type T follows the method's RETURN (the slot stores the previous return
 * value): a return-type annotation, else the scalar of the return expression read
 * through operator sugar, else the first `Node<T>` parameter (RFC O4 — correct when
 * param type == return type), else `f32`. See {@link slotScalar}. `$prev` is left
 * untouched by the operator pass (its ambient type is `Node`), and replaced here
 * after operators lower.
 */

import ts from "typescript";

import { isSugarBinaryOperator, isSugarPrefixOperator } from "../classify.ts";
import { BINARY_FN, NEGATED_EQ } from "./operators.ts";

const f = ts.factory;
const method = (obj: ts.Expression, name: string, args: ts.Expression[]): ts.Expression =>
  f.createCallExpression(f.createPropertyAccessExpression(obj, name), undefined, args);

/** A call to core's `defineSubgraph`, however it is reached (the ambient global,
 * an aliased import, or a namespace import). */
function isDefineSubgraph(checker: ts.TypeChecker, node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const decl = checker.getResolvedSignature(node)?.declaration;
  return (
    decl !== undefined && ts.isFunctionDeclaration(decl) && decl.name?.text === "defineSubgraph"
  );
}

type Factory = ts.ArrowFunction | ts.FunctionExpression;
type Method =
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.MethodDeclaration
  | ts.FunctionDeclaration;

function usesPrev(node: ts.Node): boolean {
  let found = false;
  const v = (n: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === "$prev") found = true;
    else ts.forEachChild(n, v);
  };
  v(node);
  return found;
}

function nodeScalar(checker: ts.TypeChecker, type: ts.Type): string | undefined {
  if (type.isIntersection()) {
    for (const part of type.types) {
      const scalar = nodeScalar(checker, part);
      if (scalar !== undefined) return scalar;
    }
    return undefined;
  }
  if (type.getSymbol()?.name !== "Node") return undefined;
  const scalar = checker.getTypeArguments(type as ts.TypeReference)[0];
  return scalar?.isStringLiteral() ? scalar.value : undefined;
}

/** The method's representative return expression (first `return`, or the concise body). */
function returnExpression(m: Method): ts.Expression | undefined {
  if (!ts.isBlock(m.body!)) return m.body;
  let found: ts.Expression | undefined;
  const v = (n: ts.Node): void => {
    if (found !== undefined || ts.isFunctionLike(n)) return; // a nested closure's return is not this method's
    if (ts.isReturnStatement(n) && n.expression !== undefined) {
      found = n.expression;
      return;
    }
    ts.forEachChild(n, v);
  };
  ts.forEachChild(m.body!, v);
  return found;
}

// The operator pass lowers these to calls that return `Node<"bool">`.
const BOOL_RESULT_FNS = new Set(["lt", "gt", "lte", "gte", "eq", "and", "or"]);

/**
 * The scalar `e` evaluates to once the operator pass has lowered it. Operator
 * sugar is a TS error typed `number`, so an operator is read the way it lowers:
 * a comparison, `&&`, `||` or `!` gives bool, arithmetic, `-x` and `+x` give the
 * scalar of their first typed operand, and `?:` the scalar of its typed branches.
 */
function exprScalar(checker: ts.TypeChecker, e: ts.Expression): string | undefined {
  if (ts.isParenthesizedExpression(e)) return exprScalar(checker, e.expression);
  if (ts.isPrefixUnaryExpression(e) && isSugarPrefixOperator(e.operator)) {
    return e.operator === ts.SyntaxKind.ExclamationToken ? "bool" : exprScalar(checker, e.operand);
  }
  if (ts.isBinaryExpression(e) && isSugarBinaryOperator(e.operatorToken.kind)) {
    const kind = e.operatorToken.kind;
    if (NEGATED_EQ.has(kind) || BOOL_RESULT_FNS.has(BINARY_FN[kind]!)) return "bool";
    return exprScalar(checker, e.left) ?? exprScalar(checker, e.right);
  }
  if (ts.isConditionalExpression(e)) {
    const whenTrue = exprScalar(checker, e.whenTrue);
    const whenFalse = exprScalar(checker, e.whenFalse);
    // A build-time `?:` returns either branch, so branches that disagree give no type.
    if (whenTrue !== undefined && whenFalse !== undefined && whenTrue !== whenFalse) {
      return undefined;
    }
    return whenTrue ?? whenFalse;
  }
  return nodeScalar(checker, checker.getTypeAtLocation(e));
}

/**
 * Scalar type of the `$prev` slot. The slot stores the method's previous RETURN
 * value, so the return type — not a parameter — is authoritative. We read it from,
 * in order:
 *   1. an explicit return-type annotation `(p): Node<'X'> => ...` (always reliable),
 *   2. the return expression's scalar ({@link exprScalar}), when it has one,
 *   3. the first `Node<T>` parameter (RFC O4 — correct when param type == return type),
 *   4. `f32`.
 */
function slotScalar(checker: ts.TypeChecker, m: Method): string {
  if (m.type !== undefined) {
    const scalar = nodeScalar(checker, checker.getTypeFromTypeNode(m.type));
    if (scalar !== undefined) return scalar;
  }
  const ret = returnExpression(m);
  if (ret !== undefined) {
    const scalar = exprScalar(checker, ret);
    if (scalar !== undefined) return scalar;
  }
  for (const p of m.parameters) {
    const scalar = nodeScalar(checker, checker.getTypeAtLocation(p.name));
    if (scalar !== undefined) return scalar;
  }
  return "f32";
}

/** `const <slot> = state.<scalar>(0);` */
function slotDecl(slot: ts.Identifier, scalar: string): ts.Statement {
  const init = f.createCallExpression(
    f.createPropertyAccessExpression(f.createIdentifier("state"), scalar),
    undefined,
    [f.createNumericLiteral(0)],
  );
  return f.createVariableStatement(
    undefined,
    f.createVariableDeclarationList(
      [f.createVariableDeclaration(slot, undefined, undefined, init)],
      ts.NodeFlags.Const,
    ),
  );
}

/** Replace `$prev` identifiers with `<slot>.read()`. */
function replacePrev(
  node: ts.Node,
  slot: ts.Identifier,
  context: ts.TransformationContext,
): ts.Node {
  const v: ts.Visitor = (n) =>
    ts.isIdentifier(n) && n.text === "$prev"
      ? method(slot, "read", [])
      : ts.visitEachChild(n, v, context);
  return ts.visitNode(node, v) as ts.Node;
}

/** Strip any number of nested parentheses: `(({...}))` → `{...}`. */
function unwrapParens(e: ts.Expression): ts.Expression {
  let cur = e;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

/**
 * The subgraph's methods that use `$prev`, with the factory they belong to. A
 * method is any function the factory returns in its methods object: an arrow,
 * function expression or method shorthand written in place, or a factory-level
 * `const` arrow / function declaration referenced by name (`{ tick }`,
 * `{ run: tick }`). The object is the factory's top-level `return`, written in
 * place or through a factory-level `const`. A function declared outside the
 * factory has no slot scope to own, so it is not a method here.
 */
function prevMethods(
  checker: ts.TypeChecker,
  call: ts.CallExpression,
): { factory: Factory; methods: Method[] } | undefined {
  const factory = call.arguments[0];
  if (
    factory === undefined ||
    !(ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) ||
    !isDefineSubgraph(checker, call)
  ) {
    return undefined;
  }
  const body = factory.body;
  const top = ts.isBlock(body) ? body.statements : undefined;
  const local = (symbol: ts.Symbol | undefined): ts.Node | undefined => {
    // An overloaded function's implementation is the declaration with a body.
    const decl = symbol?.declarations?.find((d) => !ts.isFunctionDeclaration(d) || d.body);
    if (decl === undefined || top === undefined) return undefined;
    if (ts.isFunctionDeclaration(decl)) return top.includes(decl) ? decl : undefined;
    if (
      ts.isVariableDeclaration(decl) &&
      ts.isVariableStatement(decl.parent.parent) &&
      top.includes(decl.parent.parent) &&
      decl.parent.flags & ts.NodeFlags.Const &&
      decl.initializer !== undefined
    ) {
      return unwrapParens(decl.initializer);
    }
    return undefined;
  };
  const resolve = (e: ts.Expression): ts.Node | undefined => {
    const inner = unwrapParens(e);
    return ts.isIdentifier(inner) ? local(checker.getSymbolAtLocation(inner)) : inner;
  };
  const ret = ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body;
  const obj = ret === undefined ? undefined : resolve(ret);
  if (obj === undefined || !ts.isObjectLiteralExpression(obj)) return undefined;

  const methods: Method[] = [];
  for (const p of obj.properties) {
    const fn = ts.isMethodDeclaration(p)
      ? p
      : ts.isPropertyAssignment(p)
        ? resolve(p.initializer)
        : ts.isShorthandPropertyAssignment(p)
          ? local(checker.getShorthandAssignmentValueSymbol(p))
          : undefined;
    if (
      fn !== undefined &&
      (ts.isArrowFunction(fn) ||
        ts.isFunctionExpression(fn) ||
        ts.isMethodDeclaration(fn) ||
        ts.isFunctionDeclaration(fn)) &&
      usesPrev(fn.body!) &&
      !methods.includes(fn)
    ) {
      methods.push(fn);
    }
  }
  return methods.length > 0 ? { factory, methods } : undefined;
}

/**
 * Mark every `$prev` identifier OWNED by this method body (i.e. not inside a nested
 * `defineSubgraph`, whose `$prev` belongs to that inner method) with `scalar`. This
 * mirrors the lowering's {@link replacePrev}, which rewrites exactly those `$prev`
 * to the method's slot after any nested subgraph has already been lowered.
 */
function markOwnedPrev(
  checker: ts.TypeChecker,
  body: ts.Node,
  scalar: string,
  sourceFile: ts.SourceFile,
  out: Map<number, string>,
): void {
  const v = (n: ts.Node): void => {
    if (isDefineSubgraph(checker, n)) return; // a nested subgraph's `$prev` is the inner method's
    if (ts.isIdentifier(n) && n.text === "$prev") {
      out.set(n.getStart(sourceFile), scalar);
      return;
    }
    ts.forEachChild(n, v);
  };
  v(body);
}

/**
 * Map each `$prev` identifier (keyed by its source start offset) to the slot scalar
 * the lowering would give it — the SAME per-method {@link slotScalar} the `$prev`
 * pass injects. The IDE virtual-code generator uses this to type `$prev` as the concrete
 * `Node<scalar>` the build lowers it to, instead of the broad ambient
 * `Node<ScalarType>` that draws bogus editor diagnostics on otherwise-valid feedback.
 */
export function prevSlotScalars(
  checker: ts.TypeChecker,
  sourceFile: ts.SourceFile,
): Map<number, string> {
  const out = new Map<number, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      for (const m of prevMethods(checker, node)?.methods ?? []) {
        markOwnedPrev(checker, m.body!, slotScalar(checker, m), sourceFile, out);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

/**
 * The `$prev` handler for one sugar transform. A `defineSubgraph` call registers
 * each method that uses `$prev` with a fresh slot, then visits its factory body
 * through the shared visitor; the handler rewrites a registered method when the
 * visitor reaches it, wherever in the factory it is written.
 */
export function prevPass(
  checker: ts.TypeChecker,
  context: ts.TransformationContext,
): (node: ts.Node, visit: ts.Visitor) => ts.Node | undefined {
  const slotOf = new Map<ts.Node, ts.Identifier>();
  let counter = 0;

  const rewriteMethod = (fn: Method, slot: ts.Identifier, visit: ts.Visitor): ts.Node => {
    // Lower the body's operator / index / bare-state sugar (treating `$prev` as a
    // Node), then replace `$prev` with the slot read.
    const loweredBody = ts.visitNode(fn.body!, visit) as ts.ConciseBody;
    const replaced = replacePrev(loweredBody, slot, context) as ts.ConciseBody;
    const r = f.createUniqueName("__r", ts.GeneratedIdentifierFlags.Optimistic);
    // Each returned value is stored into the slot before it is returned:
    //   return e  →  const __r = e; <slot>.write(__r); return __r
    const storeReturn = (e: ts.Expression): ts.Statement[] => [
      f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [f.createVariableDeclaration(r, undefined, undefined, e)],
          ts.NodeFlags.Const,
        ),
      ),
      f.createExpressionStatement(method(slot, "write", [r])),
      f.createReturnStatement(r),
    ];
    // Wrap EVERY return with the store-then-return, including nested ones: a
    // build-time `if (b) return x;` early-return must advance the slot too, or
    // that path leaves `$prev` stale. Stop at function boundaries — a return
    // inside a nested closure is not this method's return value.
    const wrapReturns = (n: ts.Node): ts.Node => {
      if (ts.isFunctionLike(n)) return n;
      if (ts.isReturnStatement(n) && n.expression !== undefined) {
        return f.createBlock(storeReturn(n.expression), true);
      }
      return ts.visitEachChild(n, wrapReturns, context);
    };
    const block = ts.isBlock(replaced)
      ? (ts.visitNode(replaced, wrapReturns) as ts.Block)
      : f.createBlock(storeReturn(replaced as ts.Expression), true);
    if (ts.isArrowFunction(fn)) {
      return f.updateArrowFunction(
        fn,
        fn.modifiers,
        fn.typeParameters,
        fn.parameters,
        fn.type,
        fn.equalsGreaterThanToken,
        block,
      );
    }
    if (ts.isFunctionExpression(fn)) {
      return f.updateFunctionExpression(
        fn,
        fn.modifiers,
        fn.asteriskToken,
        fn.name,
        fn.typeParameters,
        fn.parameters,
        fn.type,
        block,
      );
    }
    if (ts.isMethodDeclaration(fn)) {
      return f.updateMethodDeclaration(
        fn,
        fn.modifiers,
        fn.asteriskToken,
        fn.name,
        fn.questionToken,
        fn.typeParameters,
        fn.parameters,
        fn.type,
        block,
      );
    }
    return f.updateFunctionDeclaration(
      fn,
      fn.modifiers,
      fn.asteriskToken,
      fn.name,
      fn.typeParameters,
      fn.parameters,
      fn.type,
      block,
    );
  };

  return (node, visit) => {
    const registered = slotOf.get(node);
    if (registered !== undefined) return rewriteMethod(node as Method, registered, visit);
    if (!ts.isCallExpression(node)) return undefined;
    const found = prevMethods(checker, node);
    if (found === undefined) return undefined;
    const { factory } = found;

    const slots = found.methods.map((m) => {
      const slot = f.createUniqueName(
        `__prev_${counter++}`,
        ts.GeneratedIdentifierFlags.Optimistic,
      );
      slotOf.set(m, slot);
      return slotDecl(slot, slotScalar(checker, m));
    });
    // The slots join the factory's declaration scope just before its return.
    const body = factory.body;
    const ret = ts.isBlock(body) ? body.statements.find(ts.isReturnStatement) : undefined;
    const statements = ts.isBlock(body)
      ? body.statements.flatMap((s) => {
          const visited = ts.visitNode(s, visit) as ts.Statement;
          return s === ret ? [...slots, visited] : [visited];
        })
      : [...slots, f.createReturnStatement(ts.visitNode(body, visit) as ts.Expression)];
    const newBody = f.createBlock(statements, true);
    const newFactory = ts.isArrowFunction(factory)
      ? f.updateArrowFunction(
          factory,
          factory.modifiers,
          factory.typeParameters,
          factory.parameters,
          factory.type,
          factory.equalsGreaterThanToken,
          newBody,
        )
      : f.updateFunctionExpression(
          factory,
          factory.modifiers,
          factory.asteriskToken,
          factory.name,
          factory.typeParameters,
          factory.parameters,
          factory.type,
          newBody,
        );
    return f.updateCallExpression(node, node.expression, node.typeArguments, [
      newFactory,
      ...node.arguments.slice(1),
    ]);
  };
}
