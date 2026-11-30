// Bespoke 3D spatial video-call & text-chat background for the Ka-College login screen.
// Floating frosted 3D video frames, typing/chat bubbles, and subtle signal arcs
// drifting in true perspective depth with smooth mouse-tilt parallax.
// Zero dependencies, dark + light theme aware, respects prefers-reduced-motion,
// and shuts off completely via window.stopLogin3D() as soon as the user logs in.
(function initLogin3D() {
  const canvas = document.getElementById("login-3d-canvas");
  if (!canvas) return;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let running = true;
  let rafId = null;
  let width = 0;
  let height = 0;
  let dpr = 1;

  // Smooth damped pointer parallax (-1..1)
  let targetX = 0;
  let targetY = 0;
  let camX = 0;
  let camY = 0;

  // Curated 3D spatial objects placed cleanly around the perimeter & background depth
  // so they frame the Login Bento cards in unmistakable video-call + chat atmosphere.
  // Coordinates are normalized around screen center (-0.55..0.55) + depth z (0.35 = far, 1.0 = near).
  const ITEMS = [
    // Left perimeter video call tiles & chat bubbles
    { kind: "video", nx: -0.44, ny: -0.26, z: 0.92, rot: -0.11, label: "BukSU", accent: true, phase: 0.2 },
    { kind: "chat", nx: -0.46, ny: 0.08, z: 0.78, rot: 0.06, accent: false, bars: [0.76, 0.48], phase: 1.4 },
    { kind: "typing", nx: -0.39, ny: 0.34, z: 0.65, rot: -0.05, accent: true, phase: 2.3 },
    { kind: "video", nx: -0.48, ny: 0.28, z: 0.52, rot: 0.08, label: "SIC", accent: false, phase: 3.1 },

    // Right perimeter video call tiles & chat bubbles
    { kind: "video", nx: 0.44, ny: -0.20, z: 0.94, rot: 0.1, label: "CMU", accent: true, phase: 0.9 },
    { kind: "typing", nx: 0.43, ny: 0.12, z: 0.82, rot: -0.07, accent: false, phase: 1.9 },
    { kind: "chat", nx: 0.45, ny: 0.32, z: 0.72, rot: 0.06, accent: true, bars: [0.82, 0.55], phase: 2.8 },
    { kind: "video", nx: 0.39, ny: -0.40, z: 0.5, rot: -0.08, label: "STI", accent: false, phase: 4.0 },

    // Top & bottom atmospheric mid-depth accents
    { kind: "chat", nx: -0.22, ny: -0.41, z: 0.58, rot: -0.04, accent: false, bars: [0.68, 0.42], phase: 0.6 },
    { kind: "chat", nx: 0.18, ny: 0.43, z: 0.6, rot: 0.05, accent: false, bars: [0.74, 0.5], phase: 3.6 },
    { kind: "video", nx: -0.26, ny: 0.44, z: 0.46, rot: -0.06, label: "MVC", accent: false, phase: 5.1 },
    { kind: "video", nx: 0.28, ny: -0.42, z: 0.45, rot: 0.07, label: "Valencia", accent: false, phase: 2.1 }
  ];

  function roundRect(x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function resize() {
    width = window.innerWidth;
    height = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (reducedMotion) drawFrame(0);
  }

  function drawVideoTile(item, scale, alpha, isLight, t) {
    const w = 136 * scale;
    const h = 92 * scale;
    const r = 16 * scale;

    // 3D perspective card shell
    roundRect(-w / 2, -h / 2, w, h, r);
    ctx.fillStyle = isLight
      ? `rgba(255, 255, 255, ${(alpha * 0.85).toFixed(3)})`
      : `rgba(28, 28, 32, ${(alpha * 0.86).toFixed(3)})`;
    ctx.fill();

    ctx.lineWidth = 1.25;
    ctx.strokeStyle = item.accent
      ? `rgba(255, 90, 31, ${(alpha * (isLight ? 0.42 : 0.48)).toFixed(3)})`
      : isLight
      ? `rgba(20, 20, 24, ${(alpha * 0.16).toFixed(3)})`
      : `rgba(255, 255, 255, ${(alpha * 0.15).toFixed(3)})`;
    ctx.stroke();

    // Subtle top light-catch sheen
    ctx.beginPath();
    ctx.moveTo(-w / 2 + r, -h / 2 + 0.8);
    ctx.lineTo(w / 2 - r, -h / 2 + 0.8);
    ctx.strokeStyle = isLight
      ? `rgba(255, 255, 255, ${(alpha * 0.9).toFixed(3)})`
      : `rgba(255, 255, 255, ${(alpha * 0.22).toFixed(3)})`;
    ctx.stroke();

    // Minimalist centered student avatar silhouette inside the camera frame
    const avatarY = 2 * scale;
    const headR = 11 * scale;
    ctx.fillStyle = isLight
      ? `rgba(29, 29, 31, ${(alpha * 0.16).toFixed(3)})`
      : `rgba(245, 245, 247, ${(alpha * 0.18).toFixed(3)})`;

    ctx.beginPath();
    ctx.arc(0, avatarY - 9 * scale, headR, 0, Math.PI * 2);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(0, avatarY + 26 * scale, 22 * scale, Math.PI * 1.12, Math.PI * 1.88);
    ctx.closePath();
    ctx.fill();

    // Top-left live green dot + campus pill
    const pillX = -w / 2 + 10 * scale;
    const pillY = -h / 2 + 10 * scale;
    const pillW = Math.max(46, item.label.length * 7.2 + 22) * scale;
    const pillH = 18 * scale;

    roundRect(pillX, pillY, pillW, pillH, 9 * scale);
    ctx.fillStyle = isLight
      ? `rgba(245, 245, 247, ${(alpha * 0.95).toFixed(3)})`
      : `rgba(255, 255, 255, ${(alpha * 0.1).toFixed(3)})`;
    ctx.fill();

    // Live green indicator dot
    ctx.beginPath();
    ctx.arc(pillX + 8 * scale, pillY + pillH / 2, 2.7 * scale, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(48, 209, 88, ${(alpha * 0.95).toFixed(3)})`;
    ctx.fill();

    // School text label
    ctx.font = `600 ${Math.max(8, Math.round(9.5 * scale))}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`;
    ctx.fillStyle = isLight
      ? `rgba(29, 29, 31, ${(alpha * 0.78).toFixed(3)})`
      : `rgba(245, 245, 247, ${(alpha * 0.82).toFixed(3)})`;
    ctx.textBaseline = "middle";
    ctx.fillText(item.label, pillX + 15 * scale, pillY + pillH / 2 + 0.5);

    // Subtle animated audio waveform bars bottom-right
    const waveX = w / 2 - 28 * scale;
    const waveY = h / 2 - 14 * scale;
    for (let b = 0; b < 3; b++) {
      const hBar = (4 + (reducedMotion ? 3 : Math.abs(Math.sin(t * 2.8 + item.phase + b * 1.2)) * 7)) * scale;
      roundRect(waveX + b * 5.5 * scale, waveY - hBar / 2, 3 * scale, hBar, 1.5 * scale);
      ctx.fillStyle = item.accent
        ? `rgba(255, 90, 31, ${(alpha * 0.75).toFixed(3)})`
        : isLight
        ? `rgba(29, 29, 31, ${(alpha * 0.35).toFixed(3)})`
        : `rgba(245, 245, 247, ${(alpha * 0.42).toFixed(3)})`;
      ctx.fill();
    }
  }

  function drawChatBubble(item, scale, alpha, isLight) {
    const w = 122 * scale;
    const h = 44 * scale;
    const r = 14 * scale;

    roundRect(-w / 2, -h / 2, w, h, r);
    if (item.accent) {
      ctx.fillStyle = `rgba(255, 90, 31, ${(alpha * (isLight ? 0.16 : 0.22)).toFixed(3)})`;
    } else {
      ctx.fillStyle = isLight
        ? `rgba(255, 255, 255, ${(alpha * 0.84).toFixed(3)})`
        : `rgba(36, 36, 40, ${(alpha * 0.84).toFixed(3)})`;
    }
    ctx.fill();

    ctx.lineWidth = 1.1;
    ctx.strokeStyle = item.accent
      ? `rgba(255, 90, 31, ${(alpha * 0.45).toFixed(3)})`
      : isLight
      ? `rgba(20, 20, 24, ${(alpha * 0.14).toFixed(3)})`
      : `rgba(255, 255, 255, ${(alpha * 0.14).toFixed(3)})`;
    ctx.stroke();

    // Two clean message text-line pills inside the bubble
    const padX = 14 * scale;
    const barH = 5.5 * scale;
    item.bars.forEach((ratio, idx) => {
      const bw = (w - padX * 2) * ratio;
      const by = -h / 2 + (13 + idx * 12) * scale;
      roundRect(-w / 2 + padX, by, bw, barH, 3 * scale);
      ctx.fillStyle = item.accent
        ? `rgba(255, 90, 31, ${(alpha * (isLight ? 0.55 : 0.65)).toFixed(3)})`
        : isLight
        ? `rgba(29, 29, 31, ${(alpha * 0.22).toFixed(3)})`
        : `rgba(245, 245, 247, ${(alpha * 0.28).toFixed(3)})`;
      ctx.fill();
    });
  }

  function drawTypingPill(item, scale, alpha, isLight, t) {
    const w = 68 * scale;
    const h = 32 * scale;
    const r = 16 * scale;

    roundRect(-w / 2, -h / 2, w, h, r);
    ctx.fillStyle = isLight
      ? `rgba(255, 255, 255, ${(alpha * 0.85).toFixed(3)})`
      : `rgba(34, 34, 38, ${(alpha * 0.85).toFixed(3)})`;
    ctx.fill();

    ctx.lineWidth = 1.1;
    ctx.strokeStyle = isLight
      ? `rgba(20, 20, 24, ${(alpha * 0.14).toFixed(3)})`
      : `rgba(255, 255, 255, ${(alpha * 0.14).toFixed(3)})`;
    ctx.stroke();

    // 3 gently bouncing typing dots
    for (let d = 0; d < 3; d++) {
      const lift = reducedMotion ? 0 : Math.sin(t * 4.2 + item.phase + d * 0.75) * 3.2 * scale;
      ctx.beginPath();
      ctx.arc((d - 1) * 13 * scale, lift, 3.2 * scale, 0, Math.PI * 2);
      ctx.fillStyle = item.accent
        ? `rgba(255, 90, 31, ${(alpha * 0.82).toFixed(3)})`
        : isLight
        ? `rgba(29, 29, 31, ${(alpha * 0.45).toFixed(3)})`
        : `rgba(245, 245, 247, ${(alpha * 0.52).toFixed(3)})`;
      ctx.fill();
    }
  }

  function drawFrame(timeMs) {
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    ctx.clearRect(0, 0, width, height);

    if (!reducedMotion) {
      camX += (targetX - camX) * 0.055;
      camY += (targetY - camY) * 0.055;
    }

    const t = timeMs * 0.001;
    const cx = width * 0.5;
    const cy = height * 0.5;
    const isCompact = width < 920;

    // Sort far-to-near so nearer video/chat cards layer naturally in front
    const sorted = ITEMS.slice().sort((a, b) => a.z - b.z);

    // Draw a subtle curved signal arc linking the two featured BukSU <-> CMU video frames
    if (!isCompact) {
      const leftHub = ITEMS[0];
      const rightHub = ITEMS[4];
      const p1x = cx + leftHub.nx * width + camX * 36 * leftHub.z;
      const p1y = cy + leftHub.ny * height + camY * 24 * leftHub.z;
      const p2x = cx + rightHub.nx * width + camX * 36 * rightHub.z;
      const p2y = cy + rightHub.ny * height + camY * 24 * rightHub.z;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p1x, p1y);
      ctx.quadraticCurveTo(cx, cy - height * 0.42, p2x, p2y);
      ctx.setLineDash([5, 7]);
      ctx.lineDashOffset = reducedMotion ? 0 : -t * 14;
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = isLight ? "rgba(255, 90, 31, 0.22)" : "rgba(255, 90, 31, 0.26)";
      ctx.stroke();
      ctx.restore();
    }

    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      if (isCompact && item.z < 0.65) continue; // keep mobile super light & uncluttered

      const floatY = reducedMotion ? 0 : Math.sin(t * 0.85 + item.phase) * 9 * item.z;
      const floatX = reducedMotion ? 0 : Math.cos(t * 0.65 + item.phase) * 5 * item.z;
      const tilt = item.rot + (reducedMotion ? 0 : Math.sin(t * 0.5 + item.phase) * 0.025) + camX * 0.05 * item.z;

      const px = cx + item.nx * width + floatX + camX * 42 * item.z;
      const py = cy + item.ny * height + floatY + camY * 28 * item.z;

      const baseScale = (isCompact ? 0.72 : 1) * (0.62 + item.z * 0.5);
      const alpha = Math.min(0.92, 0.28 + item.z * 0.58);

      // Subtle 3D foreshortening squash via scaleX/skew based on mouse position
      const perspSkewY = camX * 0.035 * item.z;
      const perspScaleX = 1 - Math.abs(camX) * 0.04 * item.z;

      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(tilt);
      ctx.transform(perspScaleX, perspSkewY, 0, 1, 0, 0);

      if (item.kind === "video") drawVideoTile(item, baseScale, alpha, isLight, t);
      else if (item.kind === "chat") drawChatBubble(item, baseScale, alpha, isLight);
      else drawTypingPill(item, baseScale, alpha, isLight, t);

      ctx.restore();
    }
  }

  function loop(now) {
    if (!running) return;
    if (!document.hidden) drawFrame(now);
    rafId = requestAnimationFrame(loop);
  }

  function onPointerMove(e) {
    if (!running || reducedMotion) return;
    targetX = (e.clientX / Math.max(width, 1) - 0.5) * 2;
    targetY = (e.clientY / Math.max(height, 1) - 0.5) * 2;
  }

  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  resize();

  if (reducedMotion) {
    drawFrame(0);
  } else {
    rafId = requestAnimationFrame(loop);
  }

  // Called by app.js to pause/hide during live calls (freeing 100% of GPU/CPU
  // for WebRTC) and resume smoothly when returning to Match Setup.
  window.setBg3DActive = function setBg3DActive(active) {
    if (active) {
      if (running) return;
      running = true;
      canvas.style.opacity = "";
      canvas.hidden = false;
      resize();
      if (reducedMotion) {
        drawFrame(0);
      } else {
        rafId = requestAnimationFrame(loop);
      }
    } else {
      running = false;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      ctx.clearRect(0, 0, width, height);
      canvas.hidden = true;
    }
  };
})();
