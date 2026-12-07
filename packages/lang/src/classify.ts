/**
 * Type classification for the lowering passes. Every predicate resolves the
 * `TypeChecker`'s type of a node to the `@unworklet/core` declaration it was
 * instantiated from — `Node<T>` / `State<T>` / `Buffer<T>` / `Param` /
 * `InputChannelView<T>` / `OutputChannelView<T>` — through type aliases and
 * generic constraints, so a `type Sample = Node<"f32">` or a
 * `<T extends Node<"f32">>` parameter is the same DSP value as a spelled-out
 * `Node<"f32">`, while a container of one (`Buffer<"f32">[]`) is not.
 *
 * The hard part is that operator sugar is a TS error until lowered (`Node * 2`
 * types as `number`), so stock TS mis-types DSP-producing shapes as
 * `number` / `any`: an index read (`buf[i]`), a `const` bound to a sugar
 * expression (`const x = a * 2`), a call to a sugar-bodied helper
 * (`double(x)`), and values stored in literal containers. `isDspExpr` /
 * `classify` recover these structurally, so an operator over them still lowers. All queries run against the PRISTINE source
 * (a visitor receives original, never factory, nodes).
 */

import type { Node as DspNode, ScalarType } from "@unworklet/core";
import ts from "typescript";

import {
  containerValueOrigin,
  isConstDeclaration,
  literalKey,
  unwrapValue,
} from "./container-values.ts";

type DspValue = DspNode<ScalarType | "f32x4">;
type NodeValueMethod = {
  [Key in Extract<keyof DspValue, string>]: DspValue[Key] extends (...args: never[]) => DspValue
    ? Key
    : never;
}[Extract<keyof DspValue, string>];

const intrinsicNodeMethods = {
  add: true,
  sub: true,
  mul: true,
  div: true,
  mod: true,
  neg: true,
  eq: true,
  lt: true,
  gt: true,
  lte: true,
  gte: true,
  not: true,
  and: true,
  or: true,
  sin: true,
  cos: true,
  tan: true,
  tanh: true,
  exp: true,
  log: true,
  pow: true,
  sqrt: true,
  floor: true,
  ceil: true,
  frac: true,
  abs: true,
  min: true,
  max: true,
  clamp: true,
  lane: true,
} satisfies Record<Exclude<NodeValueMethod, "pipe">, true>;

export type ValueClass =
  | "node"
  | "state"
  | "buffer"
  | "param"
  | "inputChannel"
  | "outputChannel"
  | "other";

type Brand = Exclude<ValueClass, "other">;

/** The core declarations a DSP value is an instance of, by declared name. */
const brandDeclarations: Readonly<Record<string, { brand: Brand; generic: boolean }>> = {
  Node: { brand: "node", generic: true },
  State: { brand: "state", generic: true },
  Buffer: { brand: "buffer", generic: true },
  Param: { brand: "param", generic: false },
  InputChannelView: { brand: "inputChannel", generic: true },
  OutputChannelView: { brand: "outputChannel", generic: true },
};

/**
 * The DSP brand of `type`, or `undefined` for anything else.
 *
 * A type is matched by the declaration it was instantiated from — the
 * `interface Node<T>` / `interface Buffer<T>`, or the `type State<T> = { … }`
 * literal — never by how TypeScript prints it: an alias prints its own name and
 * a type parameter prints `T`, while an array of buffers prints `Buffer<"f32">[]`.
 * The arity check (generic vs. not) keeps an unrelated global such as the DOM's
 * non-generic `Node` interface out.
 *
 * A type parameter is classified by its constraint. A union containing a Node
 * (e.g. a `cond ? nodeBranch : stateBranch` select result types as
 * `Node<T> | State<T>`) is a Node value; otherwise a union is a brand when every
 * non-nullish member shares it (`State<"f32"> | undefined` is still a state).
 */
function brandOf(checker: ts.TypeChecker, type: ts.Type): Brand | undefined {
  if ((type.flags & ts.TypeFlags.TypeParameter) !== 0) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint === undefined || constraint === type
      ? undefined
      : brandOf(checker, constraint);
  }
  if (type.isUnion()) {
    const brands = type.types
      .filter((member) => (member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) === 0)
      .map((member) => brandOf(checker, member));
    if (brands.includes("node")) return "node";
    const [first] = brands;
    return brands.every((brand) => brand === first) ? first : undefined;
  }
  if (type.isIntersection()) {
    // `Node<"f32"> & { tag?: never }` has no declaration of its own: the one DSP
    // member decides, and members of conflicting brands are not a DSP value.
    const brands = new Set(type.types.map((member) => brandOf(checker, member)));
    brands.delete(undefined);
    return brands.size === 1 ? [...brands][0] : undefined;
  }
  const declaration = type.getSymbol()?.declarations?.[0];
  if (declaration === undefined) return undefined;
  const named = ts.isTypeLiteralNode(declaration) ? declaration.parent : declaration;
  if (!ts.isInterfaceDeclaration(named) && !ts.isTypeAliasDeclaration(named)) return undefined;
  const entry = Object.hasOwn(brandDeclarations, named.name.text)
    ? brandDeclarations[named.name.text]!
    : undefined;
  if (entry === undefined || (named.typeParameters !== undefined) !== entry.generic) {
    return undefined;
  }
  return entry.brand;
}

