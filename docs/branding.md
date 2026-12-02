# Branding and white-label

Briefing Portal is designed to be deployed under another organization's name
without forking the application. The default brand is Briefing Portal by Harbor
Initiative; a branded instance changes identity and appearance values while
keeping the product's structure, behavior, and accessibility contract.

This document describes that contract, the setup path, and the token boundary a
brand may safely change.

## The white-label contract

**One codebase per brand means one deployment of the same codebase, configured
for that brand.** Each brand runs its own instance, database, content origin,
and storage. There is no per-customer branch, no copied application tree, and no
multi-tenant white-label mode inside one instance.

The brand is runtime data stored in the instance settings:

```ts
type Brand = {
  name: string;
  mark: string;
  favicon: string;
  footer: string;
  supportEmail: string;
};
```

The selected material is a separate instance setting. Members may override
their material and light/dark choice, so a brand controls the default
appearance, not the only appearance.

### What a brand controls

- Instance name, short name behavior, document title, and application name.
- The compact brand mark shown in the rail, mobile bar, and sign-in.
- Favicon (a local path or an `https://` URL) and the generated install icon.
- Optional footer line.
- Support email stored with the brand and shown in the Admin preview.
- The instance default material and therefore the default palette.
- Access policy, import gate, home copy, and pattern registry through Admin.
  These are instance operations, not brand identity, but they are part of the
  same configuration surface.

### What a brand does not control without a product change

- Information architecture, routes, navigation labels, and screen structure.
- The component inventory and the behavior of components.
- The content contract, reader modes, security boundaries, or access model.
- Per-page layouts, a custom home page design, or a bespoke login flow.
- A full image logo in place of the text mark. The shipped brand surface is a
  short text glyph plus a favicon; an image lockup is a component change.
- A new material as an instance-only setting. Adding a material is a code change
  to the shared palette and manifest maps, reviewed once for every instance.

If a brand needs one of those, the correct path is an upstream product change
that every instance can use, not a permanent fork.

## The 70/30 boundary

The working rule is **70% shared product, 30% brand layer**. The ratio is a
design rule of thumb, not a measurement of lines or pixels. It keeps the
question "is this customization or a fork?" answerable.

| Shared product (70%) | Brand layer (30%) |
|---|---|
| Library-first information architecture | Brand name and mark |
| Routes, navigation, and screen composition | Favicon and install icon glyph |
| Component inventory and interaction behavior | Footer line and support contact |
| Copy for system states, errors, and empty states | Instance default material |
| Reading, annotation, sharing, and Workbench flows | Light/dark/system default behavior for signed-out and first-run surfaces |
| Content contract, content isolation, and access boundaries | Access policy and import gate values |
| Type roles, spacing, geometry, motion, accessibility | Palette values within the material token contract |

The boundary is enforced in three places:

1. **Settings schema.** Brand values are typed and validated. A mark is at most
   four characters; a favicon must be a local absolute path or an `https://`
   URL; footer copy is length-limited; support email is validated.
2. **Token names.** Product components reference semantic token names such as
   `--accent`, `--surface`, or `--font-reading`. They do not contain brand
   colours or brand font names.
3. **Code review.** Layout and component changes are product changes. A pull
   request that special-cases one brand's structure is out of contract even if
   it renders correctly.

## Setup path

A new brand is configured once, through the same setup flow every instance
uses. The setup token comes from the deployment environment and is checked once;
it is not stored in the database.

1. **Verify the setup token.** Open `/setup` with the one-time token. Setup is
   locked until the token is accepted.
2. **Pass infrastructure checks.** The flow reports database, storage, and mail
   readiness and validates the content origin. Setup does not write settings
   while a required check fails.
3. **Create the owner and access policy.** Enter the owner email, the allowed
   email domain, and optional exact addresses. Outside demo mode, consumer
   mailbox domains are rejected. The owner address is always allowed.
4. **Set instance identity.** Enter the instance name (up to 80 characters),
   choose one of the eight materials, and add an optional footer.
5. **Complete setup.** The owner account is created, or the owner is signed in
   directly in demo mode, and the settings become active.
6. **Refine the brand in Admin.** Open `/admin#brand` to set the mark, favicon,
   support email, and footer. Every form previews the result before saving.
7. **Verify the instance.** Check the rail and mobile bar, sign-in, a shared
   briefing page, the PWA install prompt/icon, and both themes at phone and
   desktop widths. Run the reduced-motion path as well.

A repeatable deployment can apply these values through the same settings rather
than editing source. For automated environments, seed the brand and material
settings before first use; the setup form remains the supported manual path.

## The brand surface in the product

| Value | Where it appears | Rules |
|---|---|---|
| `name` | Document title, application name, rail/mobile bar, sign-in, shared briefing pages, PWA name and short name, Operations instance label | Required. Setup caps it at 80 characters; the manifest shortens long names for install surfaces |
| `mark` | Rail and mobile bar glyph, sign-in, generated install icon | Optional; falls back to the first character of the name, then `B`; Admin caps it at four characters. The install icon uses the first two characters |
| `favicon` | Browser icon and metadata | Local absolute path such as `/favicon.ico`, or an `https://` URL; protocol-relative URLs are rejected |
| `footer` | You page footer | Optional, up to 500 characters; it is not a second navigation area |
| `supportEmail` | Stored with the brand and shown in the Admin brand preview | Optional; must be a valid address when set |
| material | Default palette and theme colour for the instance | One of the eight shipped materials; members may choose another in You |

