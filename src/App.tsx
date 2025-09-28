// src/App.tsx
import { useEffect, useRef, useState } from "react";
import "./styles.css";

import {
  createBoardIfMissing,
  addNote,
  listenNotes,
  voteNote,
  addEdge,
  listenEdges,
} from "./lib/db";

// Robust import: grab whatever the module exports so missing default/named export won't crash
import * as WebXRSceneMod from "./ar/WebXRScene";
import { Web2DScene } from "./ar/Web2DScene";

import { makeNoteMesh } from "./ar/NoteMesh";
import type { NoteDoc } from "./types";
import * as THREE from "three";

import { applyPlanToWall } from "./lib/planApply";
import { clearAppliedPlan } from "./lib/clearAppliedPlan";

import { createBrowserSTT } from "./lib/stt";
import { createChunkRecorder } from "./lib/recorder";
import { sendChunkAndStore } from "./lib/uploadChunk";

import { listenTranscriptStream, TranscriptDoc } from "./lib/transcripts";
import { requestPlanGemini } from "./lib/aiPlanGemini";
import { listenLatestAIOutput, AIOutput } from "./lib/aiOutputs";

import { demoTranscripts, demoAI } from "./lib/demoData";

// ---------- Config ----------
const BOARD_ID = "demo";

// Resolve XR scene constructor safely
function getXRSceneCtor() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mod: any = WebXRSceneMod as any;
  return mod.WebXRScene || mod.default || mod;
}

