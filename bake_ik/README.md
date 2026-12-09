# bake_ik

A Regolith filter that turns custom `.ik.json` config files into Bedrock Molang animations that make entity limbs follow target bones automatically (generates Molang-based inverse kinematics for you).

## Installation

Make sure [Deno](https://deno.com/) is installed, then install the filter in your Regolith project:

```bash
regolith install github.com/Nusiq/regolith-filters/bake_ik
```

During installation, Regolith copies the filter's default `data/` files into your project's `data` folder under `bake_ik/` (by default `packs/data/bake_ik/`):
- **`ik.schema.json`** — JSON Schema for `.ik.json` autocomplete and validation (reference it via `"$schema": "./ik.schema.json"` or VS Code's `json.schemas` setting).
- **`molang_ik_preview.js`** — Blockbench plugin for previewing two-pass IK live while animating (**File -> Plugins -> Load Plugin from File**).

Regolith only copies these files if the `bake_ik` data folder doesn't exist yet, so it will never overwrite your configs on later installs or updates. To refresh those default files later, keep your `.ik.json` files safe, delete `packs/data/bake_ik/`, and reinstall the filter.

## Getting Started

Here is the simplest setup to make an arm follow a target bone:

1. **Add target and pole bones in Blockbench (`.geo.json`)**
   - Create a new **bone (group)** for the target (e.g. `arm_ik_target`) and an optional pole bone (`arm_ik_pole`) to control which way the elbow bends. Don't leave marker cubes loose inside another bone.
   - Put both bones **outside** the limb chain (never inside `upper_arm`, `forearm`, or `hand`). They can share the same parent as the arm or sit under another bone — that's handled automatically.
   - Place the target pivot on the tip you want to move (e.g. at the `hand` pivot) so there's no dead zone at rest.
   - Place the pole bone in the direction the joint should bend (e.g. behind the elbow). Keep your rest limb bones straight — no pre-bending needed.

2. **Create a `.ik.json` file in your Regolith `data` folder**

   Example `packs/data/bake_ik/my_mob.ik.json` (any folder inside `data` works):

   ```json
   {
   	"$schema": "./ik.schema.json",
   	"namespace": "my_pack",
   	"entity": "my_mob",
   	"geometry": ":RP/models/entity/my_mob.geo.json",
   	"entityFile": ":RP/entity/my_mob.entity.json",
   	"animationOutput": ":RP/animations/my_mob.ik.animation.json",
   	"controllerOutput": ":RP/animation_controllers/my_mob.ik.animation_controller.json",
   	"chains": [
   		{
   			"name": "arm",
   			"bones": ["upper_arm", "forearm"],
   			"endEffector": "hand",
   			"target": "arm_ik_target",
   			"poleTarget": "arm_ik_pole"
   		}
   	]
   }
   ```

   - `bones`: the bones that rotate (parent to child).
   - `endEffector`: the tip bone or locator that chases `target` (don't put it inside `bones`).
   - Paths are relative to the `.ik.json` file by default, or start with `:` to start from Regolith's root (`:RP/...`, `:BP/...`, `:data/...`).

3. **Run the filter**

   ```bash
   regolith apply-filter bake_ik
   ```

   This creates the animation and controller files and updates your `.entity.json` automatically (safe to run again whenever you edit the config or model).

4. **Animate the target**
   - Create a regular Bedrock animation (e.g. `wave`) that moves `arm_ik_target` (and `arm_ik_pole` if needed).
   - Register it in `.entity.json` and list it **before** `ac.ik.arm` in `scripts.animate`:

   ```json
   "animate": [
   	"wave",
   	"ac.ik.arm"
   ]
   ```

> [!WARNING]
> ⚠️ **Animation order matters!** ⚠️
> 
> Bedrock evaluates `scripts.animate` from top to bottom. If an animation is placed **after** `ac.ik.*`, your target moves *after* IK has already solved — so the limb won't follow it.
> 
> Always keep `ac.ik.*` at the **bottom** of `scripts.animate`. Re-running `bake_ik` moves `ac.ik.*` to the end automatically *(note: it strips `//` comments from `.entity.json`)*.

5. **Optional: preview live in Blockbench**

   Load `molang_ik_preview.js` (installed in `<dataPath>/bake_ik/molang_ik_preview.js`, e.g. `packs/data/bake_ik/molang_ik_preview.js`) in Blockbench via **File -> Plugins -> Load Plugin from File**.
   - Open your `.geo.json` and import both your target animation and the baked `.ik.animation.json`.
   - Switch to **Animate** mode and either layer `*.ik_solve.<chain>` with your animation or turn on **Animation -> Auto-Apply Molang IK** to preview live while dragging keyframes.

## Why `apply-filter` Instead of `run` / `watch`?

Normally Regolith filters run during `regolith run` or `regolith watch`, which leaves your source folder untouched and only puts generated files in the exported build.

`bake_ik` works best with `regolith apply-filter` because you want the baked `*.ik.animation.json` file saved directly in your project so you can load it in Blockbench and see IK working live while animating targets. You only need to re-run it when you change the model's bone pivots or `.ik.json` config, not when editing animations. *(If you don't need Blockbench preview, you can still add `bake_ik` to a regular profile and run it with `run` / `watch`.)*

## Commands

- **`regolith apply-filter bake_ik`**
  Finds every `*.ik.json` file inside your Regolith `data` folder, builds all IK animations/controllers, updates the target `.entity.json` files, and writes the changes back to your project.
- **`regolith apply-filter bake_ik data/bake_ik/my_mob.ik.json`**
  Runs only on the config file(s) you name instead of every config in `data`.
- **`regolith apply-filter bake_ik -- --dry-run`**
  Checks your configs and prints what would be written without changing any output files.
- **`regolith apply-filter bake_ik -- --help`**
  Prints the CLI help message.

## Config Options

Full JSON schema: [ik.schema.json](./data/ik.schema.json).

### Top-level options

Paths below are relative to the `.ik.json` file by default, or start with `:` to skip `..` and resolve from Regolith's root (`:RP/...`, `:BP/...`, `:data/...`).

- **`namespace`** *(required)*: namespace used inside generated animation and controller identifiers (e.g. `"my_pack"` -> `"animation.my_pack.my_mob.ik_solve.arm"`).
- **`entity`** *(required)*: short name used inside generated animation/controller IDs and default output filenames.
- **`geometry`** *(required)*: path to `.geo.json`.
- **`entityFile`** *(required)*: path to `.entity.json` to update; if the file does not exist yet, `bake_ik` creates a minimal `.entity.json` with only the generated IK entries (useful for keeping IK separate and merging into a main `.entity.json`, e.g. with ModularMC `onConflict: "merge"`).
- **`chains`** *(required)*: list of IK chains on this entity.
- **`$schema`**: optional path to `ik.schema.json` for editor autocomplete.
- **`geometryId`**: geometry name to pick if `.geo.json` has more than one (default: first).
- **`animationOutput`**: where to write the generated animation file (default: `<entity>.ik.animation.json` next to the config).
- **`controllerOutput`**: where to write the generated controller file (default: `<entity>.ik.rp_ac.json` next to the config; ignored when `generateController` is `false`).
- **`generateController`**: if `false`, skips generating the animation controller file and `ac.ik.*` entries in `entityFile` so you can trigger `ik_read_<chain>` / `ik_solve_<chain>` from your own animation controller (default `true`).

### Per-chain options
- **`name`** *(required)*: short chain name used in variables and animation/controller IDs (e.g. `arm`).
- **`bones`** *(required)*: ordered parent-to-child list of bones that rotate. Each entry is a bone name or `{ "name": "...", "constraint": { ... } }`.
- **`target`** *(required)*: bone whose live position the tip tries to reach.
- **`endEffector`**: child bone or locator on the last chain bone marking the tip (auto-detected if omitted and `tipOffset` isn't set).
- **`tipOffset`**: `[x, y, z]` offset from the last bone's pivot if there is no `endEffector` bone or locator.
- **`poleTarget`**: optional bone controlling which direction the middle joint (elbow/knee) bends toward.
- **`poleAngle`**: fixed twist angle in degrees around the line from root to target (`analytic_2bone` and `fabrik`, default `0`).
- **`solver`**: `"auto"` (default), `"analytic_2bone"`, `"fabrik"`, or `"ccd"`.
- **`iterations`**: loop count for iterative solvers (`fabrik` default `8`, `ccd` default `10`; ignored by `analytic_2bone`).
- **`constraints`**: per-bone limits keyed by bone name (merged with any inline `constraint` in `bones`).
- **`enableCondition`**: Molang expression that turns the chain on/off, e.g. `"q.property('my_pack:ik_on')"` (default `"v.ik_<chain>_enabled"`).
- **`defaultEnabled`**: starting state when the entity spawns (`true` -> on, default `true`).
- **`blendTransition`**: fade time in seconds when turning IK on or off (default `0.15`).
- **`overridePreviousAnimation`**: if `true` (default), IK replaces earlier animations on the limb bones instead of adding on top of them.
- **`targetSource`**: `"bone"` (default, tracks animated bones) or `"variables"` (skips `ik_read` and reads `v.ik_<chain>_tx/ty/tz` and `px/py/pz` set by your own Molang).

## Solvers

`"auto"` picks based on your chain:
- 2 bones (unless the first bone is locked to a 1-axis hinge) -> **`analytic_2bone`**
- 3+ bones (or 2 bones with a 1-axis hinge root) with any `constraints` -> **`ccd`**
- 3+ bones with no constraints -> **`fabrik`**

From fastest to slowest:
1. **`analytic_2bone`** *(fastest)*: direct math with no loop. Great for standard arms and legs, and supports an exact 1-axis hinge on the elbow/knee. Constraints on the shoulder/hip just clamp at the end.
2. **`fabrik`** *(middle)*: lightweight vector loop (default 8 passes) that works smoothly for tentacles/tails and follows an animated `poleTarget`. Constraints are only clamped at the end.
3. **`ccd`** *(slowest)*: rotates joints one at a time inside a loop (default 10 passes) and clamps limits on every step so other joints adjust to still reach the target. Best when constrained chains or constrained root bones need to compensate. Uses `poleTarget`'s rest position only for a starting bend hint (doesn't follow animated poles or `poleAngle`).

## Constraints

Numbers are relative to the bone's rest pose (`0` means rest pose, matching Blockbench's rotation sliders when the bone starts at `[0, 0, 0]`):
- **`axes`**: allowed local axes (`"x"`, `"y"`, `"z"`). Any axis left out stays locked at `0`.
- **`limits`**: min/max degrees from rest per axis.

Example locking an elbow to only bend on X between `-150°` and `0°`:

```json
{ "name": "forearm", "constraint": { "axes": ["x"], "limits": { "x": [-150, 0] } } }
```

## Why Two Animations (`ik_read` and `ik_solve`)

- **Guaranteed order**: inside a single Bedrock animation, bones don't always run in JSON order. Splitting into `ik_read` then `ik_solve` makes sure all target positions are saved into `v.ik_*` before any limb bone solves on that same frame (no 1-frame lag).
- **Different override rules**: `ik_read` uses `override_previous_animation: false` so it reads your target animation without erasing it, while `ik_solve` uses `override_previous_animation: true` so the solved pose replaces older limb animations. (`ik_read` isn't generated if `targetSource` is `"variables"`.)

## Tests

Install the test project's filter dependencies once, then run unit tests + the Regolith `filter_tester` integration test:

```bash
cd test && regolith install-all && cd ..
deno task test
```
