# AGENTS.md

Guidance for AI agents working on unworklet itself.

> **Using unworklet (not contributing to it)?** This file is the _contributor /
> implementation_ contract. If you are an AI agent helping someone _build with_
> unworklet, the consumer-facing entry points are:
>
> - Package READMEs with the exact call forms:
>   [`packages/core/README.md`](./packages/core/README.md),
>   [`packages/unplugin/README.md`](./packages/unplugin/README.md),
>   [`packages/lang/README.md`](./packages/lang/README.md),
>   [`packages/offline/README.md`](./packages/offline/README.md),
>   [`packages/test/README.md`](./packages/test/README.md).
> - [`skills/unworklet/SKILL.md`](./skills/unworklet/SKILL.md) — the same surface as an
>   agent skill, installable into any client with
>   `npx skills add https://github.com/yuichkun/unworklet/tree/main/skills/unworklet`.

## What this repository is

`unworklet` — a TypeScript-first framework for declarative Audio Worklet DSP, compiled to WebAssembly. It is published: five packages ship from `packages/`, versioned in lockstep (see `RELEASE.md`).

## Everything here is public

People who have never met the maintainers read this repository and its GitHub pages, often with their own AI, to decide whether to use unworklet, trust it or build on it. This covers code, comments, docs, tests, commit messages, pull requests, issues and release notes.

