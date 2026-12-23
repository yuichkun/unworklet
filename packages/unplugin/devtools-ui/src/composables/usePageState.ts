import { inject, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import { getPanelRpc, type PanelRpc } from "../lib/rpc";

export type PageSnapshots<T> = { pages: Record<string, T>; revisions: Record<string, number> };
export const PAGE_SELECTION = "unworklet:page-id";

export function usePageState<T>(
  key: string,
  apply: (value: T | undefined) => void,
  connected?: (rpc: PanelRpc) => void,
): string {
  // A remount freezes the owner of held-note releases while the selector changes.
  const pageId = inject<Ref<string>>(PAGE_SELECTION, ref("")).value;
  let active = true;
  let unsubscribe: (() => void) | undefined;
  onBeforeUnmount(() => {
    active = false;
    unsubscribe?.();
  });
  onMounted(() => {
    const connect = async (): Promise<void> => {
      const rpc = await getPanelRpc();
      if (!active) return;
      const shared = await rpc.sharedState.get<PageSnapshots<T>>(key);
      if (!active) return;
      connected?.(rpc);
      let previous: unknown = Symbol();
      const update = (value: unknown): void => {
        const snapshots = value as PageSnapshots<T> | undefined;
        const revision = snapshots?.revisions?.[pageId];
        // Every update carries all pages; another page's update must not add history samples.
        if (revision !== undefined && revision === previous) return;
        previous = revision;
        apply(snapshots?.pages?.[pageId]);
      };
      update(shared.value());
      unsubscribe = shared.on("updated", update);
    };
    void connect().catch(() => {});
  });
  return pageId;
}
