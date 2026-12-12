# Premium UI plan

How Purple Memo moves from a decorated, template-looking interface to a quiet
one that reads as designed. Desktop (Tauri) and Android share the goal but not
the answer: the desktop is a dense tool, the phone must feel native to Android.

Status: all four phases applied (2026-12-12), plus a fourth theme, Ember.
Nothing is committed for Phase 4.

## The rule

Premium apps are quiet by default and spend one strong signal per screen.
Decoration that fires everywhere reads as generated. That is the whole
principle; the rest of this file is how to apply it here.

## What the reference apps do

- **Linear** cut chrome: it dimmed the sidebar, shrank the tab bar, used smaller
  icons and removed colored icon backplates. Density stayed; the work won.
  <https://linear.app/blog/how-we-redesigned-the-linear-ui>
  <https://linear.app/now/behind-the-latest-design-refresh>
- **Things 3** removed ornament and made the app look like paper; details stay
  hidden until needed. <https://culturedcode.com/things/blog/2017/11/hello-x/>
- **Raycast** made list rows smaller, not larger, and keeps one outline icon
  style. <https://www.raycast.com/blog/a-fresh-look-and-feel>
- **Superhuman** layers five grays instead of using shadows, and treats 100 ms
  as the "feels instant" limit.
  <https://blog.superhuman.com/how-to-design-delightful-dark-themes/>
  <https://blog.superhuman.com/how-to-design-for-flow/>
- **Obsidian** publishes a 4 px spacing grid and line heights of 1.5 and 1.3.
  <https://docs.obsidian.md/Reference/CSS+variables/Foundations/Typography>
- **Apple HIG** asks for scannable lists, succinct rows and clear selection.
  <https://developer.apple.com/design/human-interface-guidelines/lists-and-tables>
- **Material 3 Expressive** uses a radius scale (4, 8, 12, 16, 20, 28, 32, 48 dp),
  springs instead of fixed curves, 48 dp touch targets, and list rows of
  56/72/88 dp. <https://m3.material.io/styles/shape/corner-radius-scale>
  <https://m3.material.io/styles/motion/overview/specs>
  <https://m3.material.io/components/lists/specs>

No source publishes one "premium" recipe of radii, shadows and timings. The
supportable advice is narrower: make each visual effect earn its place.

## What Purple Memo does today

These are the tells that make the app read as generated:

1. Every effect fires together: a purple glow on every secondary button on
   hover, an overshoot curve on every press, a shine gradient on every card and
   on the sidebar, an ambient radial glow on the page.
2. A tinted, bordered, glowing 40 px square behind every icon
   (`.page-icon-badge`, `.kpi-icon`), with three color variants.
3. Uppercase tracked micro-labels everywhere (`.kpi-label`,
   `.nav-group-label`, `.mobile-section-kicker`, and six more).
4. Card soup: on the phone every row is a raised card with a border.
5. Seven themes, each re-declaring about 40 tokens by hand.
6. No type system: Inter is named first but is not bundled, so Windows renders
   Segoe UI; letter-spacing is set ad hoc; body text is 17.5 px.
7. The phone draws its back, add and close controls as text glyphs (`‹`, `+`,
   `×`) next to a full SVG icon set, has no screen transition, and dims
   inactive tabs to 62% opacity.
8. Nineteen navigation items in four groups, all visible at once.

## Phase 1 — remove, do not add (applied)

Scope: `src/styles/app.css`, `src/styles/mobile.css`, `src/styles/water.css`.
The only markup change is dropping the `kpi-card-variation` class from the four
Dashboard KPI cards; every other change is CSS.

- Drop `--shadow-button-glow` from the shared `.btn:hover`; the primary button
  keeps its own stronger hover. The token itself is deleted from every theme,
  because nothing reads it now.
- Remove the press scale from `.btn:active` and the `transform` step from the
  button transition. The pressed inset shadow stays.
- Remove `--gradient-card-shine` from the sidebar and from every card surface
  except `.wallet-card-gradient`, which keeps it as the one featured card.
  Surfaces now read by layering and a hairline border only.
- Remove the icon wells: `.page-icon-badge` and `.kpi-icon` become bare 20 px
  icons that keep their status color (income, expense, warn).
- Remove the hairline accent bar on `.kpi-card-variation`.
- Make small labels sentence case with medium weight and no tracking:
  `.nav-group-label`, `.kpi-label`, `.dashboard-section-title`, `.side-heading`,
  `.wallet-card-head`, `.editor-pane-label`, `.global-search-group-legend`,
  `.week-head .day-head`, `.mobile-section-kicker`, `.water-title`.
  Dense numeric table headers (`.year-table thead th`) keep uppercase, because
  there they aid scanning.

Reason this comes first: it is the largest visual gain for the smallest risk,
and every later phase builds on a calmer base.

## Phase 2 — a real type scale (applied)

Scope: `src/styles/tokens.css`, plus the heading rules in `app.css`,
`mobile.css` and `water.css`. No markup change.

- `tokens.css` now has semantic steps next to the numbered scale:
  `--text-title` (1.75rem), `--text-subtitle` (1.125rem), `--text-body`
  (1rem) and `--text-meta` (12px), with `--text-display` kept for the one
  welcome headline.
- Page titles, editor titles, note reader titles, KPI figures, large amounts
  and the phone balance all read `--text-title`; settings headings and the
  phone header read `--text-subtitle`. A heading no longer picks a size by
  guess.
