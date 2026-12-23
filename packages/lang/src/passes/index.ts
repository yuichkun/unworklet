/**
 * Index-access pass (RFC-001 S5). Rewrites `[i]` sugar to the chain form, by the
 * OBJECT's type (the element-access result is a TS error against the real core
 * types — which have no index signature — so we never read its type):
 *
 *   audioIn.left[i]        → audioIn.left.at(i)        (InputChannelView)
 *   param[i]              → param.at(i)               (Param)
 *   buf[i]               → buf.read(i)               (Buffer, read)
 *   out.left[i] = v       → out.left.at(i).write(v)   (OutputChannelView, write)
 *   buf[i] = v            → buf.write(i, v)           (Buffer, write)
 *
 * A write is an assignment whose LHS is an element access; the whole assignment
 * is consumed here (so the LHS is never separately rewritten as a read).
 *
 * `.write(...)` returns nothing, but a JavaScript assignment evaluates to the
 * assigned value — which a chained `out.left[i] = out.right[i] = v` passes on.
 * Where the value is used, the write is wrapped so it still evaluates to `v`
 * (each operand evaluated once, in source order):
 *
 *   out.left[i] = out.right[i] = v
 *     → out.left.at(i).write(((s, v) => (s.write(v), v))(out.right.at(i), v))
 */

import ts from "typescript";

import { classify } from "../classify.ts";
import { visitAndRead } from "./bareState.ts";

const f = ts.factory;
const callMethod = (obj: ts.Expression, name: string, args: ts.Expression[]): ts.CallExpression =>
  f.createCallExpression(f.createPropertyAccessExpression(obj, name), undefined, args);

/**
 * Lower an index / value operand, read-wrapping a bare `State`. The operator pass
 * read-wraps operator operands, but a direct `buf[wi]` index (or `buf[i] = s`
 * value) has no operator and no contextual type for the bare-state pass to fire
 * on, so it would otherwise pass a `State` handle where a `Node` is expected.
 */
function operand(checker: ts.TypeChecker, e: ts.Expression, visit: ts.Visitor): ts.Expression {
  return visitAndRead(checker, e, visit);
}

/**
 * Whether an assignment's value is thrown away — a statement, the left of a
 * comma, a `for (…; …; …)` clause, a `void` operand — so its write needs no value.
 * An arrow's concise body counts too: `forSample((i) => out.ch(0)[i] = v)` is a
 * statement in intent, and every DSL callback returns `void`.
 */
export function valueDiscarded(node: ts.Expression): boolean {
  const parent = node.parent;
  if (ts.isParenthesizedExpression(parent)) return valueDiscarded(parent);
  if (
    ts.isExpressionStatement(parent) ||
    ts.isVoidExpression(parent) ||
    ts.isArrowFunction(parent)
  ) {
    return true;
  }
  if (ts.isForStatement(parent)) return parent.initializer === node || parent.incrementor === node;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return parent.left === node || valueDiscarded(parent);
  }
  return false;
}

/** The editor's virtual-code spelling of {@link keepValue}'s callee (open call). */
export const KEEP_OUTPUT_WRITE = "((s, v) => (s.write(v), v))(";
export const KEEP_BUFFER_WRITE = "((s, k, v) => (s.write(k, v), v))(";

/**
 * `((s, v) => (s.write(v), v))(...targets, value)`: a write that evaluates to the
 * value it writes. The targets are passed as arguments rather than closed over so
 * nothing the author wrote ends up inside the arrow's own scope.
 */
function keepValue(targets: ts.Expression[], value: ts.Expression): ts.Expression {
  const names = targets.length === 1 ? ["s", "v"] : ["s", "k", "v"];
  const ids = names.map((n) => f.createIdentifier(n));
  const write = callMethod(ids[0]!, "write", ids.slice(1));
  const arrow = f.createArrowFunction(
    undefined,
    undefined,
    names.map((n) => f.createParameterDeclaration(undefined, undefined, n)),
    undefined,
    f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
    f.createParenthesizedExpression(f.createCommaListExpression([write, ids.at(-1)!])),
  );
  return f.createCallExpression(f.createParenthesizedExpression(arrow), undefined, [
    ...targets,
    value,
  ]);
}

export function tryIndex(
  checker: ts.TypeChecker,
  node: ts.Node,
  visit: ts.Visitor,
): ts.Node | undefined {
  // Write: `obj[i] = v`.
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isElementAccessExpression(node.left)
  ) {
    const el = node.left;
    const cls = classify(checker, el.expression);
    const obj = ts.visitNode(el.expression, visit) as ts.Expression;
    const idx = operand(checker, el.argumentExpression, visit);
    const val = operand(checker, node.right, visit);
    if (cls === "outputChannel") {
      const slot = callMethod(obj, "at", [idx]);
      return valueDiscarded(node) ? callMethod(slot, "write", [val]) : keepValue([slot], val);
    }
    if (cls === "buffer") {
      return valueDiscarded(node)
        ? callMethod(obj, "write", [idx, val])
        : keepValue([obj, idx], val);
    }
  }

  // Read: `obj[i]`.
  if (ts.isElementAccessExpression(node)) {
    const cls = classify(checker, node.expression);
    const obj = ts.visitNode(node.expression, visit) as ts.Expression;
    const idx = operand(checker, node.argumentExpression, visit);
    if (cls === "inputChannel" || cls === "param") return callMethod(obj, "at", [idx]);
    if (cls === "buffer") return callMethod(obj, "read", [idx]);
  }

  return undefined;
}
