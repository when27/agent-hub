# Harness Hub redesign

Plan of 2026-12-25. All nine steps are built, the last two on 2026-12-27: the new window is the only one, and the old code is gone.
Where this plan says "today's window", it means that old one.

The goal: a window that looks warm, professional and fun, like the team screen of a big-budget game, and no longer like something
an AI put together in an afternoon.

Pictures of the target are in `temporary/ui-redesign/`: `canvas-dark.png`, `canvas-light.png` and `teams-dark.png`, with the
HTML they were made from. Git ignores that folder, so copy them somewhere else if you want to keep them. The numbers below are
enough to build from.

## The direction: a team screen

Harness Hub already shows a leader and a team of specialists. Big games have a well-tested way to show that: every specialist has
an emblem you know at a glance, one choice is clearly selected, and you see right away who is busy, done or in trouble.

- **Warm:** cocoa and plum tones instead of black and grey, with marigold for what you select.
- **Professional:** strong titles, calm surfaces, everything aligned, plain words.
- **Fun:** the role badges, the crew strip, choosing a team, and a small reward when everybody is done.

A second, much quieter version without badges or role colours was tried and dropped. Don't drift back to it.

## What makes today's window look generic

1. Green means running, selected, active preset, active filter, architect and minimap, all at once.
2. The cards look like class diagrams: `«Implementor»`, code type and a line between every row. The task isn't the biggest thing.
3. Roles differ only by a thin coloured edge and a small word.
4. Almost everything has the same outline, the same fill and the same small text.
5. The floating bars cover the work. With the details panel open, the filter bar touches the top card and the minimap hides part
   of another.
6. On Presets, the team you choose, its roles and its models are in three places. A file tree takes up most of the rest.
7. The native window, which is the one you normally see, has no icons in its menu, uses its toolkit's default font, and has buttons
   called "Fold", "-" and "+".

## Rules

These keep it from sliding back.

- **One meaning per colour.** Marigold is selected or the main button. Sky blue is working. Green is done. Coral is failed. Role
  colours appear only on role badges.
- Every state also has a word and its own symbol. Colour never says something alone.
- About nine tenths of the screen stays neutral. If two bright things compete, one of them is wrong.
- The badge with the cut corner belongs to roles and to the Harness Hub mark. Nothing else gets that shape.
- No glows, glass, neon, gradients on controls or pills. No fake game elements such as levels, points or health bars.
- No all-capitals labels, no `«»`, and no text below 12 px at 100% zoom.
- Plain words. "Settings" stays "Settings".

## Colours

| Token | Dark | Light | Used for |
| --- | --- | --- | --- |
| `frame` | `#2E262A` | `#F3EAE6` | Sidebar, bars, details panel |
| `canvas` | `#251F23` | `#E6D9D4` | Canvas, at the edges |
| `lit` | `#33292E` | `#F5ECE8` | Canvas, where the light falls |
| `card` | `#3C3238` | `#FFFDFB` | Cards |
| `raised` | `#4A3E45` | `#FFF4E6` | Selected or under the pointer, menus |
| `inset` | `#231D21` | `#E9DDD8` | Fields, switches, prompt text |
| `fg` | `#FCF4EB` | `#2A2024` | Titles, main text |
| `fg2` | `#DCCFC9` | `#54474C` | Second line, menu |
| `fg3` | `#BDAFAB` | `#6A5B61` | Model, program, labels |
| `line` | `#50444A` | `#D9CAC5` | Separators and the edge of a switch (decoration only) |
| `strong` | `#9A8A91` | `#84737A` | Lines between cards, borders of fields |
| `accent` | `#FFC14D` | `#FFC14D` | Fill of the main button and the chosen preset, with `#2A1D08` as text |
| `accent-hover` | `#FFD27D` | `#FFD27D` | The same fill under the pointer |
| `accent-line` | `#FFC14D` | `#8C5200` | Outline of what is selected, keyboard focus |
| `working` | `#7CD3FF` | `#00607C` | Working |
| `done` | `#A0DA84` | `#2F6B23` | Done |
| `failed` | `#FF9584` | `#B02A1E` | Failed, timed out |
| `warn` | `#FFB067` | `#8F4A00` | Cancelled, stopped, a missing review step |
| `idle` | `#C9BDBB` | `#5E5157` | Idle, closed |

The badges are the same in both themes, with a dark symbol (`#251C20`):

