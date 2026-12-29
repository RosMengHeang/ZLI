# ZLI Remote design

The rules for the phone app's look. Read this before you add or change a
screen. The desktop's rules live in the root `DESIGN.md`; where the two differ,
this file wins for `v2/apps/mobile`.

## Design read

ZLI Remote is for one developer checking on their agents between other things,
often with one thumb and for less than a minute. They open it to answer "does
anything need me?" So the page is quiet and one thing is loud: whatever waits on
the person.

Dial: ENERGY 1 / RHYTHM 2 / MOTION 1

- ENERGY 1: the app is a tool that people open many times a day. The character
  comes from the agents' marks, the pixel buddies, and mono branch names, not
  from decoration.
- RHYTHM 2: every list has the same rhythm, and the attention box breaks it.
- MOTION 1: motion only explains a change the person made. The only loops
  allowed are the ones that show an agent is working.

## The five rules

1. **One page.** Lists, settings and replies sit straight on `canvas`. Rows
   reach both screen edges and part at hairlines.
2. **A box means something.** Draw one only for what waits on the person, for a
   place to type, or for content that is not ours (code, a picture, a page).
   A group of ordinary rows is never a box.
3. **Two lines per row.** Line one is the name. Line two is what is happening,
   with where it happens at the right end. A pull request may take a third line.
4. **One place for status.** Say it once, in words, on the row's second line.
   Don't also add a dot, a pill, and a colored icon.
5. **Amber waits, blue works.** No other meaning for either.

Why: every group used to be its own bordered card with bold titles, three-line
rows and pills. All of it had the same weight, so the chat that needed an answer
looked like the nine that did not.

## Color

Every color comes from `src/lib/palettes.ts` through `usePalette()`. The four
themes are Light, Dark, Midnight and Tide, and a screen has to work in all of
them.

| Token | Use it for |
| --- | --- |
| `canvas` | The page, headers, the standard bottom bar |
| `attention` | The box around what waits on the person. Nothing else |
| `surface` | A real box: the composer, a search field, a floating button |
| `raised` | A control's ground, a segmented track, the person's own messages, a pressed row |
| `overlay` | A pressed control |
| `well` | Code, and fields inside a box |
| `thumb` | The picked option on a segmented track |
| `sheet` | A bottom sheet |
| `separator` / `border` | Between rows / around a box |
| `text` / `muted` / `dim` | Names / what is happening and headings / time, place, counts |
| `primary` | The one main button on a screen, an ink pill |
| `accent` | Work in progress, focus, unread, the picked option |
| `tones.*.ink` | State words: amber waits, green is good, red failed |

- Never tell two things apart by color alone. The word carries the meaning.
- `src/lib/palettes.test.ts` holds text at 4.5:1 on every ground of every theme.
  Add a new ground to that test in the same change.
- Raw colors are fine only for things with colors of their own: brand marks,
  buddies, the camera view, the full-screen picture viewer.

## Type

Sizes come from `type` in `src/theme.ts`. Spread a step (`...type.meta`) and do
not write a `fontSize`.

| Step | Size | Use |
| --- | --- | --- |
| `largeTitle` | 24 | A tab's title, weight 700. The question on New chat, weight 600 |
| `title` | 20 | An opened pull request, a buddy's name, a figure |
| `headline` | 17 | The header of a pushed screen |
| `body` | 16 | Row names, weight 500. Chat text (the person can resize it) |
| `footnote` | 14 | A row's second line, tab labels in a page |
| `meta` | 13 | Section headings, weight 600 in `muted`. Notes and footers |
| `caption` | 12 | Time, place, code |
| `micro` | 11 | A long path, a count in a tab |

- Weights: 500 for names, 600 for headings and buttons, 700 only for a tab's
  title and tiny badges. If a whole list looks bold, it is wrong.
- `mono` is for things a computer reads: branches, paths, commands, addresses,
  diffs, model ids. Use `tabular-nums` for other numbers that line up.
