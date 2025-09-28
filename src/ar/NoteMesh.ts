import * as THREE from 'three';

function drawNote(text: string, votes: number, color = '#FFD966', sizePx = 256){
  const c = document.createElement('canvas'); c.width = c.height = sizePx;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = color; ctx.fillRect(0,0,sizePx,sizePx);
  ctx.fillStyle = '#222'; ctx.font = 'bold 24px Inter, Arial';
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  const pad = 16, maxW = sizePx - pad*2, lineH = 28; let y = pad, line = '';
  for (const w of text.split(/\s+/)){
    const t = line ? line+' '+w : w;
    if (ctx.measureText(t).width > maxW){ ctx.fillText(line, pad, y); y += lineH; line = w; }
    else line = t;
  }
  if (line) ctx.fillText(line, pad, y);
  // vote badge
  ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillRect(sizePx-92, 8, 84, 30);
  ctx.fillStyle = '#ffd166'; ctx.font = 'bold 20px Inter, Arial'; ctx.textAlign='right';
  ctx.fillText(`⭐ ${votes}`, sizePx-12, 12);
  return new THREE.CanvasTexture(c);
}

export function makeNoteMesh(text: string, color = '#FFD966', sideMeters = 0.18, votes = 0){
  const tex = drawNote(text, votes, color);
  const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true });
  const geo = new THREE.PlaneGeometry(sideMeters, sideMeters);
  const mesh = new THREE.Mesh(geo, mat);
  (mesh as any)._noteRedraw = (t:string, v:number) => {
    const nt = drawNote(t, v, color);
    (mat.map as THREE.Texture)?.dispose();
    mat.map = nt; mat.needsUpdate = true;
  };
  mesh.rotateX(-0.02);
  return mesh;
}
