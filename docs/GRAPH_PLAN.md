# Graph plan

Two charts share Chart.js and the Luxon adapter in `graph.js`:

- **The dashboard graph** - `mqtt-graph` in `graph.js`, one shared panel (`#graph-container`) that a
  reading joins when its graph icon is tapped. History is read a day at a time from the logger's CSV
  files (`/data/<topic path>/<yyyy-mm-dd>.csv`); live readings are appended from MQTT.
- **graph.html** - `fi-graph-page` in `graphpage.js`, everything from its URL, one `/api/data` request,
  no MQTT.

Each problem below says what happens now and why, then what to do. Steps are G-n; deferred is GL-n.

**Status (2026-12-03):** G-1 to G-6 built, G-7's tests with them; G-3 and G-4 revised after trying them; G-8 and G-9 added; GL-n not started. "What the code
does now" below is the state *before* - kept because it is the reasoning for each step.

## What the code does now

### Y range

- Dashboard: `MqttTopic.yaxisid` (core.js) makes each axis with `min: this.min || 0` for a linear
  scale - so **every axis starts at the schema's min, or at 0**. Battery voltage sits in a thin line
  near the top of 0..4.2; pressure (~1000 hPa) is a flat line at the top of 0..1013. That, not
  Chart.js, is what hides the change.
- graph.html sets no min or max, so Chart.js fits the data - it does not have this problem.

### Layout on a phone

- `MqttGraph.render` puts ⬅︎ and ↺ in a flex row *beside* the chart (`.leftright`), at
  `font-size: xxx-large` (frugaliot.css), so they take a column of the panel.
- `loadContent` sizes the canvas once from `window.innerWidth * 0.8` with `responsive: false` and
  `devicePixelRatio: 1`: it never follows the panel, and is blurry on a phone.
- Tick fonts are a fixed 24px and axis titles 20px, which on a phone-width canvas is why the right
  axis title overlaps its labels.

### Colours

The schema gives colours by kind of reading, and most are `#000000` or `#0000ff`. `variantColor`
only separates lines whose *base* colour is identical, so blue and purple (different bases, close
hues) are left as they are.

### Going back in time

⬅︎ adds one day: one CSV fetch per series per day, every reading kept. A month is 30 taps and
30 × series fetches of raw readings.

### Gaps

- Dashboard: a missing or unreadable **day file** gets a null point at its midnight
  (`markNoDataForDay`), and the dataset's `segment` style draws a grey dashed line across it
  (`spanGaps: true` + `skipped`). **Nothing marks a gap inside a day**, so an hour of silence is
  joined by an ordinary solid line - which is what you saw.
- graph.html (`withGaps`): a null is inserted where readings are further apart than 1.5 buckets
  (bucketed), or than a fixed hour (`RAW_GAP_MS`, unbucketed), and the line simply breaks. A fixed hour
  is too long for a node reporting every minute and too short for one that deep-sleeps for two.

### X axis

Chart.js's time scale chooses its unit from the width available: for three days on a narrow canvas
with 24px ticks it picks `hour` at a 6h or 12h step - and our `FORMATS.hour` is `{hour: 'numeric'}`,
with no date. Nothing marks where a day starts, because `ticks.major` is not enabled (it is off by
default in Chart.js 4). `distribution: 'series'` is a Chart.js 2 option and is ignored. graph.html
has the same defaults.

### graph.html's URL vs the data URL

Not the same, though close. `graph.html?device=…&from=-7d&bucket=1h&title=…&lang=en&tz=…` becomes
`/api/data?device=…&from=<ms>&bucket=1h&agg=mean,min,max&tz=…` (`readings.js` `dataUrl`):

- `from`/`to` relative (`-7d`, `-12h`, `-30m`) are resolved to milliseconds in the browser
  (`resolveTime`) - `/api/data` takes only ISO 8601 or a timestamp (API.md 6.2.2).
- `title` and `lang` stay on the page; `agg` is added when there is a bucket; `tz` is always sent,
  defaulting to the browser's zone.
- `device` passes through unchanged, repeated or comma-separated, `+` allowed.

## Steps