- Sentence case everywhere. No capitals for headings.
- The app uses the system font (Roboto, San Francisco).

## Space and shape

- Spacing uses `space`: 2, 4, 8, 12, 16, 24, 32.
- `GUTTER` (16) is the page's side margin. Titles, headings, row names, notes
  and controls all start on it. If something sits 4 off, fix it.
- 24 between sections. A heading sits close to its own rows.
- Everything that can be tapped is at least `TAP` (44) high.
- Radii come from `radius`: `sm` 8 on controls, `md` 10 on blocks, `island` 14
  on boxes, `composer` 18 on message bubbles, `round` on pills. The composer and
  the frame around it are larger so their corners nest.
- No shadows on the page. Only things that float over it have one: the glass
  bar, the composer, the jump button.

## Components

Build from `src/ui/components.tsx`. If a screen needs something new, add it
there instead of styling it locally.

| Component | When |
| --- | --- |
| `Section` | A titled list of rows. It draws the hairlines and reaches the edges |
| `Row`, `ToggleRow`, `ChoiceRow` | What goes in a `Section` |
| `Block` | Content that is not a list, such as a chart or a login's limits |
| `Card` | Rare. One thing that must be handled on its own, such as a new lesson to keep or skip |
| `Notice` | What went wrong next to the thing it is about, and what to do next |
| `EmptyState` | Loading and nothing here, with a way forward |
| `Segmented` | Two to five choices, all visible. `compact` beside a heading |
| `Sheet` | A choice or a menu over the page |
| `Button` | One `primary` on a screen; the rest `secondary` or `ghost` |
| `StatusText` | A dot pill, only for a state that has no second line to sit on, such as the paired desktop |
| `ComposerMenu`, `ChipStrip` | What `/ @ # $` offer above the text, and what a message carries (`ui/ComposerMenu.tsx`) |
| `ContextMeter`, `CompactSheet` | How full a chat's context is, and making room (`ui/ContextMeter.tsx`) |
| `SwipeRow` | Row actions. It paints itself with `RowGround`, so provide that inside a box |

Put `Section` and `Block` in a column padded by `GUTTER`.

### A row

```
[mark]  Fix the login form            2  #42     name, then numbers
        Run the tests      feature/login     what is happening, where
        -----------------------------------------  hairline from the name
```

- The mark column is 28 wide. A chat wears its agent's logo, a buddy its body, a
  setting a bare muted icon. No tinted tile behind an icon.
- If space runs out, the place gives way before what is happening does.
- Give the project only when the list mixes projects. Otherwise give the branch.
- A long press or a swipe opens a row's actions. Rows carry no buttons, except
  the "..." on a buddy.
- Icons are the desktop's Hugeicons, copied into `src/ui/hugeicons.ts` by
  `scripts/icons.mjs`. A glyph means the same on both.

## Screens

**Tabs.** Chats, Buddies, PRs, Settings. A tab shows a number only for things
waiting on the person. Settings > Appearance picks a standard bar or a glass one
that floats. A pushed screen hides the bar.

**Chats.** Needs you (the attention box, from every connected machine), Working, what the desktop's other
machines are busy with, then Done, always last and folded behind its count. A
machine's chats are headed by its name, a computer or cloud icon, and what it is:
"Another computer", "Cloud server" or "Cloud sandbox". Done holds every finished
chat, newest first. Needs you and Done name the machine on chats from elsewhere,
and the Chats tab counts everything in Needs you. Terminals are not listed. A chat's "..." menu
opens the ones in its folder, and names under the header switch between them. The folder button switches to a list by project. "One line per chat"
drops the second line, except where it says why a chat waits or failed.

**Search.** The magnifier on Chats. The field sits in the header beside Back. The
newest chats wait below it, then results in groups: Chats (found by name, branch
or project), In messages, and each other machine. Rows are the same as in Chats.
One found by a message shows two lines around the match, with the match in bold,
and opens at that message, on a `well` ground for a moment. `SearchField` is the
one search box; PRs uses it too.