export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const xrRef = useRef<any>(); // XR or 2D scene

  const [uid] = useState("local"); // no Firebase, just label as local
  const [status, setStatus] = useState("");
  const [linkMode, setLinkMode] = useState(false);
  const linkStartId = useRef<string | null>(null);

  const [tab, setTab] = useState<"Transcript" | "AI">("Transcript");
  const [aiOut, setAiOut] = useState<AIOutput | null>(null);

  // Notes/Edges render state
  const notesMap = useRef<Map<string, THREE.Object3D>>(new Map());
  const edgesMap = useRef<Map<string, THREE.Line>>(new Map());
  const noteIdByMesh = useRef<WeakMap<THREE.Object3D, string>>(new WeakMap());
  const raycaster = useRef(new THREE.Raycaster());

  // STT state
  const [engine, setEngine] = useState<"browser" | "server">("browser");
  const [browserPartial, setBrowserPartial] = useState("");
  const [browserLines, setBrowserLines] = useState<string[]>([]);
  const browserSttRef = useRef<ReturnType<typeof createBrowserSTT>>();
  const serverRecRef = useRef<ReturnType<typeof createChunkRecorder>>();
  const [serverRecording, setServerRecording] = useState(false);
  const [transcripts, setTranscripts] = useState<TranscriptDoc[]>([]);

  // ---------- ENV CHECK (Gemini key + full env dump) ----------
  const [geminiKeyLoaded, setGeminiKeyLoaded] = useState(false);
  useEffect(() => {
    const raw = (import.meta as any)?.env?.VITE_GEMINI_API_KEY || "";
    const hasKey = typeof raw === "string" && raw.trim().length > 0;
    setGeminiKeyLoaded(hasKey);
    console.log("[Gemini] Key present?", hasKey, "len:", hasKey ? raw.trim().length : 0);
    console.log("[Vite env dump]", import.meta.env); // verify .env.local pickup
  }, []);

  // ---------- Board boot ----------
  useEffect(() => {
    createBoardIfMissing(BOARD_ID);
  }, []);

  // localStorage based AI-output listener
  useEffect(() => listenLatestAIOutput(BOARD_ID, setAiOut), []);

  // Auto-enable ?demo=1
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("demo") === "1") loadDemo();
  }, []);

  // ---------- XR/2D start ----------
  async function startAR() {
    if (!canvasRef.current) return;

    const useXR =
      typeof (navigator as any).xr !== "undefined" && window.isSecureContext;

    let SceneCtor: any = Web2DScene;
    if (useXR) {
      try {
        const MaybeCtor = getXRSceneCtor();
        if (typeof MaybeCtor === "function") SceneCtor = MaybeCtor;
        else console.warn("[XR] WebXRScene missing a usable constructor; using Web2DScene.");
      } catch (e) {
        console.warn("[XR] Failed to resolve WebXRScene export; using Web2DScene.", e);
      }
    }

    xrRef.current = new SceneCtor(canvasRef.current);

    xrRef.current.onPlaceBoard = () => setStatus("Board placed. Tap to add notes.");
    xrRef.current.onPlaceNote = async (pose: any) => {
      const text = prompt("Note text?");
      if (!text) return;
      const note: NoteDoc = { text, color: "#FFD966", pose, size: 0.18, votes: 0 };
      await addNote(BOARD_ID, note);
    };

    try {
      await xrRef.current.startAR();
      setStatus(useXR ? "Tap to place the board." : "Click to place the board.");
    } catch (e) {
      alert((e as Error).message);
    }
  }

  // ---------- Notes subscription ----------
  useEffect(() => {
    if (!xrRef.current) return;
    const scene = xrRef.current.scene;
    const unsub = listenNotes(BOARD_ID, (id, data, type) => {
      if (type === "removed") {
        const m = notesMap.current.get(id);
        if (m) {
          scene.remove(m);
          notesMap.current.delete(id);
          noteIdByMesh.current.delete(m);
        }
        return;
      }
      let mesh = notesMap.current.get(id);
      if (!mesh) {
        mesh = makeNoteMesh(data.text, data.color, data.size, data.votes);
        notesMap.current.set(id, mesh);
        noteIdByMesh.current.set(mesh, id);
        scene.add(mesh);
      } else {
        (mesh as any)._noteRedraw?.(data.text, data.votes || 0);
      }
      mesh.position.set(...data.pose.position);
      (mesh as any).quaternion?.set?.(...data.pose.quaternion);
    });
    return () => unsub();
  }, [xrRef.current]);

  // ---------- Edges subscription (+ periodic)
  useEffect(() => {
    if (!xrRef.current) return;
    const scene = xrRef.current.scene;
    const tick = () => edgesMap.current.forEach((ln) => (ln as any)._update?.());
    const iv = setInterval(tick, 200);

    const unsub = listenEdges(BOARD_ID, (id, e, type) => {
      if (type === "removed") {
        const ln = edgesMap.current.get(id);
        if (ln) {
          scene.remove(ln);
          edgesMap.current.delete(id);
        }
        return;
      }
      const a = notesMap.current.get(e.from);
      const b = notesMap.current.get(e.to);
      if (!a || !b) return;
      let ln = edgesMap.current.get(id);
      if (!ln) {
        const geo = new THREE.BufferGeometry().setFromPoints([
          a.position.clone(),
          b.position.clone(),
        ]);
        const mat = new THREE.LineBasicMaterial({ transparent: true, opacity: 0.9 });
        ln = new THREE.Line(geo, mat);
        (ln as any)._update = () => {
          const arr = ln!.geometry.attributes.position.array as Float32Array;
          arr[0] = a.position.x; arr[1] = a.position.y; arr[2] = a.position.z;
          arr[3] = b.position.x; arr[4] = b.position.y; arr[5] = b.position.z;
          ln!.geometry.attributes.position.needsUpdate = true;
        };
        edgesMap.current.set(id, ln);
        scene.add(ln);
      }
      (ln as any)._update?.();
    });

    return () => { clearInterval(iv); unsub(); };
  }, [xrRef.current]);

  // ---------- Click handler: vote or link ----------
  useEffect(() => {
    const canvas = canvasRef.current; if (!canvas) return;
    const onClick = (ev: MouseEvent) => {
      if (!xrRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const nx = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = -(((ev.clientY - rect.top) / rect.height) * 2 - 1);
      const camera = (xrRef.current as any).renderer?.xr?.getCamera?.() || xrRef.current.camera;
      raycaster.current.setFromCamera({ x: nx, y: ny }, camera);
      const objects = Array.from(notesMap.current.values());
      const hits = raycaster.current.intersectObjects(objects, false);
      if (!hits.length) return;
      const mesh = hits[0].object as THREE.Object3D;
      const id = noteIdByMesh.current.get(mesh); if (!id) return;

      if (!linkMode) voteNote(BOARD_ID, id, 1);
      else {
        if (!linkStartId.current) { linkStartId.current = id; setStatus("Link: pick a target note"); }
        else if (linkStartId.current !== id) { addEdge(BOARD_ID, linkStartId.current, id); linkStartId.current = null; setStatus("Linked."); }
      }
    };
    canvas.addEventListener("click", onClick);
    return () => canvas.removeEventListener("click", onClick);
  }, [linkMode]);

  // ---------- Transcript (localStorage) ----------
  useEffect(() => listenTranscriptStream(BOARD_ID, setTranscripts), []);

  // Browser STT (Web Speech, auto-restart)
  function toggleBrowserSTT() {
    if (!browserSttRef.current) {
      browserSttRef.current = createBrowserSTT({
        onPartial: setBrowserPartial,
        onFinal: (t) => setBrowserLines((prev) => [...prev.slice(-20), t]),
        onError: (e) => alert(e.message),
      });
      // auto-restart while toggled on
      (browserSttRef.current as any).rec.onend = () => {
        if ((window as any)._browserSttOn) (browserSttRef.current as any).start();
      };
    }
    const stt = browserSttRef.current;
    if (!stt.available) return alert("Web Speech API not available");
    const on = (window as any)._browserSttOn ?? false;
    if (!on) { stt.start(); (window as any)._browserSttOn = true; }
    else { stt.stop(); (window as any)._browserSttOn = false; setBrowserPartial(""); }
  }

  // Server STT (stub, still writes to localStorage via /lib/uploadChunk if you keep it)
  async function startServerSTT() {
    if (!serverRecRef.current) {
      serverRecRef.current = createChunkRecorder((blob) => sendChunkAndStore(BOARD_ID, blob));
    }
    await serverRecRef.current.start();
    setServerRecording(true);
  }
  function stopServerSTT() { serverRecRef.current?.stop(); setServerRecording(false); }

  // ---------- Gemini Plan ----------
  async function summarizeNow() {
    try {
      setStatus("Generating plan...");
      const out = await requestPlanGemini(BOARD_ID, 10);
      setAiOut(out);
      setStatus("Plan generated.");
      setTab("AI");
    } catch (e: any) {
      alert(e.message || "plan failed");
    }
  }

  // ---------- Demo ----------
  function loadDemo() {
    setStatus("Demo mode loaded.");
    setTranscripts(demoTranscripts as any);
    setAiOut(demoAI);
    setTab("AI");
  }

  // ---------- Exports ----------
  function exportTranscriptJSON() {
    if (!transcripts.length && !browserLines.length) return alert("No transcript to export");
    const combined = [
      ...browserLines.map((text, idx) => ({ id: `b${idx}`, text })),
      ...transcripts.map((t) => ({ id: (t as any).id ?? crypto.randomUUID(), text: (t as any).text ?? String(t) })),
    ];
    const blob = new Blob([JSON.stringify(combined, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `transcript_${BOARD_ID}.json`; a.click();
    URL.revokeObjectURL(url);
  }

  function exportTranscriptMD() {
    if (!transcripts.length && !browserLines.length) return alert("No transcript to export");
    const combined = [
      ...browserLines.map((text) => text),
      ...transcripts.map((t) => (t as any).text ?? String(t)),
    ];
    const md = combined.map((line, i) => `${i + 1}. ${line}`).join("\n");
    const blob = new Blob([md], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `transcript_${BOARD_ID}.md`; a.click();
    URL.revokeObjectURL(url);
  }

  function clearTranscript() {
    setTranscripts([]); setBrowserLines([]); setBrowserPartial("");
    localStorage.removeItem(`transcripts_${BOARD_ID}`);
    setStatus("Transcript cleared.");
  }

  function exportFullReport() {
    let md = "# Hackathon Session Report\n\n";
    md += "## Transcript\n";
    const combined = [
      ...browserLines.map((text, idx) => `${idx + 1}. ${text}`),
      ...transcripts.map((t, i) => `${browserLines.length + i + 1}. ${(t as any).text ?? String(t)}`),
    ];
    md += combined.join("\n") || "(none)"; md += "\n\n";

    md += "## AI Summary\n";
    md += aiOut?.summary_md || "(no summary yet)"; md += "\n\n";

    md += "## Workplan\n";
    if (aiOut?.workplan?.tasks?.length) {
      md += aiOut.workplan.tasks
        .map((t: any) => `- [${t.priority || "P1"}] **${t.title}**${t.owner ? ` — ${t.owner}` : ""}${t.eta ? ` (${t.eta})` : ""}`)
        .join("\n");
    } else md += "(no tasks)";
    md += "\n\n";

    md += "## Workflow Edges\n";
    if (aiOut?.workflow_edges?.length) {
      md += aiOut.workflow_edges.map((e: any) => `- ${e.from} → ${e.to} (${e.kind || "follows"})`).join("\n");
    } else md += "(no edges)";

    const blob = new Blob([md], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `full_report_${BOARD_ID}.md`; a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <>
      <div className="header">
        <button className="primary" onClick={startAR}>Start AR</button>
        <button onClick={() => setLinkMode((m) => !m)}>{linkMode ? "Exit Link Mode" : "Link Mode"}</button>
        <button onClick={summarizeNow}>Summarize Now</button>

        <select value={engine} onChange={(e) => setEngine(e.target.value as any)}>
          <option value="server">Server STT (Stub)</option>
          <option value="browser">Browser STT (Web Speech)</option>
        </select>

        {engine === "server" ? (
          <button onClick={serverRecording ? stopServerSTT : startServerSTT}>
            {serverRecording ? "Stop Mic" : "Start Mic"}
          </button>
        ) : (
          <button onClick={toggleBrowserSTT}>Toggle Browser STT</button>
        )}

        <button onClick={loadDemo}>Demo Mode</button>

        <span className="badge">uid: {uid}</span>
        <span className="badge">{status}</span>
        <span className="badge">{geminiKeyLoaded ? "Gemini ✅" : "Gemini key missing ⚠️"}</span>
      </div>

      <div className="panel">
        <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
          <button onClick={() => setTab("Transcript")} className={tab === "Transcript" ? "primary" : ""}>Transcript</button>
          <button onClick={() => setTab("AI")} className={tab === "AI" ? "primary" : ""}>AI Plan</button>
        </div>

        {tab === "Transcript" ? (
          engine === "browser" ? (
            <>
              <b>Live Transcript</b>
              <div className="log">{browserPartial}</div>
              <hr />
              <b>Recent Lines</b>
              <div className="log">
                {browserLines.map((l, i) => (<div key={i}>• {l}</div>))}
                {transcripts.slice(-10).map((t, i) => (<div key={i}>• {(t as any).text ?? String(t)}</div>))}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <button onClick={exportTranscriptJSON}>Export JSON</button>
                <button onClick={exportTranscriptMD}>Export Markdown</button>
                <button onClick={clearTranscript}>Clear Transcript</button>
              </div>
            </>
          ) : (
            <>
              <b>Server Transcript (latest chunks)</b>
              <div className="log">
                {transcripts.slice(-10).map((t, i) => (<div key={i}>• {(t as any).text ?? String(t)}</div>))}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                <button onClick={exportTranscriptJSON}>Export JSON</button>
                <button onClick={exportTranscriptMD}>Export Markdown</button>
                <button onClick={clearTranscript}>Clear Transcript</button>
              </div>
            </>
          )
        ) : (
          <>
            <b>AI Summary</b>
            <div className="log" style={{ whiteSpace: "pre-wrap", maxHeight: 200 }}>
              {aiOut?.summary_md || "(no summary yet)"}
            </div>

            <div style={{ display: "flex", gap: 8, margin: "8px 0" }}>
              <button
                onClick={() =>
                  aiOut && xrRef.current
                    ? applyPlanToWall(BOARD_ID, xrRef.current as any, aiOut)
                    : alert("Place the board and generate a plan first.")
                }
              >
                Apply to Wall
              </button>
              <button onClick={exportFullReport}>Export Full Report</button>
              <button
                onClick={() => {
                  clearAppliedPlan(BOARD_ID);
                  setStatus("Cleared AI notes/edges.");
                }}
              >
                Clear Applied Plan
              </button>
            </div>

            <hr />
            <b>Workplan</b>
            <div
              className="lanes"
              style={{
                display: "flex",
                gap: "1rem",
                alignItems: "flex-start",
                overflowX: "auto",
                padding: "0.5rem 0",
              }}
            >
              {(aiOut?.workplan?.lanes?.length ? aiOut.workplan.lanes : ["Tasks"]).map((lane) => (
                <div
                  key={lane}
                  style={{
                    minWidth: "180px",
                    background: "#111",
                    border: "1px solid #333",
                    borderRadius: "0.5rem",
                    padding: "0.5rem",
                  }}
                >
                  <b style={{ display: "block", marginBottom: "0.5rem" }}>{lane}</b>
                  {aiOut?.workplan?.tasks
                    ?.filter((t: any) => !lane || t.lane === lane || (!t.lane && lane === "Tasks"))
                    .map((t: any, i: number) => (
                      <div
                        key={i}
                        style={{
                          background: "#222",
                          padding: "0.5rem",
                          borderRadius: "0.25rem",
                          marginBottom: "0.5rem",
                          fontSize: "0.9rem",
                        }}
                      >
                        <div>[{t.priority || "P1"}] {t.title}</div>
                        {t.owner && (<div style={{ opacity: 0.7 }}>👤 {t.owner}</div>)}
                        {t.eta && (<div style={{ opacity: 0.7 }}>⏱ {t.eta}</div>)}
                      </div>
                    ))}
                </div>
              ))}
            </div>

            <hr />
            <b>Workflow Edges</b>
            <div className="log" style={{ maxHeight: 150, overflow: "auto" }}>
              {aiOut?.workflow_edges?.length
                ? aiOut.workflow_edges.map((e: any, i: number) => (
                    <div key={i}>• {e.from} → {e.to} ({e.kind || "follows"})</div>
                  ))
                : "(no edges)"}
            </div>
          </>
        )}
      </div>

      <canvas ref={canvasRef} style={{ width: "100vw", height: "100vh" }} />
    </>
  );
}
