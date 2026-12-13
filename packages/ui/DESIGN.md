# Shared browser UI

Use the operation-first Workflow Portal as the visual reference, not as a universal page layout. Each page should expose the current task, a clear primary action, and only the supporting information needed to act safely. Use the shared system font, neutral palette, soft borderless surfaces and consistent radii; the CSS in src/index.ts is the authority for values. Keep secondary actions quieter than the primary action, controls visibly bounded when needed, and status/errors distinguishable without relying on color alone.

Use the existing renderer, surface/panel, button, icon-button and field styles; keep page-specific layout, workflow capsules, native dialogs, event handling and business state local. Prefer native controls, visible keyboard focus, touch-sized actions, responsive wrapping, system light/dark themes and no unnecessary layout shifts. Disclose low-frequency details on demand, never hide information required to establish identity, exact target, authority or recovery.

Capitalize the first letter of user-facing English labels and choices, preserving remaining characters and underlying values. Keep paths, URLs, commands, literal data and intentional uppercase workflow names unchanged.

Check actual rendered pages and representative task states before changing shared styles. No separate component runtime, token generator, hosted assets or duplicated style contract.