/** Recursion guard for the structural fallbacks (bound locals / sugar-bodied calls). */
const inFlight = new Set<ts.Node>();
let recursionEpoch = 0;

function recursiveQuery(node: ts.Node): boolean {
  if (!inFlight.has(node)) return false;
  recursionEpoch++;
  return true;
}

// Per-node memo. Nodes are unique per `ts.Program` (one program per `lower()`),
// so the WeakMap is self-clearing across calls and never sees a stale checker.
// The structural fallbacks resolve symbols / signatures, which is expensive, so
// memoization avoids repeating that work. A recursion guard depends on the
// active query stack, so results affected by one cannot be cached by node alone.
const classifyMemo = new WeakMap<ts.Node, ValueClass>();
const dspExprMemo = new WeakMap<ts.Node, boolean>();

export function classify(checker: ts.TypeChecker, node: ts.Node): ValueClass {
  const cached = classifyMemo.get(node);
  if (cached !== undefined) return cached;
  const epoch = recursionEpoch;
  const result = computeClassify(checker, node);
  if (epoch === recursionEpoch) classifyMemo.set(node, result);
  return result;
}

function computeClassify(checker: ts.TypeChecker, node: ts.Node): ValueClass {
  const brand = brandOf(checker, typeAtLocation(checker, node));
  if (brand === "node") return "node";
  // A printed `State<T>` is trustworthy unless TypeScript read it off the
  // OPERANDS of an expression the sugar replaces — see {@link typedFromOperands}.
  if (brand === "state") return typedFromOperands(checker, node) ? "node" : "state";
  if (brand !== undefined) return brand;
  // Fallback: a `const x = <sugar expr>` is mis-typed `number` / `any`, so a
  // binding whose initializer is itself a DSP expression is a DSP value.
  if (ts.isIdentifier(node) && isDspBoundLocal(checker, node)) return "node";
  const origin = containerValueOrigin(checker, node);
  if (origin !== undefined && isLoweredNodeValue(checker, origin)) return "node";
  return "other";
}

/**
 * The type of `node`, undoing a narrowing to `never`.
 *
 * TypeScript narrows both sides of `a == b` to the types they could be equal
 * as, and `Node<T>` / `State<T>` share none — so inside `if (note == held)` the
 * `held` reference types as `never`, though the sugar compares with `eq(…)` and
 * `held` is still the state there. An identifier narrowed to `never` is
 * classified by the type its symbol was declared with instead.
 */
function typeAtLocation(checker: ts.TypeChecker, node: ts.Node): ts.Type {
  const type = checker.getTypeAtLocation(node);
  if ((type.flags & ts.TypeFlags.Never) === 0 || !ts.isIdentifier(node)) return type;
  const symbol = checker.getSymbolAtLocation(node);
  return symbol === undefined ? type : checker.getTypeOfSymbol(symbol);
}

/**
 * Whether TypeScript printed this expression's type from its OPERANDS rather
 * than from what it evaluates to.
 *
 * `&&`, `||` and `?:` each RETURN one of their operands, so TS gives
 * `State<T> && State<T>` the type `State<T>` — while the sugar lowers all three
 * to a call returning `Node<T>`. The print therefore describes the source and
 * not the result, and a caller that believed it emitted `.read()` on a Node:
 * source that type-checks, then `and(...).read is not a function` at capture.
 *
 * Exactly these three shapes, plus a parenthesis or a binding over one. Every
 * other sugar form is mis-typed `number` / `any` instead, which the fallbacks
 * below already recover — widening this predicate to "anything the sugar
 * rewrites" would take `state.f32(0).named("x")` with it and stop reading real
 * states.
 */