**A chat.** The header has the name, then the branch and its pull request. The
person's messages are `raised` bubbles on the right. Replies are plain Markdown
on the page. A turn's steps fold into one line. The composer is the only box at
the bottom, and what comes next (the plan, running apps, a request) stacks onto
it in one frame. While the agent waits for an answer that frame takes the
`attention` ground, the same as the row in Chats. Send becomes Stop while the
agent works.

**New chat.** The question, the project pill and its path in the middle. Where
the agent will work is one quiet line above the composer.

**Buddies.** The Primary large in the middle, then one flat line per teammate:
face, name, role, time, and the last thing said. A blue dot is unread. Pixel
bodies from 40pt up, the face tile below that.

**Pull requests.** A row is the title, then the state in words when it matters,
then number, author, project and size. Opened: title, byline, and Summary and
Code tabs. Merging and replying stay on the desktop.

**Settings.** The paired desktop first, then This phone, Agents, Buddies and
About. Each entry says its current value on the second line. A control comes
under its heading, and the note that explains it comes after.

**Usage and Quota.** Figures in one unboxed row, then `Block`s. Bars are 6 high.
The number is always written next to its bar.


## How things behave

The details behind the screens, moved here from the desktop guide.

- The browser has one row above the page: close, back when there is
  somewhere to go back to, the address with reload inside it, the number of
  tabs, and "...". Everything else is in the two sheets, so the page gets the
  rest of the screen. A tab opened from the phone is laid out for the phone. A
  tab from the desktop keeps its size, with "Fit to phone" above the page while
  it is too wide to read, and gets its size back when the phone leaves.
- A drag moves the page as far as the finger went and a flick keeps going. A
  tap in a field opens the keyboard, and each letter goes straight to the page.
  The page keeps its size behind the keyboard and moves the field into view.
  A page that does not load says why in words, with one button to try again.
- A chat's header is its name, then one line: the status dot and branch on
  the left, and on the right the branch's pull request as a small chip in
  its state's color ("#42"), with "+2" stacked on it when the chat's
  replies link other pull requests. One opens its page; several open a
  sheet listing them. The "..." menu says Rename chat.
- A chat shows its last three turns, with "Show earlier messages" above
  them. Each of the person's messages carries the time its turn started.
  A turn's steps are one quiet line (no card); while the turn runs that
  line says what the agent is doing and for how long, so status lives in
  one place. The reply that ends a turn has a small Copy under it, and
  code blocks have Copy in their header. Text stays selectable.
- A copied image comes in through "Paste image": in the + sheet, and as a
  button above the message box while one is on the clipboard, because a
  phone's text box cannot take a pasted image.
- A chat reads like the desktop's: the person's messages are right-aligned
  bubbles, replies are Markdown (headings, lists, tables, quotes, links, and
  code in sunken wells that scroll sideways), and each turn's tool steps fold
  into one mono line before the reply ("5 steps · 2 files +26 −9") that opens
  to the list and a link to that worktree's Changes. Requests, usage limits,
  and errors sit at the end as cards. Scrolled up, a round button jumps back
  to the newest message. Settings > Chat sets the text size (Small to
  Larger, previewed live), what Send does while an agent works, and whether
  tool steps start folded or listed.
- A chat has one logo, its own agent's, in the list and in its header. The
  agents that help it are a count ("2" beside a people icon), not more logos.
- Links wear their site's icon. A link to a page the agent read is a small
  numbered chip that matches the Sources list under the reply. Steps show
  the same sites as chips. A changed file's name opens its diff.
- Opened steps read as on the desktop: lookups fold into "Explored 3 files",
  an edit names its file with its line totals, and a command opens to its
  output in a well. Only a failed step takes red.
- Pictures keep their shape instead of being cropped. A tap opens the
  message's pictures on black in every theme: pinch or double tap zooms at
  the fingers, a swipe sideways turns to the next, a pull up or down closes,
  and a tap hides the bar. A video shows its first frame with a round play
  button, then plays in place with the system's controls.