**G-1 Fit the y axis, toggled by tapping it.** Both charts. Default to fitting the data: drop the
forced `min`, and set `grace: '5%'` so the line does not touch the edge. Chart.js already chooses
round ("nice") tick values for a fitted linear scale, so the rounding comes free. A tap inside an
axis's box (`chart.scales[id]` left/right/top/bottom, from the chart's `onClick`) toggles that axis
to the schema's min..max and back. `bool` and logarithmic axes keep what they have. On graph.html
the full range is the schema's, read through `fieldInfo`.
*Question:* fit by default, or keep the full range as the default and fit on a tap? Fitting is what
graph.html does already, and the full range is what hid the change.

**G-2 Controls under the chart; canvas follows its panel.** Move ⬅︎ ↺ into a row under the x axis.
Wrap the canvas in a div that holds only it, with its height set by CSS, and use
`responsive: true`, dropping the fixed width/height and `devicePixelRatio: 1`. Tick fonts back to
Chart.js's default (12px) and titles ~14px, so there is room for both axes on a phone.

**G-3 Colours far enough apart.** A line keeps its schema colour if it stands apart from every line
already drawn (hue, plus lightness); otherwise it takes whichever of a fixed set of distinct colours
(category10, less yellow-green) stands furthest from all of them. *Revised after trying it:* the
first version varied the schema colour's hue and lightness, and six lines came out with a faint
yellow and a faint green - a family of colours is not worth lines that cannot be told apart.

**G-4 A count of one unit: ⬅︎ D W M ↺.** *Revised after trying it.* The graph always shows a count of
one unit - 1 day, 2 weeks, 3 months - and 0 is live readings only, the same whatever the unit. D, W or
M sets that unit at a count of 1; ⬅︎ adds one, ↺ takes one away - except that from 1 week it goes to
6 days and from 1 month to 3 weeks, since an empty "0 weeks" read as broken; the unit's button is bold. It starts
at D, 0. Days are read a day file at a time as before; weeks and months ask `/api/data` (1h and 6h
buckets), drawn as a mean line with a min/max band, live MQTT readings appending on the right. The
band, bucket and gap drawing moved from `graphpage.js` into `graph.js` so both use it.

**G-5 Gaps inside a day.** One rule for both charts: break the line where readings are more than
**3× the series' own typical spacing** apart (the 90th percentile of its spacings - *revised after
trying it:* the median was a burst's 90 s on a node reporting on change with an hourly heartbeat, so every
heartbeat was drawn as a gap), floored at
`MIN_REPORT_INTERVAL_MS`; a bucketed series keeps 1.5 buckets. Drawn the same on both: the grey
dashed line the dashboard already uses, so a gap is seen as a gap rather than as missing ink.
`withGaps` moves to `graph.js` and the dashboard runs its data through it when history is loaded
and as live readings arrive.

**G-6 X axis.** Both charts: `ticks.major.enabled: true` with a bold font, so midnight gets a
`3 Dec` label among the hours; `FORMATS.hour` is Luxon's `TIME_SIMPLE`, so the locale decides
between `15:00` and `3:00 PM`. Remove
`distribution: 'series'`. With G-2's smaller ticks Chart.js will move to `day` once the hour labels
no longer fit, which it cannot do at 24px.

**G-7 Tests.** Unit tests for the gap rule, the y-axis toggle state, the hue-distance colour rule,
and the bucket chosen per range; G-4's `/api/data` path with `fetch` stubbed.

**G-8 Pinch-zoom, x axis only.** Both charts. Two fingers zoom and pan together, keeping the times
first under each finger under them; one finger still scrolls the page (`touch-action: pan-y`). A
trackpad pinch (a wheel with ctrlKey) zooms on a laptop. A double tap, or any range control, goes back
to the whole period, and a zoom never shows more than that. Not `chartjs-plugin-zoom`: it and hammerjs
(unmaintained) would be two dependencies importing `chart.js` by bare name, which these pages cannot
resolve - a small pointer-event handler in `graph.js` does the x axis, which is all a time series needs.

**G-9 Share.** 🔗 at the far right of the controls gives a graph.html link for the same lines over the
same period: each line's topic path as a `device=`, the count of the unit as a rolling `from=` (`-14d`),
W or M's bucket, and a title of the projects and fields (`Lotus: Temperature, Humidity`). The phone's share sheet where there is one, else the clipboard. It differs from the
dashboard in that it has no live readings, D is the last n×24h rather than since midnight, a count of 0
is shared as a day, and whoever opens it sees only what they may read.

## Deferred

**GL-1 Pinch-zoom** - built as G-8.

**GL-2 Remembering a range or axis mode** across reloads, per panel.