| Role | Badge | Symbol | | Role | Badge | Symbol |
| --- | --- | --- | --- | --- | --- | --- |
| Architect | `#F7E7CF` | Crown | | Auditor | `#C5A8FF` | Magnifying glass |
| Reader | `#9DB4FF` | Open book | | Test writer | `#CDDF6B` | Flask |
| Planner | `#FF9EC4` | Route | | Merger | `#FF9F6E` | Joining lines |
| Implementor | `#5CD0B6` | Hammer | | Debloater | `#A9C6D3` | Broom |

The architect is the exception in light mode: a dark badge (`#43363C`) with a light crown (`#FFF3E2`), so the leader always stands
out most. On Presets, High also needs the orchestrator (compass, architect's colours), the compiler (checklist, debloater's blue-grey)
and the final judge (gavel, auditor's violet).

I calculated the contrast on the least favourable of all six backgrounds. Text needs 4.5:1, lines and symbols 3:1:

| | `fg` | `fg2` | `fg3` | `accent-line` | `working` | `done` | `failed` | `warn` | `idle` | `strong` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Dark | 9.3 | 6.7 | 4.8 | 6.3 | 6.1 | 6.2 | 4.8 | 5.6 | 5.6 | 3.1 |
| Light | 11.5 | 6.4 | 4.6 | 4.6 | 5.1 | 4.7 | 4.8 | 4.8 | 5.5 | 3.2 |

Symbols on badges reach at least 8.2, and text on marigold 10.2. In light mode, a badge itself stands out only weakly from a white
card. That's fine, because the dark symbol and the role's name do the telling.

## Type and icons

| Font | Used for | Size |
| --- | --- | --- |
| **Barlow Semi Condensed** 600 | Titles. It's narrow, so longer tasks fit on a card | 110 KB |
| **Atkinson Hyperlegible Next** | All other text. Made for people with poor eyesight, so it's easy to read when small | 115 KB, all weights |
| **Atkinson Hyperlegible Mono** | Times, process IDs, code, steps | 54 KB, all weights |

All three are free under the OFL licence. The terminal keeps its current font, because programs in it need special characters.

| Use | Size / line | Weight |
| --- | --- | --- |
| Preset names | 24 / 26 | Barlow 600 |
| Title in the details panel | 22 / 26 | Barlow 600 |
| Page title | 21 / 26 | Barlow 600 |
| Architect's card title | 20 / 23 | Barlow 600 |
| Helper's card title | 17.5 / 21 | Barlow 600 |
| Section headings | 15 / 20 | Barlow 600 |
| Menu | 14 / 20 | Atkinson 500 |
| Text, role, latest step | 13.5 / 18 | Atkinson 400, role 600 |
| Model, program, times | 12 / 16 | Atkinson 400, Mono |

Use Barlow for task names from 17 px up only. Below that, letters such as "Ti" run into each other, so chat names in the sidebar use
Atkinson.

**Icons** come from Phosphor (MIT licence): filled ones for badges and states, bold ones for controls. The full set is about 450 KB per
style, and we use 59 icons. `dev/cut-icons.js` cuts those out into two small fonts of a few KB, which both windows use.

## Shape and depth

- **The badge** is the detail you recognise Harness Hub by: a filled square with its bottom right corner cut off by 30%. On a card it's
  46 px and sits right in the top left corner. Elsewhere it's 30 or 22 px.
- Cards and preset cards have 8 px corners, controls 6 px. Lines are 1 px, and the outline of a selected card is 3 px with a 1 px gap.
- Cards stand on a flat 3 px shadow without blur, like a tile on a table. Finished cards have none, so they sink back.
- The canvas has one soft light from above the middle (`lit` to `canvas`). The dot grid goes.

## The screens

### Frame

- **Sidebar, 224 px** (52 px folded, or hidden, as now): the mark, the pages with icons, your chats, the other AI programs, the version
  and the update button. The current page has a lighter background and a marigold bar at the edge.
- **A chat in the sidebar** shows its name, app, folder, and its crew as small badges. It's the quickest view of all your chats.
- **Top bar, 52 px:** page title, preset switch, what is shown, Clear finished, Arrange, Fit and zoom. The same in both windows. Today the
  native one has a list and the page a switch.
- **Filter bar, 44 px:** search, then only the roles that are on the canvas, each with badge, name and number, then Failed.
- **Status bar, 30 px:** cards, working, done, failed; on the right Auto-fit and Shortcuts.
- **All bars are fixed.** The canvas gets the space in between, so nothing can cover a card.
- **Narrow windows:** below 960 px the sidebar folds, the preset switch becomes a list, and buttons keep only their icon and a tooltip. Below
  820 px the roles in the filter bar go into one list, and the details panel covers the canvas. The smallest size stays 480 × 320.

### Cards

```text
┌──────┬──────────────────────────────┐
│badge │ Implementor       >> Working │   role, status
│ 46px │ DeepSeek · high              │   model, effort, access
└─────╱                               │
│ Build the checkout form             │   the task, up to two lines
│ Styling the card fields             │   latest step
│ ▰▰▰▰ 3 steps                 4m 15s │   step marks, time
├─────────────────────────────────────┤
│ DeepSeek Harness               7001 │   program, process ID (only while it runs)
└─────────────────────────────────────┘
```

A helper's card is 264 px wide and about 165 px tall, 134 px without the last line. The architect's is 300 px wide, with a larger title (up
to three lines) and the crew strip. The folder and the review of your code changes get their own lines there, as now.

- **Crew strip:** one 22 px badge per helper, with a 12 px status symbol in its corner. Click one to go to its card. At most eight on a card
  and five in the sidebar, then "+22". A failed and a selected helper always get a place.
- **Step marks:** one slanted mark per step, the current one longer and blue. At most the six newest, with the exact number beside them. We
  don't know how many steps are still to come, so there is never a percentage.

| State | How it looks |
| --- | --- |
| Working | Blue double arrow, the current step mark is blue |
| Done | Green check, no shadow |
| Failed | Coral warning sign, coral outline, the error in the step line |
| Timed out | Coral hourglass, coral outline |
| Cancelled, stopped | Orange crossed circle or square |
| Idle, closed | Hollow circle or closed box, no shadow, title in the second text colour |
| Selected | Marigold outline and lighter card. Its badge in the crew strips gets the same outline, and the details panel a marigold top edge |
| Pointer over it | Lighter card, nothing moves |
| Keyboard focus | Thin marigold outline with a wider gap, so you can tell it from selected |
| Pinned, highlighted | A small pin after the role; your highlight colour tints the card, as now |

**Zoomed out.** Between 40% and 70%, a card keeps its badge, title and status. Below 40%, it's only the badge, as large as fits, with the
status symbol. You still see who does what and where something failed. Pointing at it shows the title.

### Lines, minimap, empty canvas

- **Lines** are 2.5 px and grey, in blue dashes where a helper is working. The arrow heads go. The arrangement of the cards stays as it is,
  because it has been tuned a lot and already copes with cards of different widths.
- **The minimap** only appears when part of the tree is out of view. The setting to switch it off stays.
- **Empty canvas:** an empty badge outline with two empty ones below it, "Waiting for a chat", one sentence on what to do, and the four
  presets.

### Details panel

380 px wide and still adjustable. At the top the large badge, role, model and status, then the title. Below that the facts in two columns, then
Prompt, Steps and Answer under equal headings, each with its own Copy. A thin line joins the symbols of the steps, and the current step
has a light blue background. Parent, previous, next and locate become icon buttons in the top row.

### Presets & Pipeline

This is where you choose your team, so it gets the most character.

- **Four large cards:** None, Low, Medium and High, each with one sentence and its team as badges, with a number where there are several. The one
  in use has the marigold outline and says so.
- **One table below it: "Who does what in Medium".** Badge, role, job, how many, and the model, which you change right there. It replaces
  today's separate lists of roles and models. "Up to 6" stays "up to 6", because unused places stay empty.
- The rows come from the real rosters in `page/model.js`, and High has its own roles.
- Templates become a list at the top right of the page.
- A running pipeline shows its stages as a row of steps with the badges of who does them. Without one, there's one line saying so. The
  file tree and the text about guardrails move to `docs/pipeline.md`.

### Everything else

- **Settings:** one column of 760 px, plain headings, lines only between rows, all controls equally wide. The preset is no longer
  repeated here, because it's in the top bar and on its own page.
- **Changelog:** versions left, one article right, 14.5/22 text, one title instead of two.
- **Terminal:** its tabs look like the switches in the top bar. Nothing inside the terminal changes.
- **Right-click menu:** `raised` background, 32 px rows with icons, keys on the right. Same entries, same rules.
- **Manager window:** same type, colours and buttons. State first, then the one thing you'd want to do. `manager.html` gets the colours but keeps
  the system font, because it has to work as a single file.

## Motion

Short, and only when something happens. Only the working line keeps moving.

| When | What | How long |
| --- | --- | --- |
| Pointer over something | Colour | 90 ms |
| Selecting | The outline closes in by 3 px | 120 ms |
| **A helper joins** | Its line draws, then its badge pops in | 180 ms |
| **Choosing a preset** | The outline moves over, the badges line up one after another | 200 ms in total |
| **Everybody is done** | The checks appear along the crew strip, and the crown gets a small gold spark | 250 ms, once |
| Working line | Dashes move in steps of 200 ms, as now | while visible |

The spark stays until your next prompt. It only appears when no helper failed and the chat itself rests, so you see it once per prompt. With
reduced motion, everything changes at once and the dashes stand still. Failures, clocks and text never animate, and the canvas never moves
by itself unless Auto-fit is on.

## Building it

### The old window stays until the new one works

- The new window is built on the existing Rust program: same crate, same state, connection, layout and window start. Only what you see is
  new. It lives in its own folder, `rust/crates/harness-hub-ui/src/new_look/`, next to today's code.
- Today's window stays the one that opens. The new one only opens when asked for, with `harness-hub-ui --new-look`. If it's broken or
  unfinished, nothing changes for you.
- Until step 9, no step removes or restyles anything in today's window, and its tests keep passing unchanged.
- The browser page follows the same rule: its new look is something you switch on until step 9, with `node bin/harness-hub.js --new-look`.
  Its files are in `page/new-look/`, and today's page loads none of them.
- **Switching over (step 9)** happens in this order: the new window can do everything the old one can, you've used it for real work and
  say it's good, one commit makes it the one that opens, and only then a second commit deletes the old code. Until that second commit,
  going back is one line. After it, reverting both commits brings the old window back.

### Steps

Everything exists twice, in the browser page and in the native window, and the page is the reference. After the trial, every step changes
the new look of both.

| # | Step | Done when |
| --- | --- | --- |
| 1 | **Trial in the native window:** sidebar, three cards and the details panel, with made-up data | You've seen it at 100%, 125% and 150% scaling and like it. If a font looks poor there, we choose another one now |
| 2 | **Base:** colours, fonts, icons, badge, buttons, switches, fields | A test fails when a colour differs between `page/new-look/base.css` and `new_look/theme.rs`. The licences of the fonts and icons are in the native bundle |
| 3 | **Frame:** sidebar, top bar, filter bar, status bar, narrow windows | No bar covers a card at any size, with the panel open or closed |
| 4 | **Canvas:** cards, crew strip, states, zoomed out, lines, minimap, menu, and your real chats in the native window | Every state in the table above can be seen in the demo, in both themes |
| 5 | **Presets & Pipeline** | Everything you can set today can still be set, also by keyboard |
| 6 | **Panel, Settings, Changelog, Terminal, empty canvas, manager** | No old colour or style is left in either version |
| 7 | **Motion** | Processor use with working helpers is no higher than before step 1 |
| 8 | **Guides, change log, README picture, development skill** | They describe the new window |
| 9 | **Switch over, then delete the old window** | You've said the new one works. It opens by default, the old code and the switch are gone, and all tests pass |

After step 3, steps 4, 5 and 6 mostly touch different files and can be done side by side.

### Where the work is

Today's files, which show what the new look has to do. The new code goes into `page/new-look/` and `new_look/`.

Step 9 has deleted many of them.

| Part | Page (`src/harness-hub/page/`) | Native (`rust/crates/harness-hub-ui/src/`) |
| --- | --- | --- |
| Colours, type, badge | `app.css` | `theme.rs`, `shell/style.rs`, `icon.rs` |
| Frame | `index.html`, `app.js` | `shell/app.rs`, `shell/sidebar.rs`, `shell/toolbar.rs`, `canvas/overlays.rs` |
| Cards, lines | `canvas.js` | `canvas/node.rs`, `canvas/edges.rs`, `canvas/paint.rs`, `canvas/minimap.rs` |
| Card size | `layout.js` | `layout/mod.rs` |
| Menu | `menu.js` | `canvas/menu_popup.rs` |
| Pages, panel | `views.js`, `inspector.js` | `shell/presets/`, `shell/settings/`, `shell/changelog/`, `shell/inspector/`, `shell/terminal.rs` |
| Manager | `src/updater/manager.html` | `manager/view.rs` |

### What is there so far

This is a diary: until step 9, `--new-look` opened the new window. Now it opens by itself, and `--demo` opens the made-up chats.

**The trial (step 1),** `harness-hub-ui --new-look`:

- The sidebar, three cards per chat and the details panel. A click on a chat, a card or a crew badge shows its details. T switches dark and
  light.
- The chats are made up, but go through the real state code (`HubState`), as the messages of a live hub would.

**The base (step 2),** for both windows:

- Colours, text sizes, badges, states, buttons, switches, on/off switches, fields and lists: `base.css` for the page, `theme.rs`,
  `badge.rs` and `controls/` for the window. Rust tests compare every colour, text size and icon with the page's files, and check that
  text can be read on every background.
- A sheet that shows all of it, to compare the two: S in the trial, and `node dev/demo-page.js --samples` for the page (`--theme light`,
  `--shot FILE`).
- The fonts and icons are in `src/harness-hub/page/fonts/` with their licences. Both windows use these files, and the build of the native
  files stops when a font has no licence entry.

**The frame (step 3),** for both windows:

- The sidebar with its three states, the top bar, the filter bar and the status bar. The canvas gets what is left, and a test in the
  native window and a check of the page (below) measure that no bar touches a card, from 480 × 320 to 2560 × 1300, with the details open or
  closed.
- **The sidebar** folds once when the window gets narrower than 960 and opens again when it's wide. The button next to the name folds it to
  icons, the arrow below the icons hides it, and the button in the top bar always brings the full one back. Ctrl+B goes round all three.
- **Crew badges** have a limit: five in the sidebar, eight on a card, then "+22". The selected helper gets a place first, then failed ones,
  then those at work, then the newest. `rust/fixtures/frame.json` checks that both windows choose the same ones.
- **The browser page is a real one,** with your real chats. Its other pages say that they aren't there yet. That changes with steps 5
  and 6.
- **In the native window's trial** with made-up chats, N adds more helpers, E lets everybody finish and then sends the next prompt,
  and Ctrl+1, 2 and 3 set the scaling.

**The canvas (step 4),** for both windows:

- **Both show your real chats.** Close Harness Hub and run `npm run window -- --new-look`. It opens the native window if the installed
  program knows the new look, and today's window if it doesn't. `npm run build:native -- --install` builds one that knows it.
- **The cards** have everything from [Cards](#cards): the big badge, state, folder, crew strip, latest step, review line, steps, time and
  program. Below 70% they turn into badge, state and title, and below 40% into the badge alone.
- **The crew strip** stays when a chat's helpers are folded away. A click on a badge opens that helper, and unfolds it if it has to.
- **The lines** are square with round corners, and dashes run along those to helpers at work.
- **The minimap** only shows up when Auto-fit is off and some cards are out of view.
- **The right-click menu** has an icon for each entry, and the key that does the same.
- **Opening the details** fits the cards into what is left, so none hides behind them. With Auto-fit off, the canvas only moves if the
  card you open would be out of sight.
- **Everything the window has to say** is in the top bar, and the newest message wins. "Connection lost" waits until there is nothing newer.
- **One canvas, two looks:** the native window draws today's cards and the new ones with the same code for places, dragging and keys
  (`Skin` in `canvas/mod.rs`). The page does the same with `team-canvas.js` on top of today's `canvas.js`. So a fix helps both.
- **Today's window hasn't changed.** All 25,326 shapes that it draws in a long series of clicks, drags and menus were compared with the
  version before this step, and they look the same.

**Presets & Pipeline (step 5),** for both windows:

- **Four cards** for None, Low, Medium and High, each with a sentence and its team as badges. The whole card is the button.
- **One table** says who does what, and how many of them, with the model right there. A role with a model of its own also has a list for the
  effort and a button back to the default. All twelve models can be set in every preset: the ones that it doesn't use are in a part below
  that you can open. The final judge has no list, because it always takes the auditor's model.
- **Templates** are a list at the top right, each with its explanation and a check at the one in use.
- **A run of High** shows as seven steps with the badges of who does them, then the reviews and the locked folders. With several runs, a
  list lets you choose one. The file tree and the text about guardrails are only in `docs/pipeline.md` now.
- **Everything works with the keyboard,** and what you reach with Tab scrolls into view. A test in the native window sets and resets all
  twelve models that way, in every preset.
- **A list that is open stays as it is** when the hub reports something new. The page catches up when you leave the list.
- The rules are in `presets-model.js` and `presets/model.rs`. `rust/fixtures/presets.json` checks that both say the same.

**Everything else (step 6),** for both windows:

- **Details panel:** badge, role, model and state at the top, with buttons for the card above, the previous and the next one. Below that the
  title, which stays while you scroll, the facts in two columns, and then Prompt, Steps and Answer, each with its own Copy. You can find
  steps by word or kind, and open one thought or all of them. While a helper works, the panel stays at the newest step until you scroll away.
  A click on a program in the sidebar shows its details, too.
- **Settings:** one column, all controls equally wide, and no preset. In a narrow window, lists and buttons go below their text.
- **Changelog:** the versions on the left and one of them on the right, starting with the one you have. In a narrow window, the versions are a list.
- **Terminal,** only in the native window: tabs like the switches in the top bar, in as many rows as they need. Keys go to the terminal while you
  type in it. A restart that would end its programs asks first, and starts on Cancel.
- **Empty canvas:** three empty badges, one sentence and the four presets. A very low window leaves the presets out.
- **Manager:** new colours, type and buttons in both. The state comes first, and an action that ends brings its result into view. This is the one
  part that you already see in today's version, because the manager has no second look.
- The words and rules of the panel and Settings are in `panel-model.js` and `settings-model.js`, and in a `model.rs` next to each native part.
  `rust/fixtures/panel.json` and `settings.json` check that both say the same.
- **Fixed on the way:** the text that a zoomed-out card shows under the pointer flickered in the native window, and took clicks from the card.

**Motion (step 7),** for both windows:

- **Everything in [the table](#motion) moves,** and only when it changes in front of you. What was out of sight, or is there when the window opens,
  is simply in its place.
- **The window still rests.** With 12 helpers at work, the new look uses about 3% of one processor core (2.7 and 3.6 in two runs, 3.0 and 3.7 before
  motion), and today's window 5 to 7%. A test makes sure that every movement ends and the window asks for no more frames then.
- **Less motion:** both follow the setting of your system. The native window asks for it once, when it starts: Windows and macOS directly, and on
  Linux through `gsettings`. Only Windows was tried. For the other two, the code compiles.
- **A helper has just joined** if it started less than 5 seconds ago and the canvas already had cards. So unfolding a chat moves nothing.
- **No spark** for a closed chat, or for one that the hub only knows through its helpers, because then nobody knows whether it still works.
- The page's movements are in `motion.js` and the style sheets, the window's in `new_look/motion.rs`. `rust/fixtures/frame.json` checks that both agree
  on who has just joined and when a team is done.
- **Fixed on the way, in today's page too:** a setting could jump back to its old value for a moment when two were saved at almost the same time. And
  when saving failed, the page went back to its own old value, even if another window had changed it since.

### Steps 8 and 9: guides and switching over

- **The new window opens by itself,** as the native program and in the browser. `--new-look` is gone. A hub that still asks for it by name
  gets the same window.
- **The old code is deleted:** `app.js` and `app.css` of the page, and the old frame, pages, cards and colours of the native window. That's
  about 28,000 lines, tests included. What both looks shared stays: `canvas.js`, `layout.js`, `model.js` and `menu.js` in the page, `canvas/`, `layout/`,
  `state/` and `shell/app.rs` in the window.
- **Tests:** those that only looked at the old drawing went with it. Those that check what the window does now drive the new one
  (`new_look/window_tests.rs`).
- **The same picture before and after:** 16 of 18 pictures of the native window are identical to the last pixel. The other two are the list of
  shortcuts, which now has the keys of the terminal as well, and the small map, where the cards have sharp edges now.
- **The folders are still called `page/new-look/` and `new_look/`.** Renaming them would only have made this change harder to read.
- **The guides, the change log, the README picture and the development skill** describe the new window.

### Things to watch out for

- In a browser window that is hidden or covered, the page gets no animation frames, so it looks as if a change did nothing. Taking a
  picture gives it one. Extensions that are installed for every profile did the same to the invisible browser: they opened tabs in front of
  the page. So `dev/demo-browser.js` starts it without extensions.
- In egui, a movement needs the time of its own clock (`input.time`), and egui adds one more frame to the last one you asked for. Tests have to
  set `RawInput.time` (`new_look/motion_tests.rs`).
- A test can't see what lies on top of what on the page. The spark was hidden behind the badge while all tests passed. Look at a picture.
- In egui, plain text reaches a screen reader as a value and a control as a name. Tests that look for a text need both (`spoken` in
  `new_look/pictures.rs`).
- egui drops the keyboard's place when a button disappears. Give it to the control that stays. In the first frame without the button,
  `focused()` still names it, so remember the button's id and compare (`new_look/panel/mod.rs`).
- A text that hangs on the pointer counts as an area above everything in egui. Code that asks what lies above a card has to leave it out,
  or the text flickers and swallows clicks (`covered_by_area_above` in `canvas/mod.rs`).
- egui fills only convex shapes. The badge is one, but most icons aren't, which is why the icons are a font.
- The new fonts don't cover every script. Cyrillic, Chinese, Greek and emoji come from the fonts of the system. In the native window such
  letters aren't bold in titles; in the page they are.
- Names tell controls apart: two with the same name in one part of the window need their own `push_id`.
- In egui, a button on a card that can be dragged gets the click, but the card gets the drag. Give the button its own `Gesture`, and
  test it with a press and a release in two frames (`click_at` in `new_look/tests.rs`). In one frame, everything looks fine.
- The card size is in `layout.js`, `layout/mod.rs`, `new-look/canvas.css` and about 28 lines of tests. Change them together, and then run
  `node rust/fixtures/generate.mjs`.
- Many native tests look for exact texts and positions. Change a test only where the plan changes the behaviour, and say which.
- Screen readers get the same words as before. A crew strip reads as a sentence: "Reader done, Implementor working".

### Checks for every step

- `npm test` and `npm run check:rust`.
- Look at the window with made-up data: `cargo run -p harness-hub-ui -- --demo` in `rust/`, and `node dev/demo-page.js`
  (`--helpers 30`, `--select cart` for the details of a card, `--empty` for no chats, `--page presets`, `--preset high`, `--width`, `--height`, `--theme light` and
  `--shot FILE` for a picture).
- `node dev/native-pictures.js "wide 1240x740" "help 900x700, click Shortcuts"` draws the native window without opening it, also after
  clicks, keys and drags. After the size you can write `light`, `empty` for no chats, or `manager` for the manager.
- `node dev/demo-page.js --check` measures the page's bars, cards, details and other pages at many sizes. Run it with `--helpers` 1, 5
  and 30, and add each new page to it (`dev/new-look/frame-check.js`).
- Open the real program once: `node rust/dev/demo-window.mjs`.
- Dark and light, at 480 × 320, 900 × 650, 1180 × 760 and 1920 × 1080, with 1, 5 and 30 helpers, long titles and 40 steps. Once in
  greyscale and once with the keyboard only.
- Compare with the pictures, side by side.

## Biggest risks

1. **The fonts may look thinner or blurrier in egui than in a browser.** In the trial's own pictures they are clear at 100, 125 and 150%. Your
   eyes on your screen decide.
2. **Too much colour with many helpers.** Thirty badges are livelier than five. Try it in step 4. If it's too much, make the badges of finished
   helpers paler, not smaller.
3. **Larger cards show less at once.** They're 16 px wider and a little taller than now. Compare how 30 helpers fit before and after.

If there's only time for half: steps 1 to 5 without motion. They change most of what you see. Today's window then simply stays the one
that opens.

## What comes from GPT 6.3 Astra

Astra looked at today's window first, and then at an earlier draft of these pictures. It liked the badges, the crown and above all the
crew strip. It rated the draft 9 out of 10 for warm, 8 for professional, 8 for fun, and 7 for looking like a big-studio game, because
the parts around the canvas still felt like a normal dashboard. The details panel and Presets page above answer some of that.

- **Taken over:** one meaning per colour, fixed bars, a minimap that stays out of the way, models next to their roles, limits for the crew strip
  and step marks, showing the selected helper in all three places, one badge with a number instead of a stack, and the spark on the crown.
- **Left out:** its racing theme and grey palette, small crosses all over the canvas, and a list instead of the preset switch in wide windows.
  Astra finds the marigold switch a bit loud there. If you agree after step 1, the list is a small change.