function typedFromOperands(checker: ts.TypeChecker, node: ts.Node): boolean {
  const origin = containerValueOrigin(checker, node);
  if (origin !== undefined && isLoweredNodeValue(checker, origin)) return true;
  if (ts.isParenthesizedExpression(node)) return typedFromOperands(checker, node.expression);
  if (ts.isConditionalExpression(node)) return isDspExpr(checker, node.condition);
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    if (kind !== ts.SyntaxKind.AmpersandAmpersandToken && kind !== ts.SyntaxKind.BarBarToken) {
      return false;
    }
    return isDspExpr(checker, node.left) || isDspExpr(checker, node.right);
  }
  // A binding inherits the lie: `const g = a && b` prints `State<"bool">` and
  // holds the `and(…)` the lowering put there.
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (
      decl === undefined ||
      !ts.isVariableDeclaration(decl) ||
      decl.initializer === undefined ||
      decl.initializer === node ||
      recursiveQuery(decl)
    ) {
      return false;
    }
    inFlight.add(decl);
    try {
      return typedFromOperands(checker, decl.initializer);
    } finally {
      inFlight.delete(decl);
    }
  }
  return false;
}

/** Proven emitted Nodes, rather than a possibly mixed helper's return type. */
function isLoweredNodeValue(checker: ts.TypeChecker, node: ts.Node): boolean {
  node = unwrapValue(node);
  if (ts.isBinaryExpression(node) && isSugarBinaryOperator(node.operatorToken.kind)) {
    return isDspExpr(checker, node.left) || isDspExpr(checker, node.right);
  }
  if (ts.isPrefixUnaryExpression(node) && isSugarPrefixOperator(node.operator)) {
    return isDspExpr(checker, node.operand);
  }
  if (ts.isConditionalExpression(node)) return isDspExpr(checker, node.condition);
  if (ts.isElementAccessExpression(node)) {
    const object = classify(checker, node.expression);
    if (object === "buffer" || object === "param" || object === "inputChannel") return true;
  }
  if (recursiveQuery(node)) return false;
  inFlight.add(node);
  try {
    if (ts.isCallExpression(node)) {
      const callee = unwrapValue(node.expression);
      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const method = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : literalKey(callee.argumentExpression);
        if (method !== undefined && Object.hasOwn(intrinsicNodeMethods, method)) {
          return isLoweredNodeValue(checker, callee.expression);
        }
      }
    }
    if (ts.isIdentifier(node)) {
      const declaration = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration
        : checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (
        declaration !== undefined &&
        isConstDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        return isLoweredNodeValue(checker, declaration.initializer);
      }
    }
    const origin = containerValueOrigin(checker, node);
    return origin !== undefined && isLoweredNodeValue(checker, origin);
  } finally {
    inFlight.delete(node);
  }
}

/** A local `const X = <DSP expr>` binding (stock TS mis-types it `number`/`any`). */
function isDspBoundLocal(checker: ts.TypeChecker, node: ts.Identifier): boolean {
  const sym = checker.getSymbolAtLocation(node);
  const decl = sym?.valueDeclaration;
  if (
    decl === undefined ||
    !ts.isVariableDeclaration(decl) ||
    decl.initializer === undefined ||
    decl.initializer === node ||
    recursiveQuery(decl)
  ) {
    return false;
  }
  inFlight.add(decl);
  try {
    return isDspExpr(checker, decl.initializer);
  } finally {
    inFlight.delete(decl);
  }
}

/** A call whose result is a DSP value: `pipe(dspValue, ...)`, or a helper /
 * subgraph method whose body returns a DSP expression (its return is mis-typed
 * `number` when written with operator sugar and no return annotation). */
function isDspCall(checker: ts.TypeChecker, call: ts.CallExpression): boolean {
  if (ts.isIdentifier(call.expression) && call.expression.text === "pipe") {
    return call.arguments[0] !== undefined && isDspExpr(checker, call.arguments[0]);
  }
  const decl = checker.getResolvedSignature(call)?.declaration;
  if (
    decl === undefined ||
    recursiveQuery(decl) ||
    !(
      ts.isArrowFunction(decl) ||
      ts.isFunctionExpression(decl) ||
      ts.isFunctionDeclaration(decl) ||
      ts.isMethodDeclaration(decl)
    )
  ) {
    return false;
  }
  const body = decl.body;
  if (body === undefined) return false;
  inFlight.add(decl);
  try {
    if (!ts.isBlock(body)) return isDspExpr(checker, body);
    const returnsDsp = (node: ts.Node): boolean => {
      if (ts.isReturnStatement(node)) {
        return node.expression !== undefined && isDspExpr(checker, node.expression);
      }
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
      return ts.forEachChild(node, returnsDsp) ?? false;
    };
    return returnsDsp(body);
  } finally {
    inFlight.delete(decl);
  }
}