The install manifest is generated per instance: name, glyph, background, and
theme colour come from the settings and the selected material. The app ships no
binary brand assets. That is deliberate: a text mark plus a generated icon is
enough for a white-label preview and avoids shipping a customer logo in the
public repository.

## Tokens

Brand identity selects or feeds tokens; it does not bypass them. Appearance is
token-driven. The application uses two layers.

### Portable tokens

`web/packages/ui/src/tokens.css` defines the `--bp-*` namespace used by shared
components:

| Group | Examples |
|---|---|
| Type | `--bp-font-sans`, `--bp-font-serif`, `--bp-font-mono`, `--bp-font-display`, `--bp-font-reading`, `--bp-text-xs` through `--bp-text-3xl`, `--bp-leading-*`, `--bp-measure` |
| Space | `--bp-space-1` through `--bp-space-8` |
| Shape | `--bp-radius-xs` through `--bp-radius-xl`, `--bp-radius-pill` |
| Controls | `--bp-control-height`, `--bp-tap-min`, `--bp-tap-comfortable`, `--bp-focus-*` |
| Motion | `--bp-duration-fast`, `--bp-duration-base`, `--bp-duration-sheet`, `--bp-ease-*` |
| Depth | `--bp-shadow-1` through `--bp-shadow-3`, `--bp-z-*` |

The package also carries neutral colour fallbacks so a host without a material
still renders readably. These are fallbacks, not a brand recommendation.

### Material tokens

`web/app/globals.css` applies the active material on the root element:

```css
html[data-material="ink"] {
  --bg: #f4f1e9;
  --surface: #fbf9f3;
  --surface-2: #ece7da;
  --fg: #171612;
  --muted: #5e5a51;
  --border: #d9d2c3;
  --border-strong: #8a8170;
  --accent: #0b6b5d;
  --accent-fg: #ffffff;
  --accent-soft: #d6ece6;
}

html[data-material="ink"][data-theme="dark"] {
  --bg: #0b0d0c;
  --surface: #121513;
  --fg: #f3efe5;
  --accent: #7fe3d2;
  --accent-fg: #052521;
}
```

The full contract covers:

- Surfaces: `--bg`, `--surface`, `--surface-2`, `--surface-3`
- Text: `--fg`, `--muted`
- Rules: `--border`, `--border-strong`
- Action: `--accent`, `--accent-fg`, `--accent-soft`, `--accent-2`
- Status: `--success`, `--warning`, `--error`
- Depth: `--shadow-1`, `--shadow-2`, `--shadow-3`
- Focus: `--focus-ring`, derived from the material accent after the theme
  cascade
- Type roles: `--font-display`, `--font-body`, `--font-reading`, `--font-mono`
- Geometry: `--radius`, `--radius-sm`, `--radius-xs`, `--space-1` through
  `--space-6`, `--measure`, `--tap`

Components reference the semantic name and may include a neutral fallback; they
must not contain a brand hex value. `data-theme="system"` follows the operating
system, and the appearance script resolves the stored preference before first
paint. `data-motion` works the same way for motion.

### Adding a material

A new material is a shared product change, not an instance setting. It requires:

1. A preset in `web/lib/materials.ts` with a stable slug, name, and description.
2. Light and dark palette blocks in `web/app/globals.css`, including derived
   surfaces, borders, focus, and shadows.
3. Matching palette blocks in `web/packages/ui/src/tokens.css` if the material is
   consumed by the shared package outside the app.
4. Background and accent entries in `web/app/layout.tsx` (theme colour) and
   `web/app/manifest.ts` (install icon and colours).
5. A contrast and focus review in both themes, at phone and desktop widths, with
   reduced motion and high-contrast preferences.

Selecting an existing material is configuration; adding one is a code
contribution that every instance receives.

## What not to brand

- Do not change road labels, section order, or the meaning of a screen for one
  brand. A custom layout is a fork in disguise.
- Do not replace the reader's host typography with an unreviewed font stack.
  Reading measure, line height, and contrast are part of the accessibility
  contract.
- Do not add promotional cards above the library index. The first row is the
  product.
- Do not put customer logos, testimonials, or usage numbers in the interface.
  A brand supplies identity, not evidence.
- Do not host brand fonts at runtime. Fonts are self-hosted with the application;
  a new face is a packaging change.
- Do not use the support email as a substitute for an in-product support system
  the instance does not have.

## Verification checklist

Before a branded instance is considered ready:

- [ ] Setup completes; the owner can sign in and reach Admin.
- [ ] Name, mark, favicon, footer, and support email are correct in Admin and
      in the brand preview.
- [ ] The rail, mobile bar, sign-in page, and a shared briefing show the brand.
- [ ] Light, dark, and system themes render the selected material; members can
      still choose their own material in You.
- [ ] The reader opens in both Original and Reader views with the intended
      typography.
- [ ] Focus rings, tap targets, and the skip link work on phone and desktop.
- [ ] Reduced motion removes overlay entrances and progress transitions.
- [ ] The PWA installs with the generated name and icon.
- [ ] No page contains a hardcoded colour from another brand's material.
