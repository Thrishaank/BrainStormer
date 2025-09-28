// src/lib/aiPlanGemini.ts
// Local-storage based “AI Plan” generator using Google Gemini HTTP API.
// - Reads recent transcript from localStorage
// - Calls Gemini (if VITE_GEMINI_API_KEY is set) to produce summary + workplan + edges
// - Falls back to a lightweight heuristic plan if the key is missing
// - Saves result to localStorage and emits a custom event so your UI listeners update

export type AIOutput = {
  summary_md: string;
  workplan: {
    lanes?: string[];
    tasks: Array<{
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
  workflow_edges: Array<{ from: string; to: string; kind?: "blocks" | "follows" | "verifies" }>;
  confidence?: number;
};

// ---- Public API -------------------------------------------------------------

/** Main entry used by App.tsx */
export async function requestPlanGemini(boardId: string, windowMinutes = 10): Promise<AIOutput> {
  const transcript = readTranscriptWindow(boardId, windowMinutes);
  const notesTop = readTopNotes(boardId, 50);
  const modelKey = import.meta.env.VITE_GEMINI_API_KEY?.trim();

  if (!modelKey) {
    console.error(
      "❌ VITE_GEMINI_API_KEY is missing. Add it to your .env.local and restart Vite."
    );
    // fallback mode so demo still runs
    const out = fallbackHeuristicPlan(transcript, notesTop);
    saveAIOut(boardId, out);
    return out;
  }

  const out = await callGemini(modelKey, transcript, notesTop);
  saveAIOut(boardId, out);
  return out;
}

/** Optional helper if you want to fetch current AI output immediately */
export function getLatestAIOutput(boardId: string): AIOutput | null {
  const raw = localStorage.getItem(aiKey(boardId));
  return raw ? (JSON.parse(raw) as AIOutput) : null;
}

// ---- Internals -------------------------------------------------------------

function trKey(boardId: string) {
  return `transcripts_${boardId}`;
}
function notesKey(boardId: string) {
  return `notes_${boardId}`;
}
function aiKey(boardId: string) {
  return `ai_out_${boardId}`;
}

function readTranscriptWindow(boardId: string, windowMinutes: number): string {
  const raw = localStorage.getItem(trKey(boardId));
  if (!raw) return "";
  let rows: any[] = [];
  try { rows = JSON.parse(raw); } catch {}
  const now = Date.now();
  const windowMs = Math.max(1, windowMinutes) * 60_000;

  const withTs = rows.filter((r) => typeof r?.ts === "number");
  let sliced = rows;
  if (withTs.length >= 5) {
    sliced = rows.filter((r) => now - (r.ts ?? now) <= windowMs);
  } else {
    sliced = rows.slice(-100);
  }
  return sliced.map((r) => r.text).filter(Boolean).join("\n");
}

function readTopNotes(boardId: string, limit = 50): Array<{ text: string; votes?: number }> {
  const raw = localStorage.getItem(notesKey(boardId));
  if (!raw) return [];
  let rows: any[] = [];
  try { rows = JSON.parse(raw); } catch {}
  rows.sort((a, b) => (b.votes || 0) - (a.votes || 0));
  return rows.slice(0, limit).map((r) => ({ text: r.text, votes: r.votes }));
}

function saveAIOut(boardId: string, out: AIOutput) {
  localStorage.setItem(aiKey(boardId), JSON.stringify(out));
  window.dispatchEvent(new CustomEvent("ai_out_updated", { detail: { boardId } }));
}

// ---- Gemini Call -----------------------------------------------------------

async function callGemini(
  apiKey: string,
  transcript: string,
  notesTop: Array<{ text: string; votes?: number }> = []
): Promise<AIOutput> {
  const prompt = buildPrompt(transcript, notesTop);

  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=" +
    encodeURIComponent(apiKey);

  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.3, topP: 0.9, maxOutputTokens: 1200 },
  };

  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    console.error("Gemini API error:", r.status, t);
    return fallbackHeuristicPlan(transcript, notesTop);
  }
  const j = await r.json();
  const text: string =
    j?.candidates?.[0]?.content?.parts?.map((p: any) => p?.text || "").join("\n") || "";

  const parsed = extractJsonBlocks(text);
  const summaryMd = extractSectionMarkdown(text) || "No summary.";
  const workplan = parsed.workplan ?? { tasks: [], lanes: ["Tasks"] };
  const edges = parsed.workflow_edges ?? [];

  return { summary_md: summaryMd, workplan, workflow_edges: edges, confidence: 0.8 };
}

