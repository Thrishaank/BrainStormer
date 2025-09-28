// src/lib/aiPlanGemini.ts
export async function requestPlanGemini(boardId: string, windowMinutes = 10) {
  const transcriptKey = `transcripts_${boardId}`;
  const transcripts = JSON.parse(localStorage.getItem(transcriptKey) || "[]");

  const recent = transcripts.slice(-30).map((t: any) => t.text || String(t)).join("\n");

  const prompt = `
You are an AI assistant summarizing a hackathon brainstorm.
Transcript:
${recent}

Return JSON with:
{
  "summary_md": "markdown summary",
  "workplan": {
    "lanes": ["Frontend","Backend","Misc"],
    "tasks": [
      {"title":"...", "priority":"P1","owner":"Alice","eta":"1d","lane":"Frontend"}
    ]
  },
  "workflow_edges":[{"from":"...","to":"...","kind":"depends"}]
}`;

  const apiKey = import.meta.env.VITE_GEMINI_API_KEY;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }]}],
    }),
  });

  if (!res.ok) throw new Error(`Gemini error: ${res.status}`);
  const data = await res.json();
  const txt = data.candidates?.[0]?.content?.parts?.[0]?.text || "";

  // Try JSON parse
  let json;
  try {
    const match = txt.match(/```json([\s\S]*?)```/);
    json = match ? JSON.parse(match[1]) : JSON.parse(txt);
  } catch {
    json = { summary_md: txt };
  }

  localStorage.setItem(`aiout_${boardId}`, JSON.stringify(json));
  return json;
}
