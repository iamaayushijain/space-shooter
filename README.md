# Aether — Digital Void

A browser-based 3D scene built with **Three.js**: a starfield and reflective environment, procedural spaceships, bloom post-processing, and **MediaPipe** hand gestures so you can target and destroy ships without touching the keyboard.

## Requirements

- **Node.js** 18+ (recommended)
- A **webcam** for hand tracking (optional — mouse works as a dev fallback)
- A modern browser with **WebGL2** and **WebAssembly**

## Quick start

```bash
npm install
npm run dev
```

Open the URL Vite prints (usually `http://localhost:5173`). Allow camera access when prompted so gesture recognition can start.

### Other scripts

| Command        | Description              |
| -------------- | ------------------------ |
| `npm run dev`  | Local dev server (Vite)  |
| `npm run build`| Production build → `dist/` |
| `npm run preview` | Serve the production build |

## How to play

- **Hand tracking**: Your index finger is shown as an on-screen cursor. Aim at a ship and **pinch** (thumb and index close together) to destroy it, or **keep the tip on the same ship for about 3 seconds** for an auto-blast.
- **Mouse**: Click a ship as a fallback when you are not using the camera.
- Destroying a ship spawns **procedural debris** and a short **synthesized impact** sound (no audio files).

## Configuration

- **Environment / sky**: In `src/main.js`, the scene is constructed with `envMapUrl`. The default export `MILKY_WAY_ENV_PLACEHOLDER_URL` in `src/Scene.js` points at a sample equirectangular HDR-style image; replace it with your own JPG/PNG URL or local asset path for a custom backdrop.
- **MediaPipe**: Gesture recognition loads model and WASM from Google’s CDN and jsDelivr (see constants at the top of `src/Scene.js`). You need network access on first load unless you self-host those assets.

## Tech stack

- [Vite](https://vitejs.dev/) — bundler and dev server
- [three.js](https://threejs.org/) — WebGL rendering, post-processing (Unreal Bloom)
- [@mediapipe/tasks-vision](https://www.npmjs.com/package/@mediapipe/tasks-vision) — `GestureRecognizer` for hand landmarks and pinch-style interaction

## Project layout

- `src/main.js` — bootstraps `AetherDigitalVoid`, starts the loop, enables hand tracking
- `src/Scene.js` — scene graph, ships, debris, audio, gesture picking, render pipeline
- `index.html` — full-page canvas shell

## Notes

- **Audio**: Browsers may keep `AudioContext` suspended until a user gesture; the first pinch or click usually unlocks impact sounds.
- **Camera**: Hand tracking runs in the browser; use **HTTPS** or `localhost` if the browser blocks `getUserMedia` on plain HTTP.

## License

Private / unspecified — add a `LICENSE` file if you plan to distribute the project.
