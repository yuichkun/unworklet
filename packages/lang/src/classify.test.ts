import ts from "typescript";
import { expect, test } from "vite-plus/test";

import { classify } from "./classify.ts";
import { buildProgram } from "./program.ts";

test.each([
  ["a ? a : b", "node"],
  ["true ? a : b", "state"],
  ["true && a", "node"],
  ["false || a", "node"],
  ["a = b", "state"],
  ["a ?? b", "state"],
] as const)(
  "classifies a state-valued expression by the operation it performs: %s",
  (expression, expected) => {
    const { checker, sourceFile } = buildProgram(
      `let a = state.bool(false);\nconst b = state.bool(true);\nconst result = ${expression};`,
    );
    const statement = sourceFile.statements.at(-1)!;
    expect(ts.isVariableStatement(statement)).toBe(true);
    const declaration = (statement as ts.VariableStatement).declarationList.declarations[0]!;
    expect(classify(checker, declaration.initializer!)).toBe(expected);
  },
);

/** Classify the initializer of the last `const result = …` in `source`. */
function classifyResult(source: string): string {
  const { checker, sourceFile } = buildProgram(source);
  const statement = sourceFile.statements.at(-1) as ts.VariableStatement;
  return classify(checker, statement.declarationList.declarations[0]!.initializer!);
}

test.each([
  // The declaration a type was instantiated from decides, not its printed name.
  ['type Sample = Node<"f32">; declare const x: Sample;', "x", "node"],
  ['type S = State<"f32">; declare const x: S;', "x", "state"],
  ['type B = Buffer<"u8">; declare const x: B;', "x", "buffer"],
  ["const x = param.f32({ default: 1 });", "x", "param"],
  [
    'declare function f<T extends Node<"f32">>(x: T): T; declare const n: Node<"f32">;',
    "f(n)",
    "node",
  ],
  ['const x = audioInput({ channels: 1, name: "main" }).ch(0);', "x", "inputChannel"],
  ['const x = audioOutput({ channels: 1, name: "main" }).ch(0);', "x", "outputChannel"],
  // A container of DSP values is not one (#229); its element is.
  ["const xs = [state.buffer.f32({ size: 4 })];", "xs", "other"],
  ["const xs = [state.buffer.f32({ size: 4 })];", "xs[0]", "buffer"],
  ['const xs = [audioInput({ channels: 1, name: "main" }).ch(0)];', "xs", "other"],
  ['const xs = [audioInput({ channels: 1, name: "main" }).ch(0)];', "xs[0]", "inputChannel"],
  // Unions: any Node member wins; otherwise every non-nullish member must agree.
  ['declare const x: Node<"f32"> | State<"f32">;', "x", "node"],
  ['declare const x: State<"f32"> | undefined;', "x", "state"],
  ['declare const x: State<"f32"> | Buffer<"f32">;', "x", "other"],
  // Intersections: the DSP member decides; conflicting brands do not.
  ['declare const x: Node<"f32"> & { readonly tag?: never };', "x", "node"],
  ['type S = State<"f32"> & { readonly tag?: never }; declare const x: S;', "x", "state"],
  ['declare const x: State<"f32"> & Buffer<"f32">;', "x", "other"],
  // Look-alikes and plain values stay `other`.
  ["declare function f<T>(x: T): T;", "f(1)", "other"],
  ["declare function g<T>(x: T): void; declare const t: unknown;", "t", "other"],
  ["interface Node { tag: 1 } declare const x: Node;", "x", "other"],
  ["class Buffer2 {} declare const x: Buffer2;", "x", "other"],
  ["type Param2 = { at(): number }; declare const x: Param2;", "x", "other"],
  ["declare const x: number;", "x", "other"],
] as const)("classifies by resolved declaration: %s → %s", (decls, expression, expected) => {
  expect(classifyResult(`${decls}\nconst result = ${expression};`)).toBe(expected);
});

test("classifies a bare type parameter by its constraint, and an unconstrained one as other", () => {
  const source = `function id<T extends Node<"f32">, U>(x: T, y: U) { const a = x; const b = y; return [a, b]; }`;
  const { checker, sourceFile } = buildProgram(source);
  const fn = sourceFile.statements[0] as ts.FunctionDeclaration;
  const [x, y] = fn.parameters.map((p) => p.name);
  expect(classify(checker, x!)).toBe("node");
  expect(classify(checker, y!)).toBe("other");
});

test.each([
  ["==", "then"],
  ["===", "then"],
  ["!=", "else"],
] as const)(
  "classifies an identifier narrowed to never by a %s comparison by its declared type (#259)",
  (op, branch) => {
    const source = `declare const note: Node<"i32">; declare const held: State<"i32">;
if (note ${op} held) { held; note; } else { held; note; }`;
    const { checker, sourceFile } = buildProgram(source);
    const ifStatement = sourceFile.statements.at(-1) as ts.IfStatement;
    const block = (
      branch === "then" ? ifStatement.thenStatement : ifStatement.elseStatement
    ) as ts.Block;
    const [held, note] = block.statements.map((s) => (s as ts.ExpressionStatement).expression);
    expect(checker.typeToString(checker.getTypeAtLocation(held!))).toBe("never");
    expect(classify(checker, held!)).toBe("state");
    expect(classify(checker, note!)).toBe("node");
  },
);

test("keeps a value declared never as other", () => {
  expect(classifyResult("declare const x: never;\nconst result = x;")).toBe("other");
});