/** The sugar binary operators (arithmetic + comparison + bool logical) the operator pass lowers. */
export function isSugarBinaryOperator(kind: ts.SyntaxKind): boolean {
  switch (kind) {
    case ts.SyntaxKind.PlusToken:
    case ts.SyntaxKind.MinusToken:
    case ts.SyntaxKind.AsteriskToken:
    case ts.SyntaxKind.SlashToken:
    case ts.SyntaxKind.PercentToken:
    case ts.SyntaxKind.AsteriskAsteriskToken:
    case ts.SyntaxKind.EqualsEqualsToken:
    case ts.SyntaxKind.EqualsEqualsEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsToken:
    case ts.SyntaxKind.ExclamationEqualsEqualsToken:
    case ts.SyntaxKind.LessThanToken:
    case ts.SyntaxKind.GreaterThanToken:
    case ts.SyntaxKind.LessThanEqualsToken:
    case ts.SyntaxKind.GreaterThanEqualsToken:
    // Bool logical: `a && b` → `and(a, b)`, `a || b` → `or(a, b)`. Both operands
    // are always evaluated (no JS-style short-circuit) — WASM realtime has no
    // branch-free short-circuit primitive, and `select(cond, a, b)` is no way
    // around it: it picks a value and evaluates both. Nothing in the DSL skips
    // an operand, so every operand has to be safe to evaluate.
    // Fires only when at least one operand classifies as a DSP expr;
    // when both operands are non-Node the sugar is a no-op and TS reports the
    // usual JS boolean semantics.
    case ts.SyntaxKind.AmpersandAmpersandToken:
    case ts.SyntaxKind.BarBarToken:
      return true;
    default:
      return false;
  }
}

/** The sugar prefix operators the operator pass lowers: `-x` → `neg(x)`, `!x` → `not(x)`, `+x` → `x`. */
export function isSugarPrefixOperator(kind: ts.PrefixUnaryOperator): boolean {
  return (
    kind === ts.SyntaxKind.MinusToken ||
    kind === ts.SyntaxKind.ExclamationToken ||
    kind === ts.SyntaxKind.PlusToken
  );
}

/**
 * Whether `node` is — or will lower to — a `Node<T>`. A bare `Node` / `State` is
 * one directly; an operator / index / sugar-helper-call expression becomes one
 * iff a constituent is a DSP value. This is the operator-dispatch predicate: a
 * `number op number` const-fold returns false and is left as build-time JS.
 */
export function isDspExpr(checker: ts.TypeChecker, node: ts.Node): boolean {
  const cached = dspExprMemo.get(node);
  if (cached !== undefined) return cached;
  const epoch = recursionEpoch;
  const result = computeDspExpr(checker, node);
  if (epoch === recursionEpoch) dspExprMemo.set(node, result);
  return result;
}

function computeDspExpr(checker: ts.TypeChecker, node: ts.Node): boolean {
  const c = classify(checker, node);
  if (c === "node" || c === "state") return true;
  if (ts.isParenthesizedExpression(node)) return isDspExpr(checker, node.expression);
  // An index read `obj[i]` becomes a Node when the object is a channel view /
  // param / buffer — those types carry no index signature so stock TS types the
  // access `any`, but it desugars to `.at(i)` / `.read(i)` one pass later.
  if (ts.isElementAccessExpression(node)) {
    const obj = classify(checker, node.expression);
    return obj === "inputChannel" || obj === "outputChannel" || obj === "param" || obj === "buffer";
  }
  if (ts.isBinaryExpression(node) && isSugarBinaryOperator(node.operatorToken.kind)) {
    return isDspExpr(checker, node.left) || isDspExpr(checker, node.right);
  }
  if (ts.isPrefixUnaryExpression(node) && isSugarPrefixOperator(node.operator)) {
    return isDspExpr(checker, node.operand);
  }
  if (ts.isConditionalExpression(node)) return isDspExpr(checker, node.condition);
  if (ts.isCallExpression(node)) {
    // A method call on a DSP receiver — `buf[i].abs()`, `(a * b).sin()`, a
    // sugar-bound local's `.frac()`. The receiver mis-types `any` (un-lowered
    // sugar), so the method result does too and its signature can't be resolved;
    // recover it structurally. Every `Node<T>` method returns a `Node`, so a
    // method call on a DSP value is itself a DSP value.
    if (
      ts.isPropertyAccessExpression(node.expression) &&
      isDspExpr(checker, node.expression.expression)
    ) {
      return true;
    }
    return isDspCall(checker, node);
  }
  return false;
}
