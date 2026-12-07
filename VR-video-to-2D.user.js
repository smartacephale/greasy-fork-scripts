// ==UserScript==
// @name         VR video to 2D
// @namespace    https://greasyfork.org/en/users/1671084-violent-orangutan
// @version      2.0.5
// @description  WebGL2 rectilinear viewport overlay for VR, fisheye, and equirectangular HTML5 video players with drag-look, scroll-zoom, and timed error alerts.
// @author       violent-orangutan
// @match        *://*/*
// @run-at       document-idle
// @grant        none
// @license      MIT
// @homepage     https://greasyfork.org/en/scripts/609624-vr-video-to-2d
// @homepageURL  https://greasyfork.org/en/scripts/609624-vr-video-to-2d
// @source       https://github.com/smartacephale/greasy-fork-scripts
// @supportURL   https://github.com/smartacephale/greasy-fork-scripts/issues
// ==/UserScript==

(() => {
  const VERT = `#version 300 es
  in vec2 a_pos;
  out vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    v_uv.y = 1.0 - v_uv.y;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }`;

  const FRAG = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 outColor;

  uniform sampler2D u_tex;
  uniform float u_aspect;
  uniform float u_fov;
  uniform float u_yaw;
  uniform float u_pitch;
  uniform float u_roll;
  uniform float u_aperture;
  uniform int u_proj;
  uniform int u_stereo;
  uniform int u_eye;

  mat3 rotY(float a) {
    float c = cos(a), s = sin(a);
    return mat3(c, 0.0, s, 0.0, 1.0, 0.0, -s, 0.0, c);
  }

  mat3 rotX(float a) {
    float c = cos(a), s = sin(a);
    return mat3(1.0, 0.0, 0.0, 0.0, c, -s, 0.0, s, c);
  }

  mat3 rotZ(float a) {
    float c = cos(a), s = sin(a);
    return mat3(c, -s, 0.0, s, c, 0.0, 0.0, 0.0, 1.0);
  }

  void main() {
    vec2 ndc = v_uv * 2.0 - 1.0;
    ndc.y = -ndc.y;
    float tanHalfFov = tan(radians(u_fov) * 0.5);
    vec3 dir = normalize(vec3(ndc.x * u_aspect * tanHalfFov, ndc.y * tanHalfFov, 1.0));

    dir = rotY(radians(u_yaw)) * rotX(radians(u_pitch)) * rotZ(radians(u_roll)) * dir;

    vec2 eyeUv = vec2(-1.0);
    float apRad = radians(u_aperture);

    if (u_proj == 0) {
      float theta = atan(dir.x, dir.z);
      float phi = asin(clamp(dir.y, -1.0, 1.0));
      if (abs(theta) <= apRad * 0.5 && abs(phi) <= apRad * 0.5) {
        eyeUv = vec2(theta / apRad + 0.5, 0.5 - phi / apRad);
      }
    } else if (u_proj == 1) {
      float ang = acos(clamp(dir.z, -1.0, 1.0));
      if (ang <= apRad * 0.5) {
        float r = ang / (apRad * 0.5);
        float phi = atan(dir.y, dir.x);
        eyeUv = vec2(0.5 + 0.5 * r * cos(phi), 0.5 - 0.5 * r * sin(phi));
      }
    } else {
      eyeUv = v_uv;
    }

    if (eyeUv.x < 0.0 || eyeUv.x > 1.0 || eyeUv.y < 0.0 || eyeUv.y > 1.0) {
      outColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }

    vec2 finalUv = eyeUv;
    if (u_stereo == 0) {
      finalUv.x = eyeUv.x * 0.5 + (u_eye == 1 ? 0.5 : 0.0);
    } else if (u_stereo == 1) {
      finalUv.y = eyeUv.y * 0.5 + (u_eye == 1 ? 0.5 : 0.0);
    }

    outColor = texture(u_tex, finalUv);
  }`;

  const MAX_DPR = 1.5;
  const MAX_TEX_DIM = 1280;
  const ERROR_BADGE_MS = 3500;

  const state = {
    active: false,
    initialized: false,
    tainted: false,
    video: null,
    canvas: null,
    bridgeCanvas: null,
    bridgeCtx: null,
    gl: null,
    program: null,
    tex: null,
    uniforms: null,
    btn: null,
    errBadge: null,
    errTimer: 0,
    raf: 0,
    fov: 85,
    yaw: 0,
    pitch: 0,
    roll: 0,
    aperture: 180,
    proj: 1,
    stereo: 0,
    eye: 0,
    dragging: false,
    lastX: 0,
    lastY: 0,
    lastTime: -1,
    lastSrcW: 0,
    lastSrcH: 0,
    uploadedOnce: false,
    lastButtonReason: "",
    lastUploadErr: "",
  };

  function log(...args) {
    console.log("[VR2D]", ...args);
  }

  function warn(...args) {
    console.warn("[VR2D]", ...args);
  }

  function logOnce(key, level, ...args) {
    if (state[key] === args.join("|")) return;
    state[key] = args.join("|");
    if (level === "warn") warn(...args);
    else log(...args);
  }

  function ensureErrorBadge() {
    if (state.errBadge) return state.errBadge;
    const host =
      (state.btn && state.btn.parentElement) ||
      document.body ||
      document.documentElement;
    if (!host) return null;
    const badge = document.createElement("div");
    Object.assign(badge.style, {
      display: "none",
      position: "absolute",
      top: "44px",
      left: "10px",
      zIndex: "2147483647",
      maxWidth: "280px",
      padding: "5px 9px",
      background: "rgba(185, 28, 28, 0.92)",
      color: "#ffffff",
      border: "1px solid rgba(254, 202, 202, 0.55)",
      borderRadius: "6px",
      font: "600 11px/1.25 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      letterSpacing: "0.02em",
      pointerEvents: "none",
      boxSizing: "border-box",
      wordBreak: "break-word",
    });
    host.appendChild(badge);
    state.errBadge = badge;
    return badge;
  }

  function syncErrorBadge() {
    const badge = state.errBadge;
    if (!badge || badge.style.display === "none") return;
    const v = findLargestVideo() || state.video;
    const host = (state.btn && state.btn.parentElement) || getHostContainer(v);
    if (host && badge.parentElement !== host) {
      host.appendChild(badge);
    }
    if (state.btn && state.btn.style.display !== "none") {
      const btnTop = parseFloat(state.btn.style.top) || 10;
      const btnLeft = parseFloat(state.btn.style.left) || 10;
      const btnHeight = state.btn.offsetHeight || 26;
      const btnWidth = state.btn.offsetWidth || 90;
      badge.style.top = `${Math.round(btnTop + btnHeight + 6)}px`;
      badge.style.left = `${Math.max(8, Math.round(btnLeft + btnWidth - badge.offsetWidth))}px`;
    } else if (v) {
      const rect = v.getBoundingClientRect();
      const hostRect = host
        ? host.getBoundingClientRect()
        : { top: 0, left: 0 };
      badge.style.top = `${Math.max(8, Math.round(rect.top - hostRect.top + 42))}px`;
      badge.style.left = `${Math.max(8, Math.round(rect.right - hostRect.left - badge.offsetWidth - 10))}px`;
    }
  }

  function showError(msg) {
    const badge = ensureErrorBadge();
    if (!badge) return;
    badge.textContent = String(msg || "Error");
    badge.style.display = "block";
    syncErrorBadge();
    if (state.errTimer) clearTimeout(state.errTimer);
    state.errTimer = setTimeout(() => {
      state.errTimer = 0;
      if (state.errBadge) {
        state.errBadge.style.display = "none";
      }
    }, ERROR_BADGE_MS);
  }

  function collectVideos(root, out = []) {
    if (!root) return out;
    if (root.querySelectorAll) {
      for (const el of root.querySelectorAll("video")) {
        out.push(el);
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) {
          collectVideos(el.shadowRoot, out);
        }
      }
    }
    return out;
  }

  function findLargestVideo() {
    const videos = collectVideos(document);
    if (!videos.length) return null;
    const scored = videos
      .map((v) => {
        const r = v.getBoundingClientRect();
        const area = r.width * r.height;
        const intrinsic = (v.videoWidth || 1) * (v.videoHeight || 1);
        const baseScore = area > 0 ? area : intrinsic;
        const playingBoost =
          !v.paused && !v.ended && v.readyState >= 2 ? 1e9 : 0;
        const readyBoost = v.readyState >= 2 ? 1e7 : 0;
        return { v, score: playingBoost + readyBoost + baseScore };
      })
      .sort((a, b) => b.score - a.score);
    return scored[0].v;
  }

  function getHostContainer(video) {
    if (document.fullscreenElement) return document.fullscreenElement;
    if (video) {
      const ytPlayer = video.closest(
        "#movie_player, .html5-video-player, ytd-player",
      );
      if (ytPlayer) return ytPlayer;
    }
    const globalYt = document.querySelector(
      "#movie_player, .html5-video-player",
    );
    if (globalYt) return globalYt;
    return document.body || document.documentElement;
  }

  function attachElementToHost(el, host) {
    if (!el || !host || el.parentElement === host) return;
    host.appendChild(el);
  }

  function syncButtonToVideo() {
    const v = findLargestVideo() || state.video;
    if (!v) {
      if (state.btn) state.btn.style.display = "none";
      syncErrorBadge();
      const frames = document.querySelectorAll("iframe").length;
      logOnce("lastButtonReason", "log", "no <video> in frame", {
        url: location.href,
        isTop: window.top === window,
        iframes: frames,
      });
      return null;
    }
    const rect = v.getBoundingClientRect();
    if (rect.width <= 20 || rect.height <= 20) {
      if (state.btn) state.btn.style.display = "none";
      syncErrorBadge();
      logOnce("lastButtonReason", "warn", "video rect too small", {
        url: location.href,
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        vw: v.videoWidth,
        vh: v.videoHeight,
        rs: v.readyState,
      });
      return null;
    }
    if (!state.btn) mountButton();
    if (!state.btn) {
      logOnce(
        "lastButtonReason",
        "warn",
        "mountButton failed (no document host)",
      );
      return rect;
    }

    const host = getHostContainer(v);
    attachElementToHost(state.btn, host);
    const hostRect = host.getBoundingClientRect();

    state.btn.style.display = "block";
    state.btn.style.top = `${Math.max(8, Math.round(rect.top - hostRect.top + 10))}px`;
    state.btn.style.left = `${Math.max(8, Math.round(rect.right - hostRect.left - state.btn.offsetWidth - 10))}px`;
    syncErrorBadge();
    logOnce("lastButtonReason", "log", "button synced to video", {
      url: location.href,
      host: host.tagName + (host.id ? `#${host.id}` : ""),
      rect: `${Math.round(rect.width)}x${Math.round(rect.height)}`,
      videoRes: `${v.videoWidth}x${v.videoHeight}`,
      rs: v.readyState,
    });
    return rect;
  }

  function updateButton() {
    if (!state.btn) return;
    if (state.active) {
      state.btn.textContent = "VR → 2D: ON";
      state.btn.style.borderColor = "rgba(255, 255, 255, 0.35)";
      state.btn.style.color = "#ffffff";
      state.btn.style.background = "rgba(20, 20, 24, 0.92)";
    } else {
      state.btn.textContent = "VR → 2D: OFF";
      state.btn.style.borderColor = "rgba(255, 255, 255, 0.22)";
      state.btn.style.color = "rgba(255, 255, 255, 0.88)";
      state.btn.style.background = "rgba(12, 12, 14, 0.85)";
    }
    syncButtonToVideo();
  }

  function getTargetBridgeSize(video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const maxDim = Math.max(vw, vh);
    if (maxDim <= MAX_TEX_DIM) return { w: vw, h: vh };
    const scale = MAX_TEX_DIM / maxDim;
    return {
      w: Math.max(1, Math.round(vw * scale)),
      h: Math.max(1, Math.round(vh * scale)),
    };
  }

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  function ensureInitialized() {
    if (state.initialized) return true;
    const host = document.body || document.documentElement;
    if (!host) {
      warn("ensureInitialized failed: missing host");
      showError("Missing host element");
      return false;
    }

    const canvas = document.createElement("canvas");
    Object.assign(canvas.style, {
      display: "none",
      position: "absolute",
      zIndex: "2147483645",
      pointerEvents: "auto",
      cursor: "grab",
      background: "#000000",
      border: "none",
      boxSizing: "border-box",
    });
    host.appendChild(canvas);

    const gl = canvas.getContext("webgl2", {
      antialias: false,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      warn("ensureInitialized failed: webgl2 context unavailable");
      showError("WebGL2 unavailable");
      canvas.remove();
      return false;
    }

    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      state.uploadedOnce = false;
      warn("webglcontextlost on overlay canvas");
      showError("WebGL context lost");
    });

    try {
      const vs = compileShader(gl, gl.VERTEX_SHADER, VERT);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog) || "program link failed");
      }
      gl.useProgram(prog);

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW,
      );

      const loc = gl.getAttribLocation(prog, "a_pos");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      const tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      const uniforms = {
        u_tex: gl.getUniformLocation(prog, "u_tex"),
        u_aspect: gl.getUniformLocation(prog, "u_aspect"),
        u_fov: gl.getUniformLocation(prog, "u_fov"),
        u_yaw: gl.getUniformLocation(prog, "u_yaw"),
        u_pitch: gl.getUniformLocation(prog, "u_pitch"),
        u_roll: gl.getUniformLocation(prog, "u_roll"),
        u_aperture: gl.getUniformLocation(prog, "u_aperture"),
        u_proj: gl.getUniformLocation(prog, "u_proj"),
        u_stereo: gl.getUniformLocation(prog, "u_stereo"),
        u_eye: gl.getUniformLocation(prog, "u_eye"),
      };
      gl.uniform1i(uniforms.u_tex, 0);

      const bridgeCanvas = document.createElement("canvas");
      const bridgeCtx = bridgeCanvas.getContext("2d", {
        willReadFrequently: false,
      });

      canvas.addEventListener("mousedown", (e) => {
        if (e.button !== 0 || !state.active) return;
        state.dragging = true;
        state.lastX = e.clientX;
        state.lastY = e.clientY;
        canvas.style.cursor = "grabbing";
      });

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);

      canvas.addEventListener(
        "wheel",
        (e) => {
          if (!state.active) return;
          e.preventDefault();
          state.fov = Math.min(
            140,
            Math.max(20, state.fov + Math.sign(e.deltaY) * 4),
          );
        },
        { passive: false },
      );

      canvas.addEventListener("dblclick", () => {
        if (!state.active || !state.video) return;
        if (state.video.paused) state.video.play();
        else state.video.pause();
      });

      state.canvas = canvas;
      state.bridgeCanvas = bridgeCanvas;
      state.bridgeCtx = bridgeCtx;
      state.gl = gl;
      state.program = prog;
      state.tex = tex;
      state.uniforms = uniforms;
      state.initialized = true;
      log("WebGL2 initialized");
      return true;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      warn("ensureInitialized shader/gl error:", msg);
      showError(msg);
      canvas.remove();
      return false;
    }
  }

  function syncOverlayBounds(videoRect) {
    if (!state.canvas || !videoRect) return;
    const host = getHostContainer(state.video);
    attachElementToHost(state.canvas, host);
    const hostRect = host.getBoundingClientRect();

    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const w = Math.max(1, Math.round(videoRect.width * dpr));
    const h = Math.max(1, Math.round(videoRect.height * dpr));

    if (state.canvas.width !== w || state.canvas.height !== h) {
      state.canvas.width = w;
      state.canvas.height = h;
    }

    Object.assign(state.canvas.style, {
      position: "absolute",
      left: `${Math.round(videoRect.left - hostRect.left)}px`,
      top: `${Math.round(videoRect.top - hostRect.top)}px`,
      width: `${Math.round(videoRect.width)}px`,
      height: `${Math.round(videoRect.height)}px`,
    });
  }

  function uploadVideoFrame(gl, tex, video) {
    const bridge = state.bridgeCanvas;
    const bctx = state.bridgeCtx;
    const source =
      bridge && bctx && video.videoWidth > 0 && video.videoHeight > 0
        ? (() => {
            const target = getTargetBridgeSize(video);
            if (bridge.width !== target.w || bridge.height !== target.h) {
              bridge.width = target.w;
              bridge.height = target.h;
            }
            bctx.drawImage(video, 0, 0, bridge.width, bridge.height);
            return bridge;
          })()
        : video;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  function render() {
    if (!state.active) return;
    state.raf = requestAnimationFrame(render);

    const candidate = findLargestVideo();
    if (candidate && candidate !== state.video) {
      state.video = candidate;
      state.uploadedOnce = false;
      state.tainted = false;
      state.lastUploadErr = "";
      log("switched active video element", {
        vw: candidate.videoWidth,
        vh: candidate.videoHeight,
        src: candidate.currentSrc || candidate.src || "(mse/blob)",
      });
    }

    const rect = syncButtonToVideo();
    if (!rect) {
      if (state.canvas) state.canvas.style.display = "none";
      return;
    }
    if (state.canvas && state.canvas.style.display !== "block") {
      state.canvas.style.display = "block";
    }
    syncOverlayBounds(rect);

    const { gl, program, video, canvas, tex, uniforms } = state;
    if (!gl || !program || canvas.width === 0 || canvas.height === 0) return;

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(program);

    if (
      !video ||
      video.readyState < 2 ||
      video.videoWidth === 0 ||
      video.videoHeight === 0
    ) {
      logOnce("lastUploadErr", "warn", "video not ready for frame upload", {
        hasVideo: Boolean(video),
        rs: video ? video.readyState : null,
        vw: video ? video.videoWidth : 0,
        vh: video ? video.videoHeight : 0,
        src: video ? video.currentSrc || video.src || "(mse/blob)" : null,
      });
      gl.clearColor(0.0, 0.0, 0.0, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }

    const sizeChanged =
      video.videoWidth !== state.lastSrcW ||
      video.videoHeight !== state.lastSrcH;
    if (sizeChanged) {
      state.lastSrcW = video.videoWidth;
      state.lastSrcH = video.videoHeight;
      state.uploadedOnce = false;
      state.tainted = false;
    }

    if (!state.tainted) {
      const timeAdvanced =
        Math.abs(video.currentTime - state.lastTime) > 0.0001;
      if (!state.uploadedOnce || timeAdvanced || sizeChanged) {
        try {
          uploadVideoFrame(gl, tex, video);
          state.lastTime = video.currentTime;
          state.uploadedOnce = true;
          state.lastUploadErr = "";
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          const isSecErr =
            (err && err.name === "SecurityError") ||
            /insecure|tainted/i.test(msg);
          logOnce("lastUploadErr", "warn", "uploadVideoFrame failed:", msg, {
            crossOrigin: video.crossOrigin,
            src: video.currentSrc || video.src || "(mse/blob)",
          });
          showError(msg);
          if (isSecErr) {
            state.tainted = true;
            disable();
          }
          return;
        }
      }
    }

    gl.uniform1i(uniforms.u_tex, 0);
    gl.uniform1f(uniforms.u_aspect, canvas.width / canvas.height);
    gl.uniform1f(uniforms.u_fov, state.fov);
    gl.uniform1f(uniforms.u_yaw, state.yaw);
    gl.uniform1f(uniforms.u_pitch, state.pitch);
    gl.uniform1f(uniforms.u_roll, state.roll);
    gl.uniform1f(uniforms.u_aperture, state.aperture);
    gl.uniform1i(uniforms.u_proj, state.proj);
    gl.uniform1i(uniforms.u_stereo, state.stereo);
    gl.uniform1i(uniforms.u_eye, state.eye);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function enable() {
    if (state.active) return;
    const video = findLargestVideo();
    if (!video) {
      warn("enable aborted: no video found on", location.href);
      showError("No video found");
      return;
    }
    if (!ensureInitialized()) {
      warn("enable aborted: ensureInitialized returned false");
      return;
    }

    state.video = video;
    state.uploadedOnce = false;
    state.tainted = false;
    state.lastUploadErr = "";
    state.lastTime = -1;
    state.active = true;

    state.canvas.style.display = "block";
    updateButton();
    cancelAnimationFrame(state.raf);
    log("enabled overlay", {
      url: location.href,
      vw: video.videoWidth,
      vh: video.videoHeight,
      rs: video.readyState,
      crossOrigin: video.crossOrigin,
    });
    render();
  }

  function onMouseMove(e) {
    if (!state.dragging || !state.active) return;
    const dx = e.clientX - state.lastX;
    const dy = e.clientY - state.lastY;
    state.lastX = e.clientX;
    state.lastY = e.clientY;

    const sens = state.fov / 500;
    state.yaw = Math.max(-180, Math.min(180, state.yaw - dx * sens));
    state.pitch = Math.max(-90, Math.min(90, state.pitch + dy * sens));
  }

  function onMouseUp() {
    if (!state.dragging) return;
    state.dragging = false;
    if (state.canvas) state.canvas.style.cursor = "grab";
  }

  function disable() {
    state.active = false;
    state.dragging = false;
    cancelAnimationFrame(state.raf);
    if (state.canvas) {
      state.canvas.style.display = "none";
      state.canvas.style.cursor = "grab";
    }
    updateButton();
    log("disabled overlay");
  }

  function toggle() {
    log("toggle called, current active:", state.active);
    if (state.active) disable();
    else enable();
  }

  function hitButton(e) {
    if (!state.btn || state.btn.style.display === "none") return false;
    if (e.clientX === 0 && e.clientY === 0) return false;
    const r = state.btn.getBoundingClientRect();
    return (
      e.clientX >= r.left &&
      e.clientX <= r.right &&
      e.clientY >= r.top &&
      e.clientY <= r.bottom
    );
  }

  function mountButton() {
    if (state.btn || (!document.body && !document.documentElement)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "VR → 2D: OFF";
    Object.assign(btn.style, {
      display: "none",
      position: "absolute",
      top: "10px",
      left: "10px",
      zIndex: "2147483647",
      padding: "6px 11px",
      background: "rgba(12, 12, 14, 0.85)",
      color: "rgba(255, 255, 255, 0.88)",
      border: "1px solid rgba(255, 255, 255, 0.22)",
      borderRadius: "6px",
      backdropFilter: "blur(6px)",
      font: "600 11px/1.1 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      letterSpacing: "0.04em",
      cursor: "pointer",
    });

    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggle();
    });

    (document.body || document.documentElement).appendChild(btn);
    state.btn = btn;
    ensureErrorBadge();
    log(
      "mounted toggle button on",
      location.href,
      "isTop:",
      window.top === window,
    );
    syncButtonToVideo();
  }

  window.addEventListener(
    "pointerdown",
    (e) => {
      if (!hitButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    },
    true,
  );

  window.addEventListener(
    "mousedown",
    (e) => {
      if (!hitButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    },
    true,
  );

  window.addEventListener(
    "click",
    (e) => {
      if (!hitButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      toggle();
    },
    true,
  );

  if (document.body || document.documentElement) {
    mountButton();
  } else {
    window.addEventListener("DOMContentLoaded", mountButton, { once: true });
  }

  window.addEventListener("scroll", syncButtonToVideo, { passive: true });
  window.addEventListener("resize", syncButtonToVideo, { passive: true });
  document.addEventListener("fullscreenchange", syncButtonToVideo);
  setInterval(() => {
    if (!state.active) syncButtonToVideo();
  }, 500);
})();
