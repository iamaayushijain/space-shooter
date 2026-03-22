import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { FilesetResolver, GestureRecognizer } from '@mediapipe/tasks-vision';

/** Swap for your own 8K Milky Way equirectangular (JPG/PNG). */
export const MILKY_WAY_ENV_PLACEHOLDER_URL =
  'https://threejs.org/examples/textures/equirectangular/royal_esplanade_1k.jpg';

const MEDIAPIPE_TASKS_VISION_VERSION = '0.10.33';
const MEDIAPIPE_WASM_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_TASKS_VISION_VERSION}/wasm`;
const GESTURE_RECOGNIZER_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task';

const INDEX_FINGER_TIP = 8;
const THUMB_TIP = 4;
/** Normalized image-space distance thumb↔index for “pinch”. */
const PINCH_DISTANCE_MAX = 0.056;
/** Seconds index tip must stay on the same ship to auto-blast. */
const DWELL_BLAST_SECONDS = 3;

function createSolidDataTexture(color, size = 4) {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const o = i * 4;
    data[o] = color.r * 255;
    data[o + 1] = color.g * 255;
    data[o + 2] = color.b * 255;
    data[o + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.needsUpdate = true;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

const STAR_VERTEX = /* glsl */ `
  attribute float aSize;
  attribute float aPhase;
  attribute float aTwinkleSpeed;
  varying float vPhase;
  varying float vTwinkleSpeed;
  void main() {
    vPhase = aPhase;
    vTwinkleSpeed = aTwinkleSpeed;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize * (300.0 / -mvPosition.z);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const STAR_FRAGMENT = /* glsl */ `
  uniform float uTime;
  varying float vPhase;
  varying float vTwinkleSpeed;
  void main() {
    vec2 c = gl_PointCoord - vec2(0.5);
    float dist = length(c);
    if (dist > 0.5) discard;
    float core = smoothstep(0.5, 0.15, dist);
    float flicker = 0.65 + 0.35 * sin(uTime * vTwinkleSpeed + vPhase);
    float alpha = core * flicker * 0.85;
    gl_FragColor = vec4(1.0, 1.0, 1.0, alpha);
  }
`;

const _scratchProj = new THREE.Vector3();
const _scratchCenter = new THREE.Vector3();
const _scratchOutDir = new THREE.Vector3();

/**
 * @typedef {{
 *   mesh: THREE.Mesh;
 *   velocity: THREE.Vector3;
 *   angularVel: THREE.Vector3;
 *   life: number;
 *   maxLife: number;
 * }} DebrisPiece
 */

class SpaceShip {
  /**
   * @param {THREE.Group} group
   * @param {THREE.Mesh} bodyMesh
   */
  constructor(group, bodyMesh) {
    this.group = group;
    this.bodyMesh = bodyMesh;
    this.velocity = new THREE.Vector3();
    this.steerTarget = new THREE.Vector3();
    this.nextSteerTime = 0;
    /** NDC picking radius scales with ship size (tight = “finger on ship”). */
    this.pickNdcRadius = 0.048;
    this.maxSpeed = 1.35;
  }

  get position() {
    return this.group.position;
  }

  /**
   * @param {THREE.Camera} camera
   * @param {THREE.Vector3} out
   */
  getProjectedNdc(camera, out) {
    out.copy(this.group.position);
    out.project(camera);
    return out;
  }
}

/**
 * Aether — blast ships by **pinching** (thumb + index) while aimed on target, or **hover 3s** on one ship.
 * On-screen finger cursor. Mouse click = dev fallback without camera.
 */
export class AetherDigitalVoid {
  /**
   * @param {HTMLElement} container
   * @param {{
   *   envMapUrl?: string;
   *   enableHandTracking?: boolean;
   *   shipCount?: number;
   *   gameDurationSec?: number;
   * }} [options]
   */
  constructor(container, options = {}) {
    this.container = container;
    this.envMapUrl = options.envMapUrl ?? MILKY_WAY_ENV_PLACEHOLDER_URL;
    this._enableHandTracking = options.enableHandTracking !== false;
    this._shipCount = options.shipCount ?? 10;
    this._gameDurationSec = options.gameDurationSec ?? 90;

    this.camera = null;
    this.scene = null;
    this.renderer = null;
    this.composer = null;
    this.bloomPass = null;

    /** @type {SpaceShip[]} */
    this.ships = [];

    this.starPoints = null;
    this.starMaterial = null;

    this.sunLight = null;
    this.hemiLight = null;

    this.pmremGenerator = null;
    this._envTexture = null;
    this._envFromPmrem = null;
    this._resizeObserver = null;

    this.mouse = new THREE.Vector2(0, 0);
    this._fingerNdc = new THREE.Vector2();

    this.clock = new THREE.Clock();

    this._onMouseMove = this._onMouseMove.bind(this);
    this._onResize = this._onResize.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onPointerDown = this._onPointerDown.bind(this);

    this.targetCameraZ = 7;
    this.currentCameraZ = 7;
    this._wheelTargetZ = 7;
    this._cameraLerp = 0.085;
    this._bloomBaseStrength = 0.28;
    this._bloomBlastBoost = 0.14;

    /** @type {DebrisPiece[]} */
    this._debris = [];
    this._dLocal = new THREE.Vector3();
    this._dWorld = new THREE.Vector3();
    /** @type {AudioContext | null} */
    this._audioCtx = null;

    /** @type {GestureRecognizer | null} */
    this.gestureRecognizer = null;
    this._webcamVideo = null;
    this._mpGpuCanvas = null;
    this._visionReady = false;
    this._handDetected = false;
    this._pinching = false;
    this._pinchWasActive = false;
    this._lastHandVideoTime = -1;

    /** @type {SpaceShip | null} */
    this._dwellShipRef = null;
    this._dwellAccum = 0;

    /** @type {HTMLDivElement | null} */
    this._fingerCursorEl = null;
    /** @type {HTMLDivElement | null} */
    this._dwellRingEl = null;

    this._hudRoot = null;
    this._hudTimeEl = null;
    this._hudShipsEl = null;
    this._hudStatusEl = null;

    this._timeRemaining = this._gameDurationSec;
    this._gameOver = false;
    this._gameWon = false;

    this._bounds = { x: 6.2, y: 4.2, z: 3.8 };
    this._minShipSpawnSeparation = 1.45;
    this._scratchSteer = new THREE.Vector3();
    this._scratchLook = new THREE.Vector3();

    this._handConnections = GestureRecognizer.HAND_CONNECTIONS;
  }

  init() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;

    this.scene = new THREE.Scene();

    this.camera = new THREE.PerspectiveCamera(50, w / h, 0.1, 2000);
    this.camera.position.set(0, 0.15, this.currentCameraZ);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    const pixelRatio = Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(w, h);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.container.appendChild(this.renderer.domElement);

    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.pmremGenerator.compileEquirectangularShader();

    this._loadEnvironmentMap();

    this._createLights();
    this._createStarField();
    this._createHud();
    this._spawnShips();

    this._setupPostProcessing(w, h);

    window.addEventListener('mousemove', this._onMouseMove);
    window.addEventListener('resize', this._onResize);
    window.addEventListener('wheel', this._onWheel, { passive: true });
    window.addEventListener('pointerdown', this._onPointerDown);

    this._resizeObserver = new ResizeObserver(() => this._onResize());
    this._resizeObserver.observe(this.container);

    this._createFingerCursor();

    this._timeRemaining = this._gameDurationSec;
    this._gameOver = false;
    this._gameWon = false;
    this._updateHud();
  }

  _createHud() {
    const root = document.createElement('div');
    root.style.cssText = [
      'position:fixed',
      'top:0',
      'left:0',
      'right:0',
      'z-index:1000',
      'pointer-events:none',
      'display:flex',
      'flex-direction:column',
      'align-items:center',
      'padding:14px 16px',
      'gap:8px',
      'font-family:system-ui,-apple-system,sans-serif',
      'color:#e6f4ff',
      'text-shadow:0 0 14px rgba(100,200,255,0.9),0 0 28px rgba(40,120,255,0.5)',
    ].join(';');

    const row = document.createElement('div');
    row.style.cssText =
      'display:flex;gap:40px;font-size:15px;font-weight:600;letter-spacing:0.04em';

    const timeEl = document.createElement('span');
    timeEl.textContent = `Time ${this._formatTime(this._timeRemaining)}`;

    const shipsEl = document.createElement('span');
    shipsEl.textContent = `Ships ${this.ships.length}`;

    row.appendChild(timeEl);
    row.appendChild(shipsEl);

    const statusEl = document.createElement('div');
    statusEl.style.cssText = 'font-size:13px;opacity:0.85;min-height:1.2em';
    statusEl.textContent = 'Pinch on a ship to blast • or track one for 3s';

    root.appendChild(row);
    root.appendChild(statusEl);
    document.body.appendChild(root);

    this._hudRoot = root;
    this._hudTimeEl = timeEl;
    this._hudShipsEl = shipsEl;
    this._hudStatusEl = statusEl;
  }

  _createFingerCursor() {
    const root = document.createElement('div');
    root.setAttribute('aria-hidden', 'true');
    root.style.cssText = [
      'position:fixed',
      'left:0',
      'top:0',
      'width:0',
      'height:0',
      'pointer-events:none',
      'z-index:1002',
      'display:none',
      'transform:translate(-50%,-50%)',
    ].join(';');

    const dwellRing = document.createElement('div');
    dwellRing.style.cssText = [
      'position:absolute',
      'left:50%',
      'top:50%',
      'transform:translate(-50%,-50%)',
      'width:52px',
      'height:52px',
      'border-radius:50%',
      'border:3px solid rgba(255,200,120,0.15)',
      'box-shadow:0 0 0 0 rgba(255,180,80,0)',
      'transition:opacity 0.12s ease',
    ].join(';');

    const ring = document.createElement('div');
    ring.style.cssText = [
      'position:absolute',
      'left:50%',
      'top:50%',
      'transform:translate(-50%,-50%)',
      'width:40px',
      'height:40px',
      'border-radius:50%',
      'border:2px solid rgba(120,220,255,0.95)',
      'box-shadow:0 0 18px rgba(80,200,255,0.85),inset 0 0 12px rgba(180,240,255,0.25)',
    ].join(';');

    const dot = document.createElement('div');
    dot.style.cssText = [
      'position:absolute',
      'left:50%',
      'top:50%',
      'transform:translate(-50%,-50%)',
      'width:9px',
      'height:9px',
      'border-radius:50%',
      'background:#fff',
      'box-shadow:0 0 10px #fff,0 0 20px rgba(150,220,255,0.9)',
    ].join(';');

    root.appendChild(dwellRing);
    root.appendChild(ring);
    root.appendChild(dot);
    document.body.appendChild(root);

    this._fingerCursorEl = root;
    this._dwellRingEl = dwellRing;
  }

  _updateFingerCursor() {
    if (!this._fingerCursorEl) return;
    if (!this.renderer?.domElement) return;

    if (!this._handDetected) {
      this._fingerCursorEl.style.display = 'none';
      return;
    }

    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndx = this._fingerNdc.x;
    const ndy = this._fingerNdc.y;
    const x = rect.left + ((ndx + 1) * 0.5) * rect.width;
    const y = rect.top + ((1 - ndy) * 0.5) * rect.height;

    this._fingerCursorEl.style.display = 'block';
    this._fingerCursorEl.style.left = `${x}px`;
    this._fingerCursorEl.style.top = `${y}px`;

    if (this._dwellRingEl) {
      const t = Math.min(1, this._dwellAccum / DWELL_BLAST_SECONDS);
      const a = 0.12 + t * 0.88;
      this._dwellRingEl.style.borderColor = `rgba(255,200,100,${0.2 + t * 0.75})`;
      this._dwellRingEl.style.boxShadow = `0 0 ${8 + t * 24}px rgba(255,160,60,${0.35 + t * 0.45})`;
      this._dwellRingEl.style.opacity = String(this._dwellShipRef ? a : 0.15);
      this._dwellRingEl.style.transform = `translate(-50%,-50%) scale(${0.85 + t * 0.2})`;
    }
  }

  _formatTime(sec) {
    const s = Math.max(0, Math.ceil(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r.toString().padStart(2, '0')}`;
  }

  _updateHud() {
    if (!this._hudTimeEl || !this._hudShipsEl) return;
    this._hudTimeEl.textContent = `Time ${this._formatTime(this._timeRemaining)}`;
    this._hudShipsEl.textContent = `Ships left ${this.ships.length}`;
    if (this._hudStatusEl) {
      if (this._gameWon) this._hudStatusEl.textContent = 'All targets cleared — nice shooting.';
      else if (this._gameOver)
        this._hudStatusEl.textContent = 'Time’s up — press reload to try again.';
      else if (!this._visionReady)
        this._hudStatusEl.textContent = 'Starting camera… (or click a ship to test)';
      else
        this._hudStatusEl.textContent =
          'Pinch thumb & index on a ship to blast • or keep finger on one for 3s';
    }
  }

  _onWheel(event) {
    this._wheelTargetZ += event.deltaY * 0.004;
    this._wheelTargetZ = THREE.MathUtils.clamp(this._wheelTargetZ, 2.0, 12.0);
  }

  _onPointerDown(e) {
    if (e.button !== 0) return;
    if (this._gameOver || this._gameWon) return;
    if (this._handDetected && this._visionReady) return;
    this._tryBlastWithPointer(this.mouse.x, this.mouse.y);
  }

  async setupHandTracking() {
    if (!this._enableHandTracking) return;
    try {
      await this.setupWebcam();
      await this._createGestureRecognizer();
      this._visionReady = true;
      console.info('[Aether] Gesture recognizer ready.', {
        handTopology: this._handConnections?.length ?? 0,
      });
    } catch (err) {
      this._visionReady = false;
      throw err;
    }
  }

  async setupWebcam() {
    this._webcamVideo = document.createElement('video');
    this._webcamVideo.setAttribute('playsinline', '');
    this._webcamVideo.playsInline = true;
    this._webcamVideo.muted = true;
    this._webcamVideo.autoplay = true;
    Object.assign(this._webcamVideo.style, {
      position: 'absolute',
      width: '0',
      height: '0',
      opacity: '0',
      pointerEvents: 'none',
    });
    document.body.appendChild(this._webcamVideo);

    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    this._webcamVideo.srcObject = stream;
    this._webcamVideo.addEventListener(
      'loadedmetadata',
      () => {
        const vw = this._webcamVideo.videoWidth;
        const vh = this._webcamVideo.videoHeight;
        if (vw > 0 && vh > 0) {
          this._webcamVideo.width = vw;
          this._webcamVideo.height = vh;
        }
      },
      { once: true }
    );
    await this._webcamVideo.play();
  }

  async _createGestureRecognizer() {
    const wasm = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_BASE);

    const shared = {
      runningMode: 'VIDEO',
      numHands: 1,
      minHandDetectionConfidence: 0.55,
      minHandPresenceConfidence: 0.45,
      minTrackingConfidence: 0.45,
    };

    try {
      this.gestureRecognizer = await GestureRecognizer.createFromOptions(wasm, {
        ...shared,
        baseOptions: {
          modelAssetPath: GESTURE_RECOGNIZER_MODEL_URL,
          delegate: 'CPU',
        },
      });
    } catch (err) {
      console.warn('[Aether] Gesture CPU failed; trying GPU canvas.', err);
      this._mpGpuCanvas = document.createElement('canvas');
      this._mpGpuCanvas.width = 640;
      this._mpGpuCanvas.height = 480;
      Object.assign(this._mpGpuCanvas.style, {
        position: 'absolute',
        width: '0',
        height: '0',
        opacity: '0',
        pointerEvents: 'none',
      });
      document.body.appendChild(this._mpGpuCanvas);

      this.gestureRecognizer = await GestureRecognizer.createFromOptions(wasm, {
        ...shared,
        baseOptions: {
          modelAssetPath: GESTURE_RECOGNIZER_MODEL_URL,
          delegate: 'GPU',
        },
        canvas: this._mpGpuCanvas,
      });
    }
  }

  _processVisionFrame() {
    if (!this._visionReady || !this.gestureRecognizer || !this._webcamVideo) return;

    const video = this._webcamVideo;
    if (video.readyState < 2) return;

    const t = video.currentTime;
    if (t === this._lastHandVideoTime) return;
    this._lastHandVideoTime = t;

    const result = this.gestureRecognizer.recognizeForVideo(video, t * 1000);

    this._handDetected = false;
    this._pinching = false;

    if (!result.landmarks || result.landmarks.length === 0) return;

    const lms = result.landmarks[0];
    const lm = lms[INDEX_FINGER_TIP];
    const th = lms[THUMB_TIP];
    if (!lm || !th) return;

    this._handDetected = true;

    const mirroredX = 1.0 - lm.x;
    this._fingerNdc.set(mirroredX * 2.0 - 1.0, (1.0 - lm.y) * 2.0 - 1.0);

    const mirroredThumbX = 1.0 - th.x;
    const pinchDx = mirroredX - mirroredThumbX;
    const pinchDy = lm.y - th.y;
    const pinchDist = Math.hypot(pinchDx, pinchDy);
    this._pinching = pinchDist < PINCH_DISTANCE_MAX;
  }

  _spawnShips() {
    const hullColors = [
      0x6ab0ff, 0x8ae9ff, 0xa8b8ff, 0xffb86b, 0x7dffb3, 0xff7ad1, 0xb8ff7a, 0xff6b6b,
    ];

    const b = this._bounds;
    const minD = this._minShipSpawnSeparation;
    const spawnPositions = [];
    let guard = 0;
    const maxAttempts = 4000;

    while (spawnPositions.length < this._shipCount && guard < maxAttempts) {
      guard++;
      const cand = new THREE.Vector3(
        (Math.random() - 0.5) * b.x * 1.85,
        (Math.random() - 0.5) * b.y * 1.75,
        (Math.random() - 0.5) * b.z * 1.65
      );
      let ok = true;
      for (let p = 0; p < spawnPositions.length; p++) {
        if (cand.distanceTo(spawnPositions[p]) < minD) {
          ok = false;
          break;
        }
      }
      if (ok) spawnPositions.push(cand);
    }

    while (spawnPositions.length < this._shipCount) {
      spawnPositions.push(
        new THREE.Vector3(
          (Math.random() - 0.5) * b.x * 1.9,
          (Math.random() - 0.5) * b.y * 1.8,
          (Math.random() - 0.5) * b.z * 1.7
        )
      );
    }

    for (let i = 0; i < this._shipCount; i++) {
      const group = new THREE.Group();
      group.position.copy(spawnPositions[i]);

      const hullMat = new THREE.MeshStandardMaterial({
        color: hullColors[i % hullColors.length],
        metalness: 0.75,
        roughness: 0.35,
        emissive: new THREE.Color(0x050510),
        emissiveIntensity: 0.08,
      });

      const body = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.11, 0.55), hullMat);
      body.castShadow = true;
      body.receiveShadow = true;
      body.position.z = -0.05;
      group.add(body);

      const nose = new THREE.Mesh(
        new THREE.ConeGeometry(0.12, 0.32, 8),
        hullMat.clone()
      );
      nose.rotation.x = Math.PI / 2;
      nose.position.z = 0.38;
      group.add(nose);

      const wingGeo = new THREE.BoxGeometry(0.55, 0.03, 0.16);
      const w1 = new THREE.Mesh(wingGeo, hullMat.clone());
      w1.position.set(0, 0, -0.08);
      group.add(w1);

      const engineMat = new THREE.MeshStandardMaterial({
        color: 0xff4400,
        emissive: new THREE.Color(0xff6600),
        emissiveIntensity: 1.8,
        metalness: 0.4,
        roughness: 0.4,
      });
      const engine = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.07, 0.1, 10), engineMat);
      engine.rotation.x = Math.PI / 2;
      engine.position.set(0, 0, -0.38);
      group.add(engine);

      this.scene.add(group);

      const ship = new SpaceShip(group, body);
      ship.velocity.set(
        (Math.random() - 0.5) * 0.5,
        (Math.random() - 0.5) * 0.5,
        (Math.random() - 0.5) * 0.5
      );
      ship.nextSteerTime = Math.random() * 2;
      this.ships.push(ship);
    }
    this._updateHud();
  }

  _findShipUnderNdc(ndcX, ndcY) {
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.ships.length; i++) {
      this.ships[i].getProjectedNdc(this.camera, _scratchProj);
      if (_scratchProj.z <= -1 || _scratchProj.z >= 1) continue;
      const dx = _scratchProj.x - ndcX;
      const dy = _scratchProj.y - ndcY;
      const d = Math.hypot(dx, dy);
      const lim = this.ships[i].pickNdcRadius;
      if (d < lim && d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  _getAudioContext() {
    if (this._audioCtx) return this._audioCtx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    this._audioCtx = new AC();
    return this._audioCtx;
  }

  /**
   * Layered synthetic impact: sub thump + mid crack + filtered noise (no external assets).
   */
  _playImpactSound() {
    const ctx = this._getAudioContext();
    if (!ctx) return;

    const run = () => {
      const t = ctx.currentTime;
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.5, t);
      master.connect(ctx.destination);

      const o1 = ctx.createOscillator();
      o1.type = 'sine';
      const g1 = ctx.createGain();
      o1.frequency.setValueAtTime(210, t);
      o1.frequency.exponentialRampToValueAtTime(48, t + 0.15);
      g1.gain.setValueAtTime(0.5, t);
      g1.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
      o1.connect(g1).connect(master);
      o1.start(t);
      o1.stop(t + 0.45);

      const o2 = ctx.createOscillator();
      o2.type = 'triangle';
      const g2 = ctx.createGain();
      o2.frequency.setValueAtTime(380, t);
      o2.frequency.exponentialRampToValueAtTime(70, t + 0.09);
      g2.gain.setValueAtTime(0.11, t);
      g2.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
      o2.connect(g2).connect(master);
      o2.start(t);
      o2.stop(t + 0.16);

      const dur = 0.12;
      const n = Math.ceil(ctx.sampleRate * dur);
      const buf = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) {
        const e = 1 - i / n;
        d[i] = (Math.random() * 2 - 1) * e * e;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1650, t);
      bp.Q.setValueAtTime(3.2, t);
      const g3 = ctx.createGain();
      g3.gain.setValueAtTime(0.28, t);
      g3.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(bp).connect(g3).connect(master);
      src.start(t);
    };

    if (ctx.state === 'suspended') {
      ctx.resume().then(run).catch(() => {});
    } else {
      run();
    }
  }

  /**
   * Shatter ship meshes into procedural chunks in world space with outward impulses.
   * @param {SpaceShip} ship
   */
  _spawnDebrisFromShip(ship) {
    ship.group.updateMatrixWorld(true);
    ship.group.getWorldPosition(_scratchCenter);

    ship.group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mesh = obj;
      const geo = mesh.geometry;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const bb = geo.boundingBox;
      if (!bb) return;

      let baseColor = new THREE.Color(0x8ab0cc);
      const mat = mesh.material;
      if (mat && !Array.isArray(mat) && 'color' in mat) {
        baseColor = /** @type {THREE.MeshStandardMaterial} */ (mat).color.clone();
      }

      const parts = 4 + Math.floor(Math.random() * 5);
      for (let c = 0; c < parts; c++) {
        this._dLocal.set(
          THREE.MathUtils.lerp(bb.min.x, bb.max.x, Math.random()),
          THREE.MathUtils.lerp(bb.min.y, bb.max.y, Math.random()),
          THREE.MathUtils.lerp(bb.min.z, bb.max.z, Math.random())
        );
        this._dWorld.copy(this._dLocal).applyMatrix4(mesh.matrixWorld);

        const s = 0.034 + Math.random() * 0.072;
        const chunkGeo =
          Math.random() > 0.42
            ? new THREE.TetrahedronGeometry(s * (0.75 + Math.random() * 0.55), 0)
            : new THREE.BoxGeometry(
                s * (0.45 + Math.random() * 0.9),
                s * (0.45 + Math.random() * 0.9),
                s * (0.45 + Math.random() * 0.9)
              );

        const hull = baseColor.clone();
        const chunkMat = new THREE.MeshStandardMaterial({
          color: hull,
          metalness: 0.8,
          roughness: 0.28,
          emissive: hull.clone().multiplyScalar(0.12),
          emissiveIntensity: 0.22,
          transparent: true,
          opacity: 1,
        });

        const chunkMesh = new THREE.Mesh(chunkGeo, chunkMat);
        chunkMesh.castShadow = true;
        chunkMesh.receiveShadow = true;
        chunkMesh.position.copy(this._dWorld);
        chunkMesh.rotation.set(
          Math.random() * Math.PI * 2,
          Math.random() * Math.PI * 2,
          Math.random() * Math.PI * 2
        );
        this.scene.add(chunkMesh);

        _scratchOutDir.subVectors(this._dWorld, _scratchCenter);
        if (_scratchOutDir.lengthSq() < 1e-8) {
          _scratchOutDir.set(
            Math.random() - 0.5,
            Math.random() - 0.5,
            Math.random() - 0.5
          );
        }
        _scratchOutDir.normalize();

        const speed = 2.0 + Math.random() * 5.8;
        const velocity = _scratchOutDir.clone().multiplyScalar(speed).add(ship.velocity);

        this._debris.push({
          mesh: chunkMesh,
          velocity,
          angularVel: new THREE.Vector3(
            (Math.random() - 0.5) * 16,
            (Math.random() - 0.5) * 16,
            (Math.random() - 0.5) * 16
          ),
          life: 0,
          maxLife: 2.4 + Math.random() * 0.75,
        });
      }
    });
  }

  _updateDebris(delta) {
    const dt = Math.min(delta, 0.05);
    const gravity = 0.18;

    for (let i = this._debris.length - 1; i >= 0; i--) {
      const d = this._debris[i];
      d.life += dt;

      d.velocity.y -= gravity * dt;
      d.velocity.multiplyScalar(0.991);
      d.mesh.position.addScaledVector(d.velocity, dt);

      d.mesh.rotation.x += d.angularVel.x * dt;
      d.mesh.rotation.y += d.angularVel.y * dt;
      d.mesh.rotation.z += d.angularVel.z * dt;
      d.angularVel.multiplyScalar(0.984);

      const m = /** @type {THREE.MeshStandardMaterial} */ (d.mesh.material);
      const fade0 = d.maxLife * 0.5;
      if (d.life > fade0) {
        const u = (d.life - fade0) / (d.maxLife - fade0);
        m.opacity = Math.max(0, 1 - u);
        m.emissiveIntensity = 0.22 * Math.max(0, 1 - u);
      }

      if (d.life >= d.maxLife) {
        this.scene.remove(d.mesh);
        d.mesh.geometry.dispose();
        m.dispose();
        this._debris.splice(i, 1);
      }
    }
  }

  _tryBlastWithPointer(ndcX, ndcY) {
    const idx = this._findShipUnderNdc(ndcX, ndcY);
    if (idx < 0) return;
    this._destroyShipAt(idx);
  }

  _tryBlastPinch() {
    if (this._gameOver) return;
    if (!this._handDetected || !this._pinching) return;
    const rising = this._pinching && !this._pinchWasActive;
    if (!rising) return;
    this._tryBlastWithPointer(this._fingerNdc.x, this._fingerNdc.y);
  }

  _updateDwellBlast(delta) {
    if (this._gameOver) return;
    if (!this._handDetected) {
      this._dwellShipRef = null;
      this._dwellAccum = 0;
      return;
    }

    const idx = this._findShipUnderNdc(this._fingerNdc.x, this._fingerNdc.y);
    const ship = idx >= 0 ? this.ships[idx] : null;

    if (ship && ship === this._dwellShipRef) {
      this._dwellAccum += delta;
      if (this._dwellAccum >= DWELL_BLAST_SECONDS) {
        const blastIdx = this.ships.indexOf(ship);
        if (blastIdx >= 0) {
          this._dwellShipRef = null;
          this._dwellAccum = 0;
          this._destroyShipAt(blastIdx);
        }
      }
    } else {
      this._dwellShipRef = ship;
      this._dwellAccum = 0;
    }
  }

  _destroyShipAt(index) {
    const ship = this.ships[index];
    if (!ship) return;

    if (this._dwellShipRef === ship) {
      this._dwellShipRef = null;
      this._dwellAccum = 0;
    }

    this._playImpactSound();
    this._spawnDebrisFromShip(ship);

    this.scene.remove(ship.group);
    ship.group.traverse((ch) => {
      if (ch instanceof THREE.Mesh) {
        ch.geometry.dispose();
        const m = ch.material;
        if (Array.isArray(m)) m.forEach((x) => x.dispose());
        else m.dispose();
      }
    });

    this.ships.splice(index, 1);

    if (this.bloomPass) {
      this.bloomPass.strength = Math.min(0.88, this.bloomPass.strength + this._bloomBlastBoost);
    }

    if (this.ships.length === 0) {
      this._gameWon = true;
      this._gameOver = true;
    }
    this._updateHud();
  }

  _updateShips(delta, elapsed) {
    const b = this._bounds;
    const dt = Math.min(delta, 0.05);

    for (let i = 0; i < this.ships.length; i++) {
      const s = this.ships[i];

      if (elapsed >= s.nextSteerTime) {
        s.steerTarget.set(
          (Math.random() - 0.5) * b.x * 2,
          (Math.random() - 0.5) * b.y * 2,
          (Math.random() - 0.5) * b.z * 2
        );
        s.nextSteerTime = elapsed + 0.45 + Math.random() * 1.4;
      }

      this._scratchSteer.subVectors(s.steerTarget, s.group.position);
      this._scratchSteer.multiplyScalar(1.15 * dt);
      s.velocity.add(this._scratchSteer);
      if (s.velocity.length() > s.maxSpeed) s.velocity.setLength(s.maxSpeed);
      s.velocity.multiplyScalar(0.988);

      s.group.position.addScaledVector(s.velocity, dt);

      s.group.position.x = THREE.MathUtils.clamp(s.group.position.x, -b.x, b.x);
      s.group.position.y = THREE.MathUtils.clamp(s.group.position.y, -b.y, b.y);
      s.group.position.z = THREE.MathUtils.clamp(s.group.position.z, -b.z, b.z);

      if (Math.abs(s.group.position.x) >= b.x - 0.05) s.velocity.x *= -0.6;
      if (Math.abs(s.group.position.y) >= b.y - 0.05) s.velocity.y *= -0.6;
      if (Math.abs(s.group.position.z) >= b.z - 0.05) s.velocity.z *= -0.6;

      if (s.velocity.lengthSq() > 1e-5) {
        this._scratchLook.copy(s.group.position).add(s.velocity);
        s.group.lookAt(this._scratchLook);
      }
    }
  }

  _loadEnvironmentMap() {
    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(
      this.envMapUrl,
      (texture) => {
        texture.mapping = THREE.EquirectangularReflectionMapping;
        texture.colorSpace = THREE.SRGBColorSpace;
        this._envTexture = texture;

        if (this._envFromPmrem) {
          this._envFromPmrem.dispose();
        }
        const rt = this.pmremGenerator.fromEquirectangular(texture);
        this._envFromPmrem = rt;
        this.scene.environment = rt.texture;
        this.scene.background = texture;
      },
      undefined,
      () => {
        const fallback = createSolidDataTexture(new THREE.Color(0x020408), 4);
        fallback.mapping = THREE.EquirectangularReflectionMapping;
        this.scene.background = fallback;
      }
    );
  }

  _createLights() {
    this.sunLight = new THREE.DirectionalLight(0xffffff, 2.4);
    this.sunLight.position.set(6, 4, 8);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 0.5;
    this.sunLight.shadow.camera.far = 35;
    this.sunLight.shadow.camera.left = -10;
    this.sunLight.shadow.camera.right = 10;
    this.sunLight.shadow.camera.top = 10;
    this.sunLight.shadow.camera.bottom = -10;
    this.sunLight.shadow.bias = -0.0001;
    this.scene.add(this.sunLight);

    this.hemiLight = new THREE.HemisphereLight(0x6a8aaa, 0x080810, 0.12);
    this.scene.add(this.hemiLight);
  }

  _createStarField() {
    const count = 10000;
    const radius = 420;
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    const twinkleSpeeds = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      const u = Math.random();
      const v = Math.random();
      const theta = 2 * Math.PI * u;
      const phi = Math.acos(2 * v - 1);
      const r = radius * (0.92 + Math.random() * 0.08);
      const sinPhi = Math.sin(phi);
      positions[i * 3] = r * sinPhi * Math.cos(theta);
      positions[i * 3 + 1] = r * sinPhi * Math.sin(theta);
      positions[i * 3 + 2] = r * Math.cos(phi);

      sizes[i] = 1.2 + Math.random() * 3.5;
      phases[i] = Math.random() * Math.PI * 2;
      twinkleSpeeds[i] = 0.8 + Math.random() * 2.2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    geo.setAttribute('aTwinkleSpeed', new THREE.BufferAttribute(twinkleSpeeds, 1));

    this.starMaterial = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: STAR_VERTEX,
      fragmentShader: STAR_FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.starPoints = new THREE.Points(geo, this.starMaterial);
    this.scene.add(this.starPoints);
  }

  _setupPostProcessing(width, height) {
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const res = new THREE.Vector2(width, height);
    this.bloomPass = new UnrealBloomPass(res, this._bloomBaseStrength, 0.35, 0.88);
    this.composer.addPass(this.bloomPass);
  }

  _onMouseMove(event) {
    const ww = this.container.clientWidth || window.innerWidth;
    const hh = this.container.clientHeight || window.innerHeight;
    this.mouse.x = (event.clientX / ww) * 2 - 1;
    this.mouse.y = -(event.clientY / hh) * 2 + 1;
  }

  _onResize() {
    const ww = this.container.clientWidth || window.innerWidth;
    const hh = this.container.clientHeight || window.innerHeight;
    if (ww === 0 || hh === 0) return;

    this.camera.aspect = ww / hh;
    this.camera.updateProjectionMatrix();

    const pixelRatio = Math.min(window.devicePixelRatio, 2);
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(ww, hh);

    if (this.composer) {
      this.composer.setPixelRatio(pixelRatio);
      this.composer.setSize(ww, hh);
    }
  }

  render() {
    const delta = this.clock.getDelta();
    const elapsed = this.clock.elapsedTime;

    this._processVisionFrame();

    this.targetCameraZ = THREE.MathUtils.clamp(this._wheelTargetZ, 2.0, 12.0);
    this.currentCameraZ = THREE.MathUtils.lerp(
      this.currentCameraZ,
      this.targetCameraZ,
      this._cameraLerp
    );
    this.camera.position.z = this.currentCameraZ;

    this._updateFingerCursor();
    this._updateDebris(delta);

    if (!this._gameOver) {
      this._updateShips(delta, elapsed);
      this._updateDwellBlast(delta);
      this._tryBlastPinch();
      this._pinchWasActive = this._pinching;

      if (this.ships.length > 0) {
        this._timeRemaining -= delta;
        if (this._timeRemaining <= 0) {
          this._timeRemaining = 0;
          if (!this._gameWon) this._gameOver = true;
          this._updateHud();
        }
      }
    }

    if (this.bloomPass) {
      this.bloomPass.strength = THREE.MathUtils.lerp(
        this.bloomPass.strength,
        this._bloomBaseStrength,
        0.1
      );
    }

    if (this.starPoints) {
      this.starPoints.rotation.y = elapsed * 0.006;
      this.starPoints.rotation.x = Math.sin(elapsed * 0.025) * 0.01;
    }
    if (this.starMaterial) {
      this.starMaterial.uniforms.uTime.value = elapsed;
    }

    this._updateHud();

    this.composer.render();
  }

  start() {
    const loop = () => {
      this._raf = requestAnimationFrame(loop);
      this.render();
    };
    this._raf = requestAnimationFrame(loop);
  }

  stop() {
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
  }

  dispose() {
    this.stop();
    window.removeEventListener('mousemove', this._onMouseMove);
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('pointerdown', this._onPointerDown);
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }

    for (let i = 0; i < this.ships.length; i++) {
      const ship = this.ships[i];
      this.scene.remove(ship.group);
      ship.group.traverse((ch) => {
        if (ch instanceof THREE.Mesh) {
          ch.geometry.dispose();
          const m = ch.material;
          if (Array.isArray(m)) m.forEach((x) => x.dispose());
          else m.dispose();
        }
      });
    }
    this.ships = [];

    for (let i = this._debris.length - 1; i >= 0; i--) {
      const d = this._debris[i];
      this.scene.remove(d.mesh);
      d.mesh.geometry.dispose();
      /** @type {THREE.MeshStandardMaterial} */ (d.mesh.material).dispose();
    }
    this._debris = [];

    if (this._audioCtx) {
      this._audioCtx.close().catch(() => {});
      this._audioCtx = null;
    }

    if (this.starPoints) {
      this.starPoints.geometry.dispose();
      this.starMaterial.dispose();
    }

    if (this.pmremGenerator) {
      this.pmremGenerator.dispose();
    }
    if (this._envTexture) {
      this._envTexture.dispose();
    }
    if (this._envFromPmrem) {
      this._envFromPmrem.dispose();
      this._envFromPmrem = null;
    }

    this.composer?.dispose();
    this.renderer?.dispose();
    if (this.renderer?.domElement?.parentNode) {
      this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
    }

    if (this.gestureRecognizer) {
      this.gestureRecognizer.close();
      this.gestureRecognizer = null;
    }
    if (this._webcamVideo) {
      const stream = this._webcamVideo.srcObject;
      if (stream && 'getTracks' in stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
      this._webcamVideo.srcObject = null;
      this._webcamVideo.remove();
      this._webcamVideo = null;
    }
    if (this._mpGpuCanvas) {
      this._mpGpuCanvas.remove();
      this._mpGpuCanvas = null;
    }
    if (this._hudRoot) {
      this._hudRoot.remove();
      this._hudRoot = null;
    }
    if (this._fingerCursorEl) {
      this._fingerCursorEl.remove();
      this._fingerCursorEl = null;
      this._dwellRingEl = null;
    }
    this._visionReady = false;
  }
}
