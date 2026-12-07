/**
 * The editor entry point: a TypeScript language-service plugin that makes
 * `.uwk.ts` files type-check through their desugared virtual code. Adding it to a
 * `tsconfig.json` is the whole setup — each virtual module declares its own
 * authoring names, so no `files` / `types` entry is needed and no `// @ts-nocheck`:
 *
 * ```jsonc
 * {
 *   "compilerOptions": {
 *     "plugins": [{ "name": "@unworklet/lang/typescript-plugin" }]
 *   }
 * }
 * ```
 *
 * VS Code users also select "Use Workspace Version" of TypeScript so the editor
 * loads the plugin. The same module powers a `tsc`-style CLI via Volar's program
 * proxy; see {@link createUwkLanguagePlugin}.
 */

import { createLanguageServicePlugin } from "@volar/typescript/lib/quickstart/createLanguageServicePlugin.js";

import { createUwkLanguagePlugin } from "./ide/languagePlugin.ts";

export default createLanguageServicePlugin((ts) => ({
  languagePlugins: [createUwkLanguagePlugin(ts)],
}));
