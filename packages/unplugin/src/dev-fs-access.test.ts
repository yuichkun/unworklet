import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createServer, type Plugin } from "vite-plus";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import unworklet from "./index.ts";

const repo = path.resolve(import.meta.dirname, "../../..");
const processorSource = `
import { audioOutput, defineProcessor, forSample } from "@unworklet/core";
export const tone = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "main" });
  return { process: () => forSample(i => out.ch(0).at(i).write(0.25)) };
});
`;

let base: string;
let root: string;
let outside: string;
let server: Awaited<ReturnType<typeof createServer>> | undefined;

const get = async (url: string): Promise<{ status: number; body: string }> => {
  const res = await fetch(new URL(url, server!.resolvedUrls!.local[0]));
  return { status: res.status, body: await res.text() };
};

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "uwk-fs-access-"));
  root = path.join(base, "app");
  outside = path.join(base, "outside");
  await mkdir(path.join(root, "node_modules/@unworklet"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(path.join(repo, "packages/core"), path.join(root, "node_modules/@unworklet/core"));
  await writeFile(path.join(root, "index.html"), '<script type="module" src="/main.ts"></script>');
  await writeFile(
    path.join(root, "main.ts"),
    'export { default } from "./tone.processor.ts?worklet";',
  );
  await writeFile(path.join(root, "tone.processor.ts"), processorSource);
  // An app module may import a processor that lives outside `server.fs.allow`.
  await symlink(path.join(root, "node_modules"), path.join(outside, "node_modules"));
  await writeFile(path.join(outside, "shared.processor.ts"), processorSource);
  await writeFile(
    path.join(root, "shared.ts"),
    'export { default } from "../outside/shared.processor.ts?worklet";',
  );
  await writeFile(path.join(root, ".env.local"), "export const leaked = 'SECRET_ENV_VALUE';\n");
  // Evaluating this file leaves a marker, so the test sees code execution directly.
  await writeFile(
    path.join(outside, "evil.mjs"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(path.join(outside, "executed"))}, "");
export const secret = "SECRET_OUTSIDE_VALUE";
`,
  );
  server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [unworklet() as Plugin],
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
      fs: { strict: true, allow: [root, repo] },
    },
    optimizeDeps: { noDiscovery: true },
    ssr: { external: ["@unworklet/core"] },
  });
  await server.listen();
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(base, { recursive: true, force: true });
});

test("a browser `?worklet` request cannot evaluate or read a file outside server.fs.allow", async () => {
  const evil = path.join(outside, "evil.mjs");
  const requests = [
    `${evil}?worklet`,
    `/@fs${evil}?worklet`,
    `/@id/__x00__unworklet:${evil}`,
    `/@id/__x00__unworklet-worklet:${evil}?v=00000000`,
    `${path.join(root, ".env.local")}?worklet`,
    `/.env.local?worklet`,
  ];
  for (const url of requests) {
    const { status, body } = await get(url);
    expect(body, url).not.toContain("SECRET_");
    expect(status, url).not.toBe(500);
  }
  expect(existsSync(path.join(outside, "executed"))).toBe(false);
});

test("`?worklet` imports written in app modules and requests for allowed files still load", async () => {
  const main = await get("/main.ts");
  expect(main.status).toBe(200);
  const virtualUrl = /from "([^"]*unworklet:[^"]*)"/.exec(main.body)?.[1];
  expect(virtualUrl).toBeDefined();
  const imported = await get(virtualUrl!);
  expect(imported.status).toBe(200);
  expect(imported.body).toContain("unworklet-worklet:");

  const shared = await get("/shared.ts");
  expect(shared.status).toBe(200);
  const sharedUrl = /from "([^"]*unworklet:[^"]*)"/.exec(shared.body)?.[1];
  expect(sharedUrl).toContain("outside/shared.processor.ts");
  const sharedImported = await get(sharedUrl!);
  expect(sharedImported.status).toBe(200);
  expect(sharedImported.body).toContain("unworklet-worklet:");

  const direct = await get("/tone.processor.ts?worklet");
  expect(direct.status).toBe(200);
  expect(direct.body).toContain("unworklet-worklet:");
});
