/**
 * The plugin makes its dev server cross-origin isolated by default (COOP
 * `same-origin` + COEP `credentialless`) so `SharedArrayBuffer` — unworklet's fast
 * main↔worklet transport — works with no app config. `credentialless` is the
 * least-breaking isolation level (cross-origin subresources still load, without
 * credentials). `crossOriginIsolation: false` opts out, and an app that serves its
 * own COOP/COEP (in any letter case, for dev or for preview) is left untouched.
 * Production headers are the app server's job; `vite preview` gets the same
 * isolation so SAB behaves the same when checking a build.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveConfig } from "vite-plus";
import { expect, test } from "vite-plus/test";

import unworklet from "./index.ts";

/** The headers the real Vite resolves for the dev server and for `vite preview`. */
const resolvedHeaders = async (
  userConfig: Record<string, unknown>,
): Promise<{ server: Record<string, string>; preview: Record<string, string> }> => {
  const root = mkdtempSync(join(tmpdir(), "unworklet-coi-"));
  try {
    const config = await resolveConfig(
      { ...userConfig, root, configFile: false, logLevel: "silent", plugins: [unworklet()] },
      "serve",
    );
    return {
      server: { ...config.server.headers } as Record<string, string>,
      preview: { ...config.preview.headers } as Record<string, string>,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

type ConfigHook = (
  this: unknown,
  userConfig: Record<string, unknown>,
  env: { command: string; mode: string },
) =>
  | {
      define?: Record<string, string>;
      server?: { headers?: Record<string, string> };
      preview?: { headers?: Record<string, string> };
    }
  | undefined;

const callConfig = (
  command: string,
  options?: Parameters<typeof unworklet>[0],
  userConfig: Record<string, unknown> = {},
):
  | {
      define?: Record<string, string>;
      server?: { headers?: Record<string, string> };
      preview?: { headers?: Record<string, string> };
    }
  | undefined => {
  const hook = unworklet(options).config;
  if (typeof hook !== "function") throw new Error("config hook is not a plain function");
  return (hook as unknown as ConfigHook).call(null, userConfig, { command, mode: "development" });
};

test("the dev and preview servers are cross-origin isolated by default", async () => {
  const { server, preview } = await resolvedHeaders({});
  for (const headers of [server, preview]) {
    expect(headers["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(headers["Cross-Origin-Embedder-Policy"]).toBe("credentialless");
  }
});

test("crossOriginIsolation: false leaves the dev and preview headers untouched", () => {
  const config = callConfig("serve", { crossOriginIsolation: false });
  expect(config?.server).toBeUndefined();
  expect(config?.preview).toBeUndefined();
});

test("an app's own COOP/COEP header is respected, not overridden", () => {
  const config = callConfig("serve", undefined, {
    server: { headers: { "Cross-Origin-Embedder-Policy": "require-corp" } },
  });
  // The app set COEP itself — the plugin must not hand back a clobbering value …
  expect(config?.server?.headers?.["Cross-Origin-Embedder-Policy"]).toBeUndefined();
  // … but still fills in the COOP the app left unset.
  expect(config?.server?.headers?.["Cross-Origin-Opener-Policy"]).toBe("same-origin");
});

test("an app supplying both isolation headers receives no replacement server configuration", () => {
  const config = callConfig("serve", undefined, {
    server: {
      headers: {
        "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
        "Cross-Origin-Embedder-Policy": "require-corp",
      },
    },
  });
  expect(config?.server).toBeUndefined();
  expect(config?.preview).toBeUndefined();
  expect(config?.define).toMatchObject({
    __UNWORKLET_DEVTOOLS__: "true",
    __UNWORKLET_SELFCHECK__: "true",
  });
});

test("production builds disable developer instrumentation with either isolation choice", () => {
  for (const crossOriginIsolation of [true, false]) {
    const config = callConfig("build", { crossOriginIsolation });
    expect(config?.define).toEqual({
      __UNWORKLET_DEVTOOLS__: "false",
      __UNWORKLET_SELFCHECK__: "false",
    });
  }
});

test("an app's isolation headers are recognised whatever their letter case", () => {
  // HTTP header names are case-insensitive; Vite forwards `server.headers` as
  // written, so a lowercase app header must still count as the app's own value.
  const config = callConfig("serve", undefined, {
    server: {
      headers: {
        "cross-origin-embedder-policy": "require-corp",
        "cross-origin-opener-policy": "same-origin-allow-popups",
      },
    },
  });
  expect(config?.server).toBeUndefined();
  expect(config?.preview).toBeUndefined();
});

test("an app's own preview headers are respected, not overridden", () => {
  const config = callConfig("serve", undefined, {
    preview: {
      headers: {
        "Cross-Origin-Embedder-Policy": "require-corp",
        "cross-origin-opener-policy": "same-origin-allow-popups",
      },
    },
  });
  // The dev server is still isolated by default …
  expect(config?.server?.headers).toEqual({
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
  });
  // … but nothing the app set for preview is replaced.
  expect(config?.preview).toBeUndefined();
});

test("preview headers fill only what the app's own preview headers leave unset", () => {
  const config = callConfig("serve", undefined, {
    preview: { headers: { "Cross-Origin-Embedder-Policy": "require-corp" } },
  });
  expect(config?.preview?.headers).toEqual({ "Cross-Origin-Opener-Policy": "same-origin" });
});

test("without app preview headers, preview inherits the resolved dev headers", () => {
  // Vite resolves `preview.headers ?? server.headers`. Returning a partial
  // `preview.headers` would cut off that fallback and drop the app's own
  // `server.headers` from preview, so the plugin leaves `preview` unset.
  const config = callConfig("serve", undefined, {
    server: { headers: { "Cross-Origin-Embedder-Policy": "require-corp" } },
  });
  expect(config?.server?.headers).toEqual({ "Cross-Origin-Opener-Policy": "same-origin" });
  expect(config?.preview).toBeUndefined();
});

test("resolved dev and preview headers keep every isolation value the app set", async () => {
  const lowercase = {
    "cross-origin-embedder-policy": "require-corp",
    "cross-origin-opener-policy": "same-origin-allow-popups",
  };
  // Lowercase dev headers: the dev server and the inherited preview keep them.
  expect(await resolvedHeaders({ server: { headers: lowercase } })).toEqual({
    server: lowercase,
    preview: lowercase,
  });
  // Explicit preview headers: preview keeps them, dev is isolated by default.
  const explicitPreview = {
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  };
  expect(await resolvedHeaders({ preview: { headers: explicitPreview } })).toEqual({
    server: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    },
    preview: explicitPreview,
  });
  // One dev header set: preview inherits it together with the filled-in one.
  const partial = await resolvedHeaders({
    server: { headers: { "Cross-Origin-Embedder-Policy": "require-corp" } },
  });
  for (const headers of [partial.server, partial.preview]) {
    expect(headers).toEqual({
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Opener-Policy": "same-origin",
    });
  }
});
