---
name: game-craft
description: "Engineering and feel discipline for 2D and 3D games (Canvas 2D, Phaser, PixiJS, Three.js/WebGL, Godot): decoupled testable simulation, fixed timestep, game feel, asset manifests, and live verification."
disable-model-invocation: true
---

# Game Craft (2D & 3D Games)

Apply these invariants whenever building or modifying 2D or 3D games so they play smoothly, stay unit-testable via TDD, and avoid common vibe-coded game bugs.

## 1. Architecture & Library-First Picks
- **2D Web Games:** Pure **Canvas 2D** for lean arcade/action games, or **Phaser 3 / PixiJS** when tilemaps, camera systems, or large sprite batches are needed.
- **3D Web Games:** **Three.js** (with `GLTFLoader` for `.glb` assets, `OrbitControls` for camera debugging, and `rapier3d` / `cannon-es` when real rigid-body physics is needed — never hand-roll 3D collision manifolds).
- **Decouple Simulation from Rendering:** Keep pure game state, physics ticks, scoring, spawning, win/loss conditions, and deterministic PRNG in headless TypeScript/JS/Python modules with zero DOM/WebGL imports so core gameplay is unit-tested via Red→Green TDD.

## 2. Core Simulation & Performance Invariants
- **Fixed Timestep + `dt` Clamping:** Always clamp frame delta (`const dt = Math.min(rawDt, 0.05)`) and step simulation in fixed increments (e.g., `1/60s`) so tab-switching never teleports entities through walls.
- **Bounded Resources:** Cap active particles, projectiles, enemies, audio voices, and event listeners; recycle or prune offscreen/expired entities every tick; dispose Three.js geometries/materials/textures on scene teardown.
- **Clean Lifecycle:** Support clean `start → playing → paused → gameOver → restart` transitions with full state reset (score, timers, entities, input state, audio).

## 3. Game Feel & Polish
- **Responsive Controls:** Add input buffering (80–120ms) and coyote time (~100ms) for platformers/action games; handle key-up on `window.blur` so movement never sticks; support keyboard + pointer/touch cleanly.
- **Juice with Restraint:** Crisp hitstop (30–60ms), subtle camera trauma/shake (decaying cleanly, honoring `prefers-reduced-motion`), clear hit flashes, readable HUD contrast, and lightweight Web Audio API synthesized SFX (unlocked on first user gesture, with a mute toggle).
- **Visual Readability:** Strong foreground-vs-background value contrast, clear hitboxes matching visual silhouettes, and immediate visual feedback on every player action.

## 4. Procedural-First vs. Generated Assets
- **Stylized / Arcade / Low-Poly:** Procedural Canvas 2D pixel matrices, crisp geometric shaders, or low-poly Three.js meshes are fast, zero-dependency, and often look cohesive out of the box — do **not** generate external images unless rich illustrated art or complex 3D meshes are actually needed.
- **Rich 2D Art (`generate_image` when `needsAssets` is active):** Use `preset: "sprite_2d"` / `"tileset_2d"` / `"hero_banner"` with `transparent: true` and `spriteGrid` (emits `.atlas.json`), and pass `referenceImagePath` across follow-up assets so palette & art style stay consistent.
- **3D Models (`generate_3d_asset` when `needsAssets` is active):** For stylized/modular props, use `action: "blender_procedural"` (\$0 CPU headless Blender → `.glb`); for organic hero models with a Meshy/Tripo key, generate a clean 2D concept sheet first (`generate_image`) and feed it via `conceptImagePath`. Always validate `.glb` via `inspect_glb` and normalize scale/origin.

## 5. Honest Live Verification
- Run headless simulation unit tests via native `bash` first.
- Serve the game locally and verify in Chrome (`chrome_navigate` + `chrome_execute_js` + `chrome_screenshot`): confirm the canvas/WebGL context initializes with non-zero dimensions, `requestAnimationFrame` advances cleanly, interactive input updates state, and there are **0 console/page errors** (including zero missing asset 404s).