function buildPrompt(transcript: string, notesTop: Array<{ text: string; votes?: number }>) {
  const notesStr =
    notesTop?.length
      ? notesTop.map((n) => `- (${n.votes ?? 0}★) ${n.text}`).join("\n")
      : "(none)";
  return `
You are a hackathon brainstorming analyst.
Input includes a rolling transcript and top sticky-note ideas.

Top notes (by votes):
${notesStr}

Recent transcript (last ~window):
"""
${transcript || "(empty)"}
"""

Tasks:
1) Write an executive summary in 6–10 bullet points (markdown).
2) Produce a JSON "workplan" with fields:
   { "lanes": string[], "tasks": [ { "id?": string, "title": string, "description?": string, "owner?": string, "eta?": string, "priority?": "P0"|"P1"|"P2", "lane?": string, "dependsOn?": string[] } ] }
3) Produce a JSON "workflow_edges" as an array of { "from": string, "to": string, "kind?": "blocks"|"follows"|"verifies" }.
4) Prefer realistic 24–72h ETAs, leave owner blank if unknown.

Return format:
- First, the summary as markdown bullets.
- Then a fenced JSON block for workplan: \`\`\`json ... \`\`\`
- Then a fenced JSON block for workflow_edges: \`\`\`json ... \`\`\`
`;
}

function extractJsonBlocks(text: string): {
  workplan?: AIOutput["workplan"];
  workflow_edges?: AIOutput["workflow_edges"];
} {
  const codeBlocks = Array.from(text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)).map(
    (m) => m[1]
  );
  let workplan: any;
  let edges: any;
  for (const block of codeBlocks) {
    try {
      const obj = JSON.parse(block);
      if (obj?.tasks && Array.isArray(obj.tasks)) {
        workplan = obj;
      } else if (Array.isArray(obj) && obj.length && (obj[0].from || obj[0].to)) {
        edges = obj;
      }
    } catch {
      // skip invalid block
    }
  }
  return { workplan, workflow_edges: edges };
}

function extractSectionMarkdown(text: string): string {
  const i = text.indexOf("```");
  return i >= 0 ? text.slice(0, i).trim() : text.trim();
}

// ---- Fallback (no API key) -------------------------------------------------

function fallbackHeuristicPlan(
  transcript: string,
  notesTop: Array<{ text: string; votes?: number }>
): AIOutput {
  const top = notesTop.slice(0, 6).map((n) => n.text);
  const bullets = transcript.trim()
    ? [
        "We discussed project goals and constraints.",
        "Key ideas were proposed around AR sticky notes and workflow.",
        "Next steps include implementing core UI and validating flow.",
        "Risks: browser STT variability, layout in small spaces.",
        "Plan focuses on a demo-ready vertical slice.",
      ]
    : [
        "No recent transcript detected; using heuristic plan based on notes.",
        "Focus on producing a demo with tasks grouped by lanes.",
      ];

  const lanes = ["Frontend", "Backend", "AI"];
  const tasks = [
    { title: "AR/2D Board placement", priority: "P0", lane: "Frontend" },
    { title: "Sticky notes with voting", priority: "P1", lane: "Frontend" },
    { title: "Local transcript capture", priority: "P0", lane: "Backend" },
    { title: "Gemini summary & plan", priority: "P0", lane: "AI" },
    { title: "Apply plan to wall", priority: "P1", lane: "Frontend" },
  ];
  if (top.length) tasks.unshift({ title: `Incorporate: ${top[0]}`, priority: "P1", lane: "AI" });

  return {
    summary_md: bullets.map((b) => `- ${b}`).join("\n"),
    workplan: { lanes, tasks },
    workflow_edges: [
      { from: "AR/2D Board placement", to: "Sticky notes with voting", kind: "follows" },
      { from: "Local transcript capture", to: "Gemini summary & plan", kind: "blocks" },
      { from: "Gemini summary & plan", to: "Apply plan to wall", kind: "follows" },
    ],
    confidence: 0.5,
  };
}