- Write in English.
- Write what a reader can understand and check with this repository and pages anyone can open. Do not link to, name or number anything else, such as a private tracker's issue, a private note, a chat, an AI session or a file on your machine. Write what it says instead, or leave it out.
- unworklet serves every project the same way. Give reasons that hold for any processor and any host, such as "an AudioContext can run at any sample rate", not the needs of one product. Projects that use unworklet, such as [den](https://github.com/yuichkun/den), may appear as examples. Do not name other products or repositories of the maintainers' company.
- Do not write what someone sent in private, or a maintainer's real name. Say "a maintainer", or mention a GitHub account.

## Delete or simplify first

Before adding anything — code, tests, docs, tooling, or spec — check whether the goal can be met by deleting or simplifying what already exists. Check work against the feature's original intent (`docs/decisions-log.md`); work outside that intent is a candidate to drop, not to perfect.

## Source of truth

- **The implementation is the truth about behaviour.** There is no separate specification to defer to. A design-time spec drove the v1.0.0 build and was deleted once the implementation shipped and was verified against reality — an unverified second description of the same behaviour can only drift. Recover it from git history at the `v0.1.0` tag if you need the archaeology.
- **`skills/unworklet/`** is the authoritative _description_ of that behaviour, and the only one kept honest: it is the guide consumers' agents read, its examples compile in CI, and it is re-verified by building real projects from it alone. If you change behaviour, change it there in the same commit.
- **Guide source references** use ``[cite: path :: `unique source excerpt`]`` (the
  excerpt is a single Markdown code span). Prefer a declaration or distinctive
  expression; CI requires one match after whitespace normalization. Use a full
  repository-relative path for source citations. Unmarked whole-file evidence
  uses full `packages/`, `examples/`, or `scripts/` paths, or the root `README.md`.
  The gate validates those paths and explicit citation markers; it does not infer
  source-citation intent from bare consumer filenames in prose. Within source
  citations, numeric locations, shortened paths, missing files, and missing or
  ambiguous excerpts must not substitute for checkable evidence. Run `vp test run --root scripts
--config vite.config.ts guide-cite` after editing citations. This gate checks
  reference locations, not whether a prose claim is semantically correct.
- **`docs/`** is history only — `decisions-log.md` for why a question was settled the way it was, and the RFCs. Neither describes current behaviour, so neither can contradict it. Do not treat either as a contract.
- **Citations of the form `01-dsl.md §5` / `05-client.md §2.6`, in source comments and in the kept `docs/` files, point at those deleted chapters.** They are provenance — "this shape was decided there" — not claims about how the code behaves today, which is why they were left in place rather than scrubbed. Read one as history; recover the chapter with `git show v0.1.0:docs/01-dsl.md` if you need it. Never treat one as a specification to conform to, and do not add new ones.
- If a change requires a decision nobody has made, **stop and surface it** rather than inventing one.

## Integrity anchor: it runs (HARD CONTRACT)

The full surface of unworklet — every primitive, declaration, and main-side method — is anchored by things that **execute**, not by prose:

- **`packages/offline/src/canonical.test.ts`** — realistic end-to-end processors rendered through `renderOffline` and asserted on behaviour.
- **`examples/demo`** — the same shapes driven through the real plugin pipeline in a browser, plus its offline-render tests.
- **`examples/demo/src/sound-checks.render.test.ts`** — one second of sound for every public DSP operation and every demo example, compared against the WAV goldens in `examples/demo/src/__goldens__/` within `1e-5`. When a change is meant to alter a sound, run `vp run sound-checks:update` in `examples/demo` and commit the changed WAV files; an unexplained golden change is a regression.
- **`packages/offline/src/docs-examples.test.ts`** — every complete processor example in the READMEs and the Skill is extracted from the markdown and compiled, so a documented example cannot rot into something that no longer builds.

A markdown set of canonical examples used to hold this role, which meant the anchor could silently disagree with the code. It was deleted for that reason. The rule that replaces it:

**Any change to the public surface must leave those three green, and must land with the corresponding change to `skills/unworklet/` in the same commit.** If a realistic example becomes awkward to express — workarounds, apologetic comments, a concept the author now has to re-learn — the change is the wrong shape regardless of how clean it looks in isolation. Say so and surface it rather than absorbing the awkwardness.

## Public surface changes (HARD CONTRACT)

The library is published, so the surface is a contract with people who already installed it.

1. **No shape you intend to fix later.** Public types, argument shapes, and return shapes ship as their final form. A temporary shape becomes someone's code.
2. **Breaking changes are deliberate and versioned, never incidental.** Removing or narrowing a public type, moving a peer-dependency requirement, or making a check start failing builds it used to pass are all breaking. Pre-1.0 they force the minor, because `^0.x.y` resolves `0.x.*` and refuses `0.(x+1).0` — see `RELEASE.md`. Record them in `CHANGELOG.md` with the migration a consumer has to perform.
3. **Additive by default.** Prefer a shape that widens what is accepted over one that invalidates existing code.

## Build, test, and lint — Vite+ only

This project uses [Vite+](https://viteplus.dev). All workflows go through `vp`. **Never invoke `npm`, `pnpm`, `yarn`, or `npx` directly** — not in shell, not in scripts, not in CI config, not in test-plan commands.

The workspace root owns the `vite-plus` development dependency. Package and demo
configs import it from that shared installation: separate copies with different
peer dependencies create distinct Vitest collectors and break aggregated tests.

| Action                                                                          | Command                                                        |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Install deps                                                                    | `vp install` (alias `vp i`)                                    |
| Setup git hooks (one-time; runs `vp check --fix` on staged files at pre-commit) | `vp config`                                                    |
| Add a dep                                                                       | `vp add <pkg>` (dev: `vp add -D <pkg>`)                        |
| Remove a dep                                                                    | `vp remove <pkg>` (aliases `vp rm`, `vp un`, `vp uninstall`)   |
| Update / outdated / list / why / info                                           | `vp update` / `vp outdated` / `vp list` / `vp why` / `vp info` |
| Dev server                                                                      | `vp dev`                                                       |
| Build                                                                           | `vp build`                                                     |
| Library pack                                                                    | `vp pack`                                                      |
| Tests                                                                           | `vp test`                                                      |
| Combined typecheck + lint + format                                              | `vp check` (auto-fix: `vp check --fix`)                        |
| Run a `package.json` script                                                     | `vp run <script>`                                              |
| One-off tool                                                                    | `vp dlx <pkg>` (replaces `npx`)                                |
| One-off local binary                                                            | `vp exec <binary>`                                             |

There is no `vp typecheck`, `vp tsc`, `vp vitest`, or `vp oxlint`. `vp check` covers all gates and `vp test` runs Vitest under the hood.

**Critical gotcha:** `vp dev` / `vp build` / `vp test` / `vp lint` / `vp fmt` / `vp check` always invoke the Vite+ built-in tool, NOT a same-named script in `package.json`. If `package.json` defines its own `dev` (e.g. chaining multiple processes), invoke it as `vp run dev`.

If unsure of the Vite+ equivalent for a task, consult `node_modules/vite-plus/AGENTS.md` (when installed) or fetch <https://viteplus.dev>. Falling back to `npm` / `pnpm` because something is uncertain is never acceptable.

### Imports

Do not install `vitest`, `oxlint`, `oxfmt`, `tsdown`, or `vite` directly — they are wrapped by Vite+. Import from `vite-plus`:

- `import { defineConfig } from 'vite-plus'`
- `import { expect, test, vi } from 'vite-plus/test'`

If existing code imports from `vitest` or `vite`, treat that as a bug to fix.

### Validation loop

After any change:

```sh
vp check
vp test
```

Both must pass before declaring work complete.

## Testing policy (HARD CONTRACT)

unworklet is developed with **TDD**. Write comprehensive behavior-based test cases before filling in the implementation. The path of writing implementation first and adding tests afterward is treated as a violation — if a violating commit must land, it requires a follow-up task to resolve it.

### Coverage gate

- **Branch coverage must be 98% or above, enforced per package.** CI fails if any single package drops below the threshold.
- Provider: standard Vitest (`@vitest/coverage-v8`). Set `test.coverage.thresholds.branches` to `98` in each package's `vite.config.ts`.
- No requirements on line / function / statement coverage — branches only.

The per-package CI command is `vp test run --coverage`, run from each package
directory with `--maxWorkers=2`. Lang runs four native file shards and enforces
the full threshold after native report merge in its independent required gate;
partial shards cannot satisfy that gate. DevTools UI coverage uses one worker. These V8 reports measure the Node-side suites, including
runtime helpers in files that also contain type declarations (for example,
`packages/core/src/compile/ast.ts`). They do not measure browser AudioWorklet
execution or code running in spawned CLI processes. The core browser projects
(`vite.browser.config.ts` and `vite.browser-postmessage.config.ts`) exercise real
SAB and postMessage transport separately; `packages/lang/src/unworklet-tsc.test.ts`
exercises the CLI in child processes. Those behavior checks complement the branch
gate; passing either one does not establish coverage in the other execution realm.

### Test placement

- Co-located `src/**/*.test.ts` files, placed next to the implementation file they test.
- Example: the test for `packages/core/src/compile/capture.ts` lives at `packages/core/src/compile/capture.test.ts`.
- The build artifact produced by `vp pack` (`dist/`) does not include `.test.ts` files (Vite+ default behavior).

### Coverage exclusions

- **Types-only files** (no functions or branches, e.g. `packages/core/src/types.ts`)
- **Public surface re-export hubs** (`index.ts` files that contain only `export` statements)
- **`experiments/*`** (learning PoCs, outside the main implementation)
- **`examples/*`** (consumer-facing samples; behavioral tests may be added, but they are outside the coverage gate scope)

List the applicable paths in `test.coverage.exclude` in each package's `vite.config.ts`.

### When a TDD-violating commit must land

- Obtain explicit approval from the human reviewer before the commit goes in.
- Immediately open a follow-up task to write behavior-based tests for the affected area and restore 98% branch coverage.
- Do not advance to the next phase while the follow-up task is still open.

## Code style

- **Comments**: prefer none. When required, explain _why_, never _what_ — the code already tells the reader what it does.
- **No change history** in comments or docs: describe the code as it is, not how it came to be. No "now handles …", "previously …", "the new X", "used to", "updated to", "legacy", "originally", "initially". Git history covers change tracking. The rule is about history, not vocabulary: "before" / "after" for the order of steps in the code ("read `m` before halving it") and `new` as an operator are fine.
- **Dead code**: delete it. No `_unused` rename hacks, no "removed because …" comments, no compatibility shims for unreachable cases.
- **No defensive code for impossible cases**. Trust internal callers and framework guarantees; validate only at system boundaries (user input, external APIs).
- **No premature abstractions**. Three similar lines beats a wrong helper.

## Boundaries

- Do not edit `docs/` to match the code. It is a historical record, not a description of current behaviour — rewriting history to match the present destroys the only thing it is for. Behaviour is described in `skills/unworklet/`; change that.
- Do not push to remote, open / close PRs, or perform shared-system actions without explicit approval.
- The emitted DSP must not allocate, grow memory, perform I/O, or use unbounded loops. Audio-thread transport must not block or wait for another thread; a single atomic try-acquire that skips publication on contention is allowed. These constraints are enforced in `packages/core/src/dsl/enforcement.test.ts`, transport tests, and the worklet-realm lint rules in the root `vite.config.ts`.
- **Explicit compatibility exception:** the `postMessage` fallback may allocate while receiving/recycling transferred buffers and delivering its control messages. It has no allocation-free or GC-free guarantee. Keep its frame pool bounded and its egress buffers/views/envelope reused during `process()`. This exception permits neither blocking nor unbounded DSP work, and does not weaken the emitted DSP contract. Describe this boundary in consumer guidance; do not claim the complete fallback audio thread is allocation-free.

## DevTools panel — recurring violations to avoid (HARD CONTRACT)

These 5 design directions were **explicitly rejected** by the reviewer. Treat them as permanently blocked — do not re-introduce them under refactor, plan revisions, or "wouldn't it be nice if..." arguments. Each entry carries the reason so the rule survives future re-evaluation.

1. **MediaRecorder for audio capture.** Reject. WebM is browser-internal; bug reports need to be openable in any DAW or audio tool. The only sanctioned recording path is `AnalyserNode` → main-thread ring buffer (10 s rolling) → in-house 16-bit signed PCM WAV encoder.
2. **Domain-specific layout baked into the framework UI** (e.g. polysynth "voice 8 grid", envelope chips, amp meter bars). Reject. unworklet does not interpret user domain; the panel surfaces declared `state.publish` / `buffer.publish` slots through type-driven representations + a switchable dropdown. Anything beyond that is user-land UI.
3. **Jump-to-source button in the Build errors modal.** Reject. The modal already shows the source snippet + line + Why + Fix. Opening an IDE adds a side step the audio engineer didn't ask for.
4. **Swap history panel for `replaceProcessor`.** Reject. `replaceProcessor` returns `ReplaceResult` synchronously, and the Q63 accumulation warning fires once. There is no need to model a history surface — framework does not orchestrate the swap (`docs/decisions-log.md` Q50).
5. **Time-travel debugging (= scrubbing to past sample state).** Reject. Cannot satisfy realtime invariants + IIR state cannot be deterministically rewound. Use the Record sub-tab to capture short windows for offline analysis instead.

If any of these proposals comes up again, the conversation stops until the proposer either argues why the rejection reason no longer applies, or the proposal is dropped.

## Mock data rule (HARD CONTRACT)

DevTools UI mocks are not decoration. They are the design contract that real composables get swapped into. Therefore every mock obeys three properties:

1. **Real-world**: drawn from the processors in `packages/offline/src/canonical.test.ts` and `examples/demo`, not invented for visual polish. Slot names, port names, capacities, sysex byte patterns reflect what an actual unworklet processor would declare.
2. **Diverse**: covers every published type the framework exposes (= `state.f32` / `state.i32` / `state.bool` + `buffer.f32` / `buffer.i32` / `buffer.bool` / `buffer.u8`) through natural use cases rather than padding one type across many slots.
3. **Integrated**: values move in causally-linked ways across nodes (= polysynth meter rises → limiter gain reduction increases → reverb wet meter trails behind). A mock that puts each slot on an independent random walk fails this rule.

When adding a new mock or replacing one, verify all three before treating it as ready. A "make it pretty for the screenshot" mock is rejected on the same grounds as a domain-specific layout — both let the framework pretend to understand the user's domain.
