import { createSharedState } from "@vitejs/devtools-kit/utils/shared-state";
import { expect, test, vi } from "vite-plus/test";
import { createApp, nextTick, ref } from "vue";

import { getPanelRpc, type PanelRpc } from "../lib/rpc";
import SignalsView from "./SignalsView.vue";

vi.mock("../lib/rpc", () => ({ getPanelRpc: vi.fn() }));
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await nextTick();
};
const node = (id: string, displayName: string) => ({
  id,
  displayName,
  ports: [{ name: "out", time: [0], freq: [0], rms: 0, peak: 0 }],
  memory: [],
  memoryBytes: 0,
});
const context = { sampleRate: 48000, baseLatencyMs: 0, outputLatencyMs: 0 };

test("instances of one processor keep separate port sections that leave with their node", async () => {
  const shared = createSharedState({
    initialValue: {
      pages: {
        p: {
          nodes: [
            node("n1", "lfo"),
            node("n2", "voice"),
            node("n3", "voice"),
            node("n4", "reverb"),
          ],
          context,
        },
      },
      revisions: { p: 1 },
    },
  });
  vi.mocked(getPanelRpc).mockResolvedValue({
    sharedState: { get: async () => shared },
  } as unknown as PanelRpc);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp(SignalsView);
  app.provide("unworklet:page-id", ref("p"));
  app.mount(root);
  const labels = () => [...root.querySelectorAll(".port-head-name")].map((e) => e.textContent);
  await flush();
  expect(labels()).toEqual(["lfo.out", "voice.out", "voice.out", "reverb.out"]);
  shared.mutate((draft) => {
    draft.pages.p.nodes = [node("n2", "voice"), node("n3", "voice")];
    draft.revisions.p = 2;
  });
  await flush();
  expect(labels()).toEqual(["voice.out", "voice.out"]);
  expect(root.querySelector(".view-meta")!.textContent).toContain("2 output ports");
  app.unmount();
  root.remove();
  const frame = vi.spyOn(window, "requestAnimationFrame");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(frame).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  frame.mockRestore();
  warn.mockRestore();
});
