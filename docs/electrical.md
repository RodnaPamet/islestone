# Electrical design

An electrical design canvas is a canvas (`docs/canvas.md`) of its own kind: a single-line diagram of a low-voltage solar installation, drawn with typed, connected symbols. Sub-phase 4.6 builds it in eight parts (owner decision 416; `docs/porting/maps/4.6.md`, "Effort and order"); this page describes what is built. ADR 0016 §10 records the decisions, ADR 0006 "Electrical design" the words.

Built: **4.6a**, the canvas kind, the symbols and conductors, the inspector, the workspace setting and the starter. Not built: the equipment library (4.6b), connectivity checks (4.6c), tables, export, the print view and work items from symbols (4.6d), the array grid and roof underlay (4.6e), utility-scale symbols (4.6f), the IEC 62446-1 pack and the server PDF (4.6g) and the multi-line view (4.6h).

## The canvas kind (decision 401)

- `Page.canvasKind` (`CanvasKind` `WHITEBOARD ELECTRICAL_DESIGN`; migrations `20270117120000_canvas_kind_enum`, the enum alone, and `20270117120100_canvas_kind`) is set when a canvas is made and never changes: NULL exactly on a text page (CHECK `Page_canvas_kind_on_canvas`), a canvas made without one a whiteboard (the BEFORE INSERT trigger `page_canvas_kind_default`, so the previous image's creates still pass), and the trigger `page_canvas_kind_immutable` refusing a change for every writer (`PAGE_CANVAS_KIND_IMMUTABLE`). Every canvas made before 4.6a is a whiteboard.
- `POST /pages { kind: 'CANVAS', canvasKind }` takes `WHITEBOARD` (the default) or `ELECTRICAL_DESIGN`; a `canvasKind` on a text page is a 400. An electrical design canvas is made only while the workspace's setting is on: 409 `ELECTRICAL_DESIGN_OFF` otherwise. `PAGE_CREATED` names the kind.
- The client-safe names are `src/lib/canvas/kind.ts` (`whiteboard`, `electricalDesign`, `canvasKindOf`). What each kind holds is `CANVAS_KIND_SHAPES` and `CANVAS_KIND_BINDINGS` in `src/lib/canvas/schema.ts` (`kindAdmits`): a whiteboard the generic set and its connectors; an electrical design canvas the electrical symbols, conductors and terminal bindings with text, frames and the work item shape. No sticky, geo shape, arrow, freehand line or image on an electrical design canvas (an underlay is 4.6e's), no electrical symbol on a whiteboard.
- **Every shape stays registered** in the editor and the canvas schema whatever the kind (decision 411), so a canvas renders anywhere. The kind decides what the toolbar offers (`CanvasEditor.tsx`'s `KEPT_TOOLS`: select, hand, text, frame and eraser on an electrical design canvas, plus its own palette), what the browser's binding takes from another client (a record the kind does not admit is never put in the store, never written to the document), what the private port's `canvas` change accepts (422 `KIND`) and what the store path keeps (dropped and counted as `kind`).

## The spec (`src/lib/electrical/spec.ts`; decision 413)

One client-safe table says everything about the LV symbols: each symbol's group, size, typed fields with units and bounds, the fields the checks will need, and its terminals. Both validators are generated from it, so the two sides cannot drift:

- **tldraw's**, registered on the shape and binding utils and the tests' headless store (`ELECTRICAL_SHAPE_PROPS`, `CONDUCTOR_SHAPE_PROPS`, `TERMINAL_BINDING_PROPS`). tldraw validates props key by key, so its symbol validator holds every field of every symbol, each optional and bounded. They are structural (`{ validate }`), so the module holds no tldraw code.
- **Islestone's Zod** (`electricalPropsSchema`, `conductorPropsSchema`, `terminalBindingPropsSchema`), through which the canvas schema parses every record on both sides: discriminated on `symbol`, strict per symbol, so a symbol holds its own fields and no other, with the same bounds.

A field is declared once (`ELECTRICAL_FIELDS`) and means one thing on every symbol that has it. Bounds are the map's: voltages 0 to 1,500 V, currents 0 to 10,000 A, powers 0 to 100,000 kW, lengths 0 to 10,000 m, cross-sections from IEC 60228's series (a closed list), temperature coefficients −2 to +2 %/K, counts whole with caps (modules in series 1 to 100, strings in parallel 1 to 1,000, MPPT inputs 1 to 32, ways 1 to 96), text at most 120 characters. A value out of bounds, a field another symbol owns or an unknown symbol is refused like any invalid record. No value is required to draw a symbol; a value a check needs and the drawing lacks will make that check "Not checked" (4.6c).

**The symbols** (28, in the palette's groups): Generator (PV module, PV string, PV array, optimiser), DC side (combiner box, fuse, isolator, SPD), Conversion (inverter, hybrid inverter, charge controller), Storage (battery), AC side (circuit breaker, RCD, RCBO, contactor, changeover switch, distribution board, busbar), Metering (meter, current transformer, monitoring device), Grid (grid connection point), Earthing (earth electrode, earthing terminal), and Other (generator, load, EV charger).

**Terminals.** Each symbol declares its terminals (`id`, a place on its box's outline, a `system`: `DC`, `AC1`, `AC3`, `PE` or `DATA`, and a role); some are generated from a count (an inverter's MPPT inputs `mppt-1` to `mppt-N`, a combiner box's inputs, a distribution board's ways). At most `ELECTRICAL_TERMINALS_MAX` (64) a symbol, so a board draws at most 62 way terminals (`BOARD_WAY_TERMINALS_MAX`) whatever its `ways` (up to 96) says. Single-line only (decision 404): one terminal stands for a circuit's conductors.

## The shapes and the binding (`src/components/canvas/electrical/`)

- `ElectricalShapeUtil` (`islestone-electrical`): the symbol drawn by `ElectricalSymbolGlyph` (`symbols.tsx`, Islestone's own SVG following IEC 60617's conventions, decision 402; `currentColor`, so it follows the theme) in the box its spec gives it; never resized or edited in place; turned a quarter at a time by the inspector's "Turn a quarter" (no rotate handle), so its terminals stay on the diagram's grid. Its search text is its designation and model (`shapeText`).
- `ConductorShapeUtil` (`islestone-conductor`): two handles, drawn straight or orthogonal (`conductorPath`), with its system, designation, cross-section, material, length and installation method. A dragged end within `TERMINAL_JOIN_RADIUS` (12 units) of a terminal snaps to it and is bound.
- `TerminalBindingUtil` (`islestone-terminal`): `fromId` the conductor, `toId` the symbol, `{ end, terminalId }`. Moving, turning or changing the symbol moves the bound end with it; a terminal the symbol no longer has (fewer inputs) lets the end go; deleting the symbol leaves the conductor with a loose end.
- `ConductorTool`: press and drag to draw a conductor, as tldraw's line tool does.
- These are built by `createElectricalTldraw(runtime)` with tldraw's runtime handed in by `CanvasEditor.tsx`, the one door to tldraw: the module imports tldraw's types only and is reached only from the editor's own chunk (`tests/guards/canvas-editor-single-seam.test.ts`).
- The store path keeps a terminal binding only when it joins a conductor's end to a terminal its symbol has, one binding for each end (the first by id); any other is dropped as `dangling`.

## The inspector (`ElectricalPanel.tsx`)

A side panel beside the canvas (never over its bottom-right corner, where tldraw's watermark is) on an electrical design canvas, shown only when the server says the setting is on (`electricalCanvasTools`, asked by the page): the palette (each symbol by group, and the conductor tool) and the inspector for the one selected symbol or conductor. Each field is typed: a number with its unit, parsed with a decimal point or comma, refused outside its bounds or not whole where it must be (nothing is written until it parses); a closed list as a picker; text trimmed. An emptied field is taken off the shape. The fields a check will need are marked "Needed for checks" and the missing ones counted. A reader sees the values read-only and no palette. A change is one `editor.run`, so one undo.

## The setting (decision 411)

`TenantElectricalDesignSettings`, one row per workspace, no row off (off by default), with `version`; row-level security, its own grants and no DELETE for `app_user` (a setting is turned off, never removed). `GET /electrical-design-settings` (`admin.view`) and `PUT` (`admin.manage`, `If-Match` the version read, `0` while no row is saved; 409 `VERSION_CONFLICT`), written only by `usecases/electrical-design-settings.ts` under the workspace's advisory lock, audited `ELECTRICAL_DESIGN_SETTINGS_CHANGED` with the value before and after. Settings → Electrical design (`ElectricalDesignSettings.tsx`, `settingsPageAccess().electricalDesign`).

On, "New canvas" offers Whiteboard, Electrical design and the Solar single-line diagram (`canvasKindOffer`, asked on the server), and an electrical design canvas offers its palette and inspector. Off, "New canvas" makes a whiteboard with no choice shown, and an electrical design canvas opens with its symbols drawn, its text tools and no palette or inspector; the store path keeps every symbol and conductor (the kind decides what is stored, never the setting).

## The bundle

The palette, the inspector, the shape utils and the symbol drawings are in the canvas editor's own chunk (`next/dynamic`, `docs/canvas.md`, "The bundle"); "New canvas"'s kind choice is its own module loaded on demand (`CanvasKindChoice.tsx`). Settings → Electrical design is recorded in `scripts/first-load-js.json`.

## The starter (decision 412)

"Solar single-line diagram" makes an electrical design canvas and opens it with `?starter=solar-sld`. The first editable open of that canvas, while it is still empty, draws `solarStarter` (`src/lib/electrical/starter.ts`, a constant in code) in the person's own editor, as their own edit, then drops the parameter from the address: a PV string (PV1, ten modules), an inverter (INV1), a distribution board (DB1, four ways), a bidirectional meter (M1) and the grid connection point (GRID), in a column, joined by four conductors (W1 to W4) bound at both ends. A canvas that already holds anything is left alone. There is no template model.

## Revision 4 (`src/lib/canvas/schema-upgrade.ts`)

`CANVAS_SCHEMA_REVISION` is 4. The step from 3 drops the stored tldraw schema (the electrical shapes and binding change tldraw's store schema), which the first revision-4 writer states again; every record of revision 3 parses unchanged. A client on another build is read-only until it reloads (decision 387).

## Tests

`tests/unit/electrical/` (the spec, the geometry, the starter), `tests/unit/canvas/electrical-kind.test.ts` and the electrical cases of `tests/unit/canvas/schema.test.ts` and `schema-upgrade.test.ts` (both validators over the same fixtures, the bounds, the kinds, the projection's drops), `tests/rendered/electrical-symbols.test.tsx` (every symbol drawn with its terminals where the spec puts them), `tests/rendered/electrical-panel.test.tsx`, `tests/rendered/electrical-design-settings.test.tsx`, the kind choice and the editor's props in `tests/rendered/pages.test.tsx`, `tests/integration/electrical-design-settings.test.ts` (the setting, the kind's create rule and triggers, two-tenant isolation) and the electrical cases of `tests/integration/canvas-collab.test.ts` (two editors converging on symbols, conductors and terminal bindings over the real collaboration server; the kind held by the binding, the private port and the store; the setting turned off keeping every symbol).