- Code has the theme's syntax colors and folds past 28 lines. HTML and SVG
  have a Preview and Code switch. A page an agent made stands in the chat up
  to 460pt; dragging it moves the chat, and its corner button opens it full
  screen.
- The last reply has Regenerate beside Copy, and every reply has Quote. Its
  sheet lists the reply's paragraphs, list items and code blocks; the picked
  ones become chips on the next message.
- Edit on one of the person's messages puts its words in the composer under a
  line that says what sending does. What was typed before comes back when the
  edit is sent or cancelled. The messages an edit replaces stay, faded, under
  "Replaced by your edit".
- `/` lists commands and saved prompts, `@` agents, buddies and files, `#`
  other chats, changes, branches, issues and pull requests, `$` skills. The menu
  opens inside the composer above the text, with a title per kind and rows of
  44pt or more. A pick becomes a chip, or for a prompt its text.
- The context meter is a small ring with its percent, beside the Model chip. It
  is ink, never red. It opens the Context sheet, where Compact now is the one
  primary button. From the share the desktop calls low, a strip above the text
  says so in one sentence, with Compact and a way to dismiss it.
- A command or file change an agent asks for is a card on the `attention`
  ground, at the top of Chats and above the message box of the chats in that
  worktree. Run opens the terminal the command runs in. While part of a long
  command is out of sight, the button says Show more instead of Run.
  It hides while the person types.
- A Read only chat that ended on a reply asks "Go ahead with this plan?" on the
  `attention` ground, says what approving does to its permissions, and offers
  Approve plan and Change plan. The question goes away once the person types.
- Sending empties the composer at once. A message that did not arrive comes
  back ahead of anything typed since, with the reason. That holds for the first
  message of a new chat too.
- "Load older messages" at the top reads what the desktop no longer sends by
  itself. When it cannot, the same place says why.
- A chat opened from a search ends a little after the message that was found.
  "Show newer messages" adds the next ones, and Latest goes to the end.
- The composer is one tall box: the text across the full width, then a row
  with + for photos, a rule, one Model chip, and Send at the end. While the
  agent works and nothing is typed, Send's place holds one red Stop; once
  the person types, it is Send again (queue or steer, as Settings says)
  with the other choice beside it. The Model chip
  carries all three choices at a glance: the maker's mark and the model,
  the three-bar reasoning meter, and the permission's icon (lock, shield,
  open lock in muted amber). Settings decides whether Send queues or
  steers.
- The model picker (`src/ui/ModelPicker.tsx`) is the one place those
  three are set: agent tabs when more than one is installed, that agent's
  models as a plain list with a check and a Default tag, Reasoning as a
  row of pills with the picked level's hint, and Permissions as a
  three-way switch with one line on what it allows. Picks apply at once;
  Done closes it. What cannot change mid-chat stays visible, dimmed, with
  the reason under it.
- New chat has the project in the middle: "What should we build in" in
  large type, then a pill with
  the folder and project name (tap to switch), and its path in mono. The
  header's two buttons on the right pick the project (folder) and the
  branch. Just above the box, one quiet line shows where it will work (the
  branch in mono and "In the project folder" or "New branch from main")
  and opens the same branch list. The box is the same tall one as a chat:
  +, the Model chip, and Send. Branch opens the
  project's real branches, read from the desktop and searchable: the
  checkout's branch works in the project folder, a branch with a worktree
  reuses it, any other branch (local or on origin) gets a new worktree
  that checks it out, and New branch makes one from the default branch
  with an editable name. Send starts the agent there and hands it the
  message and photos.
- The Buddies tab's header holds New group (people icon) and New buddy (the
  ink + button). A Buddies / Groups switch sits above the list; Groups
  lists each group like a chat, with its members' faces stacked.
  New buddy asks what the desktop's dialog asks: name, body, color, how
  Auto picks its model, and the most it may do, over a live preview of
  the body. New group asks a name, members (one marked Lead), and an
  optional project.
