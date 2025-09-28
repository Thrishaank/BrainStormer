// src/lib/aiOutputs.ts

export type AIOutput = {
  summary_md?: string;
  bullets?: string[];
  workplan?: {
    lanes?: string[];
    tasks?: Array<{
      id?: string;
      title: string;
      description?: string;
      owner?: string;
      eta?: string;
      priority?: "P0" | "P1" | "P2";
      lane?: string;
      dependsOn?: string[];
    }>;
  };
  workflow_edges?: Array<{ from: string; to: string; kind?: string }>;
  createdAt?: number; // epoch ms (optional, for sorting if you save multiples)
};

function aiKey(boardId: string) {
  return `ai_out_${boardId}`;
}

/**
 * Subscribe to the latest AI output stored in localStorage.
 * - Immediately calls `cb` with the current value (or null)
 * - Updates when:
 *   * localStorage changes (storage event, cross-tab)
 *   * your app dispatches `window.dispatchEvent(new CustomEvent("ai_out_updated", {detail:{boardId}}))`
 *   * polling fallback (same-tab updates that don't fire storage)
 */
export function listenLatestAIOutput(
  boardId: string,
  cb: (doc: AIOutput | null) => void
): () => void {
  const readNow = () => {
    const raw = localStorage.getItem(aiKey(boardId));
    if (!raw) {
      cb(null);
      return;
    }
    try {
      cb(JSON.parse(raw) as AIOutput);
    } catch {
      cb(null);
    }
  };

  // Initial emit
  readNow();

  // Cross-tab updates
  const onStorage = (e: StorageEvent) => {
    if (e.key === aiKey(boardId)) readNow();
  };
  window.addEventListener("storage", onStorage);

  // In-tab updates (from aiPlanGemini.saveAIOut)
  const onAiUpdated = (e: Event) => {
    const detail = (e as CustomEvent)?.detail;
    if (!detail || detail.boardId === boardId) readNow();
  };
  window.addEventListener("ai_out_updated" as any, onAiUpdated);

  // Polling fallback (helps if something updates without firing events)
  const iv = setInterval(readNow, 1500);

  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("ai_out_updated" as any, onAiUpdated);
    clearInterval(iv);
  };
}

/** Optional helper if you want to set AI output manually somewhere. */
export function setLatestAIOutput(boardId: string, data: AIOutput) {
  localStorage.setItem(aiKey(boardId), JSON.stringify(data));
  // Notify live listeners
  window.dispatchEvent(new CustomEvent("ai_out_updated", { detail: { boardId } }));
}