- `--tracking-tight: -0.02em` is a token now. Every inline `-0.02em`,
  `-0.015em` and `-0.01em` in the heading and figure rules is replaced by it.
- `--text-base` is 1rem (was 1.09375rem, 17.5px) and body copy uses the new
  `--leading-body: 1.5`, as Obsidian's body ratio. `--leading-normal` (1.6)
  stays for multi-line paragraphs.
- **Font decision: drop the faces, do not bundle one.** `--font-sans` starts
  with `system-ui` (Segoe UI on Windows, Roboto on Android) and keeps the
  Myanmar fallbacks; `--font-mono` drops `"JetBrains Mono"`. Inter and
  JetBrains Mono were named but never shipped, so Windows silently fell back
  to Segoe UI and Android to Roboto. Bundling a variable font would add a
  binary that cannot cover the Myanmar script in the same file, so the honest
  fix is a stack that names the face the system draws. No font file, no CSP
  change (`font-src 'self' data:` still allows one later).

## Phase 3 — Android depth (applied)

Scope: `src/styles/mobile.css`, `src/styles/tokens.css` and the phone shell
markup in `src/components/MobileShell.tsx`.

- Two radius steps only: `--radius-mobile` (12) and `--radius-mobile-large`
  (28). Every phone shape that had 8, 12 or 16 uses one of them or a pill.
- Phone motion tokens: `--dur-mobile` (200 ms) and `--ease-emphasized`, the
  settle curve of the M3 spatial spring (damping 0.8, stiffness 380), which
  does not overshoot.
- The FAB is a solid `--color-accent-gradient-end` square with the M3 large
  shape, not a gradient circle. It grows 56 → 64 px, so the 28 px corner reads.
  White on that fill is a tested pair in `contrast.test.ts`.
- `‹`, `+`, `×` are gone. The header back control is `IconChevronLeft`, and the
  FAB swaps `IconPlus` for `IconClose`.
- Tab labels are 12 px. The 62% dimming is gone: an inactive tab reads by muted
  colour, and the active tab gets an accent-soft pill behind its icon.
- A 200 ms push/pop slides the screen 1.5 rem in from the side it arrives from.
  The direction comes from how the route changed; the element is animated in
  place, so nothing remounts and the scroll position survives. Reduced motion
  turns it off.
- Rows are flat: 56 dp on one line, 72 dp when the row carries a second line,
  closed by a divider instead of a border and radius on every row. Cards keep
  one shade of surface and lose their border. Chips are pills.
- Still to check on the Redmi: predictive back with the real gesture, and the
  edge-to-edge insets. Neither can be proved from the desktop.

## Phase 4 — structure (applied)

Scope: `src/App.tsx`, `src/pages/MorePage.tsx`, `src/pages/SettingsPage.tsx`,
`src/styles/app.css`, `src/styles/tokens.css`, `src/lib/settings.ts`, the theme
keys in `src/lib/i18n/` and `src/lib/settings.test.ts`.

- The sidebar is one flat list of seven sections: Dashboard, Tasks, Budget,
  Shopping, Notes, Calendar, More. The four group labels and their wrapping
  `.nav-group` rules are gone; search, new memo, lock and shortcuts stay in the
  footer. The set is the phone's five tabs plus Notes and Calendar, so both
  surfaces agree on what is primary.
- The More page now carries the other thirteen sections, each with a line that
  says what it holds. Tasks and Shopping were listed there twice before; they
  are not any more.
- Midnight, Forest, Sepia and Clean are deleted from `tokens.css`, from
  `THEMES` and from both catalogues. A database that still stores one of them
  reads as `null` and the shell's existing `theme ?? "dark"` lands on dark, so
  no migration is needed; `settings.test.ts` asserts that fallback for all four
  names.

### A fourth theme, as one accent swap (2026-12-12)

Ember is the dark base with a warm accent. It is deliberately not a restored
Clean and not a fourth forty-token set: it overrides only the accent, the
two glow gradients, the two shadow glows, the hero gradient and the select
chevron, and inherits every surface from `:root`. One palette stays in step
with the brand instead of five.

Two pairs are fixed by `contrast.test.ts`: the accent as text on every surface
(8.6:1 on a raised card) and white on the two gradient stops (4.7:1 on the
lighter one). The accent sits in the same warm family as the `warn` status
colour; they stay apart by saturation and lightness, and a status badge always
carries a word, so no screen asks a reader to tell them apart by hue alone.

### What the first look found (2026-12-12)

The desktop build was run and its window captured at Dashboard, All tools and
Settings (dark and light). Three fixes followed:

- The All tools page carried a tinted, coloured icon well per tile — thirteen
tiles in eight hues. `.more-card-icon` is a bare accent icon now and the five
hue variants are deleted, the same rule Phase 1 applied to `.page-icon-badge`.
- The nav item said "All tools" while the page it opened was titled "More".
The page is titled "All tools" now.
- Settings left the sidebar with no item selected, because it is opened from
All tools. `activeNavKey` lights "All tools" for every page that is not one of
the seven, so the sidebar always answers "where am I".

Still open from Phases 3 and 4: predictive back with the real gesture, the
edge-to-edge insets, and a look at the phone on a device.

## How to check each phase

- `npm run token-lint` — no literal colors or px outside `tokens.css`.
- `npm run test` — `src/styles/contrast.test.ts` fails if a text or accent pair
  drops below AA.
- `npm run typecheck` and `npm run build`.
- Look at Dashboard, Notes and Settings on the desktop, and the phone shell on
  a device, before moving on.