- A buddy chat opens under a name tag, as on the desktop: the buddy's body
  large in the middle with a name chip under it. Tapping it opens the
  details the desktop shows beside the chat: the body (tap it to change
  its body and color, as the desktop's look editor), the name (tap to
  rename), its focus, pills for its model and access (status only when it
  works, waits or failed), Message, then Activity (track record
  figures with tick bars, by model, Upcoming routines), Library (new
  lessons to keep or skip, what it knows with Forget and Add, playbooks),
  and Settings (model, Auto level, most it may do, personality, weekly
  budget, Make Primary, Remove).
- A group chat opens like a buddy's: the members' bodies side by side in
  the middle of the top, each with its name, and the group's name in a
  chip under them that lists the members. Faces in groups are always the
  buddies' own pixel bodies, even small. It has the same paperclip as a
  buddy chat; the desktop saves the photos and lists their paths after
  the words. A group chat shows the person's message once with "To ..." under it,
  each answer under its buddy's face and name, and who is still on it.
  A message reaches the lead, or whoever it @mentions.
- Buddies wear their pixel bodies from 40pt up and the face tile below,
  exactly as on the desktop, with the eyes showing the mood and an amber
  dot when one needs the person. The Buddies tab reads like a messaging
  app: the Primary large in the middle with a star badge, then one flat
  line per teammate (face, name, time, the last thing said with its
  Markdown stripped). A blue dot marks a reply the person has not opened,
  amber one that waits on them; the phone remembers when each chat was
  last open. A buddy chat reads like the desktop's: your messages as soft
  pills on the right with their files under them, the buddy's replies as
  plain Markdown, a time between gaps of 15 minutes, and a round message
  box with a paperclip. Photos go as bytes; the desktop saves them and
  lists their paths after the words, as its own buddy chat attaches files.
- Appearance > Bottom bar picks the standard solid strip or a glass bar that
  floats over the screen as a capsule. On iOS 26 and later the glass is
  Apple's own Liquid Glass (expo-glass-effect); elsewhere it is a blur
  (expo-blur) with a thin wash and a bright rim along the top edge. Glass
  is the default on iOS, standard on Android. Tabs are capsules on both,
  so the picked tab, a press and the focus ring are rounded, never square.
  Switching keeps the screen where it is (the same views stay mounted;
  only its bottom inset changes), eases the layout, and fades the new bar
  up into place.
  Changing tab slides one capsule along the bar to the new tab and fades the new screen up; with Reduce motion both are instant. Switches are
  the app's own: a rounded track that fills with the accent and a white
  knob, the whole row tappable. Status pills center their dot and word
  in the row.

## States

Every screen that loads data has all four:

- **Loading:** `EmptyState busy`, saying what is loading.
- **Empty:** what will show up here and how to start.
- **Error:** a `Notice` that says what failed and what to do.
- **Offline:** the connection banner speaks. Keep the last content on screen and
  disable what cannot work.

## Motion

- Moving between tabs slides one capsule along the bar. Sheets rise. Rows follow
  the finger.
- Under 250 ms, and nothing bounces.
- `useReducedMotion()` turns movement into an instant change.

## Words

- Plain and short, as in "Needs you", "Send waits for the turn to end".
- A button says what happens: "Forget this desktop", not "OK".
- No em dashes, no exclamation marks.

## Before you ship a screen

- [ ] Could the page do without this box? Then it goes.
- [ ] Do the title, headings and row names share one left edge?
- [ ] Is each state said once?
- [ ] Light, Dark, Midnight and Tide all looked at?
- [ ] Android's largest text size: nothing cut off or overlapping?
- [ ] Loading, empty, error and offline all handled?
- [ ] Each control has a name for screen readers and a 44pt target?

`scripts/design.test.ts` fails when a style writes its own `fontSize`. The few
exceptions are listed there with a reason.
