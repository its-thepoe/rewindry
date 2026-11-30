const elements = {
  status: document.getElementById('status'),
  refresh: document.getElementById('refresh'),
  zoomComponent: document.getElementById('zoom-component'),
  zoomScreen: document.getElementById('zoom-screen'),
  componentField: document.getElementById('component-field'),
  componentSelect: document.getElementById('component-select'),
  stateSelect: document.getElementById('state-select'),
  instanceField: document.getElementById('instance-field'),
  instanceSelect: document.getElementById('instance-select'),
  profileSelect: document.getElementById('profile-select'),
  note: document.getElementById('note'),
  runNote: document.getElementById('run-note'),
  retiredNote: document.getElementById('retired-note'),
  compareBar: document.getElementById('compare-bar'),
  compareModes: document.getElementById('compare-modes'),
  compareNote: document.getElementById('compare-note'),
  stageMessage: document.getElementById('stage-message'),
  stageEmpty: document.getElementById('stage-empty'),
  stageItems: document.getElementById('stage-items'),
  filmstrip: document.getElementById('filmstrip'),
  filmstripSummary: document.getElementById('filmstrip-summary'),
  jumpField: document.getElementById('jump-field'),
  jumpDate: document.getElementById('jump-date'),
  gapsField: document.getElementById('gaps-field'),
  showGaps: document.getElementById('show-gaps'),
  coverage: document.getElementById('coverage'),
  coverageDays: document.getElementById('coverage-days'),
  coverageText: document.getElementById('coverage-text'),
  milestoneBar: document.getElementById('milestone-bar'),
  milestoneTitle: document.getElementById('milestone-title'),
  milestoneViews: document.getElementById('milestone-views'),
  milestonesField: document.getElementById('milestones-field'),
  milestonesOnly: document.getElementById('milestones-only'),
};

const state = {
  summary: { states: [], components: [], profiles: [], coverage: { days: [] }, retired: 0, milestones: [] },
  zoom: 'component',
  componentKey: '',
  stateId: '',
  occurrence: 0,
  profileId: '',
  records: [],
  items: [],
  itemsById: new Map(),
  indexById: new Map(),
  selected: [],
  showGaps: false,
  milestonesOnly: false,
  milestoneView: 'frame',
  sweepWidth: '',
  milestoneByCheckpoint: new Map(),
  milestoneFrames: new Map(),
  knownMilestones: undefined,
  freshMilestones: new Set(),
  mode: 'side',
  split: 50,
  mix: 50,
  request: 0,
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const shortDayFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const KIND_LABELS = { baseline: 'Baseline', agent_turn: 'Agent turn', unattributed_group: 'Grouped edits' };
const REASON_LABELS = {
  click_path_failed: 'Click path failed', selector_missing: 'Selector missing', route_error: 'Page did not load',
  timeout: 'Timed out', page_error: 'Page error', compiler_error: 'Compiler error', over_budget: 'Skipped (frame budget)',
  storage_full: 'Storage full', other: 'Capture failed',
};
const GAP_STATUSES = new Set(['not_applicable', 'path_broken', 'failed', 'skipped']);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const profileLabel = (id) => id ? id.charAt(0).toUpperCase() + id.slice(1) : 'All breakpoints';
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

async function json(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function setOptions(select, options, selected) {
  select.replaceChildren(...options.map(({ value, label }) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = options.some((option) => option.value === selected) ? selected : options[0]?.value ?? '';
  select.disabled = options.length < 2;
  return select.value;
}

function stateName(id) {
  const found = state.summary.states.find((item) => item.id === id);
  if (!found) return 'Unknown screen';
  return found.status === 'path_broken' ? `${found.label} (path needs a new visit)` : found.label;
}

function setZoom(zoom) {
  state.zoom = zoom;
  for (const [button, value] of [[elements.zoomComponent, 'component'], [elements.zoomScreen, 'screen']]) {
    button.classList.toggle('is-active', value === zoom);
    button.setAttribute('aria-pressed', String(value === zoom));
  }
  elements.componentField.hidden = zoom !== 'component';
  // Gaps (frames without an image) are whole-screen facts; component crops only exist where a frame was captured.
  elements.gapsField.hidden = zoom !== 'screen';
  state.selected = [];
  void loadRecords();
}

function showNote(element, text) {
  element.hidden = !text;
  element.textContent = text ?? '';
}

// The URL of the versions the current selection shows, when the selection is already known (a refresh).
function recordsUrl() {
  if (state.zoom === 'component' && state.componentKey) return `/api/history/components?key=${encodeURIComponent(state.componentKey)}`;
  if (state.zoom === 'screen' && state.stateId) return `/api/history/frames?state=${encodeURIComponent(state.stateId)}`;
  return '';
}

async function loadSummary() {
  elements.status.textContent = 'Loading history';
  try {
    // A refresh already knows what it is showing: load the summary and those versions at the same time.
    const url = recordsUrl();
    const [summary, records] = await Promise.all([json('/api/history'), url ? json(url).catch(() => undefined) : undefined]);
    state.summary = summary;
    indexMilestones();
    renderNotices();
    renderCoverage();
    const hasComponents = state.summary.components.length > 0;
    elements.zoomComponent.disabled = !hasComponents;
    if (!state.summary.states.length) {
      elements.status.textContent = 'No screen history yet';
      showNote(elements.note, '');
      renderEmpty('', { firstRun: true });
      return;
    }
    showNote(elements.note, hasComponents ? '' : 'Component zoom needs a React development build. Showing whole screens.');
    if (!hasComponents && state.zoom === 'component') state.zoom = 'screen';
    elements.status.textContent = 'History ready';
    for (const [button, value] of [[elements.zoomComponent, 'component'], [elements.zoomScreen, 'screen']]) {
      button.classList.toggle('is-active', value === state.zoom);
      button.setAttribute('aria-pressed', String(value === state.zoom));
    }
    elements.componentField.hidden = state.zoom !== 'component';
    elements.gapsField.hidden = state.zoom !== 'screen';
    await loadRecords(records && url === recordsUrl() ? records : undefined);
  } catch {
    elements.status.textContent = 'History unavailable';
    renderEmpty('Could not load screen history. Try refreshing.');
  }
}

// Gaps in capture are said plainly: the latest update that was not captured, and screens no longer replayed.
function renderNotices() {
  const run = state.summary.latestRun;
  const why = {
    preview_unavailable: 'the dev server wasn’t running',
    source_moved: 'the code changed while it was being captured',
    error: run?.reason ? `${run.reason.slice(0, 160)}` : 'capture failed',
  }[run?.outcome];
  showNote(elements.runNote, why ? `The latest update wasn’t captured: ${why}.` : '');
  const retired = state.summary.retired ?? 0;
  showNote(elements.retiredNote, retired
    ? `${retired === 1 ? '1 screen is' : `${retired} screens are`} no longer replayed because ${retired === 1 ? 'its' : 'their'} click path kept failing. Open ${retired === 1 ? 'it' : 'them'} in a browser to relearn ${retired === 1 ? 'it' : 'them'}.`
    : '');
}

// Fourteen small day cells, shown only when some recent update was not captured: the weekly glance, automatic.
function renderCoverage() {
  const days = state.summary.coverage?.days ?? [];
  const missed = (day) => day.previewUnavailable + day.sourceMoved + day.error;
  if (!days.some((day) => missed(day) > 0)) {
    elements.coverage.hidden = true;
    return;
  }
  elements.coverage.hidden = false;
  elements.coverageDays.replaceChildren(...days.map((day) => {
    const item = document.createElement('li');
    const cell = document.createElement('span');
    cell.className = 'coverage-cell';
    cell.setAttribute('role', 'img');
    const share = day.updates ? day.completed / day.updates : null;
    cell.dataset.level = share === null ? 'none' : share === 1 ? 'all' : share === 0 ? 'zero' : 'some';
    const parts = [plural(day.updates, 'update'), `${day.completed} captured`];
    if (day.previewUnavailable) parts.push(`${day.previewUnavailable} dev server down`);
    if (day.sourceMoved) parts.push(`${day.sourceMoved} source moved`);
    if (day.error) parts.push(`${day.error} failed`);
    cell.setAttribute('aria-label', `${shortDayFormat.format(new Date(`${day.date}T12:00:00`))}: ${day.updates ? parts.join(', ') : 'no updates'}`);
    cell.title = cell.getAttribute('aria-label');
    item.append(cell);
    return item;
  }));
  const week = days.slice(-7);
  const down = week.reduce((total, day) => total + day.previewUnavailable, 0);
  const notCaptured = days.reduce((total, day) => total + missed(day), 0);
  elements.coverageText.textContent = down
    ? `Dev server was down for ${plural(down, 'update')} this week`
    : `${plural(notCaptured, 'update')} in the last 14 days ${notCaptured === 1 ? 'was' : 'were'} not captured`;
}

async function loadRecords(prefetched) {
  const request = ++state.request;
  // Drop the previous selection's versions at once so nothing stale can be filtered or clicked meanwhile.
  state.records = [];
  renderEmpty('Loading versions…');
  if (state.zoom === 'component') {
    state.componentKey = setOptions(elements.componentSelect, state.summary.components.map((item) => ({
      value: item.key, label: `${item.component} · ${item.file} (changed in ${plural(item.changed, 'iteration')})`,
    })), state.componentKey);
    if (!state.componentKey) return renderEmpty('No components captured yet.');
    const url = `/api/history/components?key=${encodeURIComponent(state.componentKey)}`;
    const { versions } = prefetched && url === recordsUrl() ? prefetched : await json(url);
    if (request !== state.request) return;
    state.records = versions;
    // Where a component appears on several screens, default to the one where it changed in the most iterations.
    // Counted per instance and breakpoint, in iterations rather than rows, so a page that draws many copies
    // (a catalog) does not outrank real history. On a tie, prefer a screen that draws the component fewer times, then more captures.
    const screens = new Map();
    for (const version of versions) {
      const screen = screens.get(version.stateId) ?? { changed: new Map(), occurrences: new Set(), iterations: new Set() };
      screens.set(version.stateId, screen);
      screen.occurrences.add(version.occurrence);
      screen.iterations.add(version.checkpointId);
      if (version.unchangedFrom) continue;
      const series = `${version.occurrence}:${version.profileId}`;
      screen.changed.set(series, (screen.changed.get(series) ?? new Set()).add(version.checkpointId));
    }
    const score = (stateId) => {
      const screen = screens.get(stateId);
      return [Math.max(0, ...[...screen.changed.values()].map((changed) => changed.size)), -screen.occurrences.size, screen.iterations.size];
    };
    const states = [...screens.keys()].sort((a, b) => {
      const [left, right] = [score(a), score(b)];
      return right[0] - left[0] || right[1] - left[1] || right[2] - left[2];
    });
    state.stateId = setOptions(elements.stateSelect, states.map((id) => ({ value: id, label: stateName(id) })),
      states.includes(state.stateId) ? state.stateId : states[0]);
  } else {
    state.stateId = setOptions(elements.stateSelect, state.summary.states.map((item) => ({
      value: item.id, label: `${stateName(item.id)} (changed in ${plural(item.changed, 'iteration')})`,
    })), state.stateId);
    const url = `/api/history/frames?state=${encodeURIComponent(state.stateId)}`;
    const { frames } = prefetched && url === recordsUrl() ? prefetched : await json(url);
    if (request !== state.request) return;
    state.records = frames;
  }
  updateInstances();
  updateProfiles();
  render();
}

// A component rendered more than once on a screen (list items, board cells) is followed one instance at a time,
// in page order, so its versions are one copy's history rather than every copy at the same iteration.
function updateInstances() {
  const occurrences = state.zoom === 'component'
    ? [...new Set(state.records.filter((record) => record.stateId === state.stateId).map((record) => record.occurrence))].sort((a, b) => a - b)
    : [];
  const selected = setOptions(elements.instanceSelect, occurrences.map((occurrence) => ({
    value: String(occurrence), label: `${occurrence + 1} of ${occurrences.length}`,
  })), String(state.occurrence));
  state.occurrence = Number(selected || 0);
  elements.instanceField.hidden = occurrences.length < 2;
}

// Breakpoints offered are the ones this screen (and component) actually has.
function updateProfiles() {
  const profiles = [...new Set(state.records.filter((record) => record.stateId === undefined || record.stateId === state.stateId).map((record) => record.profileId))];
  state.profileId = setOptions(elements.profileSelect, [{ value: '', label: 'All breakpoints' },
    ...state.summary.profiles.filter((id) => profiles.includes(id)).map((id) => ({ value: id, label: profileLabel(id) }))], state.profileId);
  elements.profileSelect.disabled = profiles.length < 2;
}

const isGap = (record) => !record.imageUrl && GAP_STATUSES.has(record.status);
const VERDICTS = { explored: 'Explored', rejected: 'Rejected', approved: 'Approved', shipped: 'Shipped' };

// The newest milestone per iteration marks its cards. Milestones that appear while the page is open (a refresh
// from the event stream) are remembered, so their star can glow once.
function indexMilestones() {
  const milestones = state.summary.milestones ?? [];
  state.milestoneByCheckpoint = new Map(milestones.map((milestone) => [milestone.checkpointId, milestone]));
  const ids = new Set(milestones.map((milestone) => milestone.id));
  state.freshMilestones = state.knownMilestones ? new Set([...ids].filter((id) => !state.knownMilestones.has(id))) : new Set();
  state.knownMilestones = ids;
  state.milestoneFrames.clear();
  elements.milestonesField.hidden = !milestones.length;
  if (!milestones.length) state.milestonesOnly = elements.milestonesOnly.checked = false;
}

function render() {
  const inScope = state.records.filter((record) =>
    (state.zoom === 'screen' || (record.stateId === state.stateId && record.occurrence === state.occurrence)) &&
    (!state.profileId || record.profileId === state.profileId));
  const images = inScope.filter((record) => record.imageUrl && !record.unchangedFrom);
  const gaps = inScope.filter(isGap);
  const count = (status) => inScope.filter((record) => record.status === status).length;
  const unchanged = inScope.filter((record) => record.unchangedFrom).length;
  const showGaps = state.showGaps && state.zoom === 'screen';
  // The visible list is derived here from the records and the toggle; nothing else keeps a copy in sync.
  state.items = inScope.filter((record) => (record.imageUrl && !record.unchangedFrom) || (showGaps && isGap(record)))
    .filter((record) => !state.milestonesOnly || (!isGap(record) && state.milestoneByCheckpoint.has(record.checkpointId)))
    .map((record) => ({ ...record, id: `${record.checkpointId}:${record.profileId}`, gap: !record.imageUrl }));
  state.itemsById = new Map(state.items.map((item) => [item.id, item]));
  state.indexById = new Map(state.items.map((item, index) => [item.id, index]));
  const parts = [plural(images.length, 'version')];
  if (unchanged) parts.push(`${unchanged} unchanged ${unchanged === 1 ? 'update' : 'updates'} hidden`);
  if (count('path_broken')) parts.push(`${count('path_broken')} could not be reached`);
  if (count('failed')) parts.push(`${count('failed')} failed`);
  if (count('skipped')) parts.push(`${count('skipped')} skipped`);
  if (count('not_applicable')) parts.push(`${count('not_applicable')} not applicable`);
  if (state.milestonesOnly) parts.push(`showing ${plural(state.items.filter((item) => !item.gap).length, 'milestone')}`);
  elements.filmstripSummary.textContent = parts.join(' · ');
  if (state.milestonesOnly && !state.items.some((item) => !item.gap)) {
    renderEmpty('No milestone has a version in this selection.', { keepSummary: true });
    return;
  }
  if (!images.length) {
    // A breakpoint with only gaps says why, using the newest gap's reason.
    const latest = gaps.at(-1);
    const where = state.profileId ? ` at ${profileLabel(state.profileId)}` : '';
    const message = latest
      ? `Nothing to show${where} yet. ${latest.status === 'not_applicable' ? 'This screen is declared not applicable here.' : latest.reason ?? REASON_LABELS[latest.reasonCode] ?? ''}`.trim()
      : 'No captured versions for this selection.';
    renderEmpty(message, { keepSummary: true, keepItems: showGaps });
    if (showGaps && state.items.length) renderFilmstrip();
    return;
  }
  state.selected = state.selected.filter((id) => state.itemsById.get(id) && !state.itemsById.get(id).gap);
  if (!state.selected.length) state.selected = [state.items.filter((item) => !item.gap).at(-1).id];
  renderFilmstrip();
  renderStage();
}

function renderEmpty(message, options = {}) {
  if (!options.keepItems) {
    state.items = [];
    state.itemsById = new Map();
    state.indexById = new Map();
    elements.filmstrip.replaceChildren();
    elements.jumpField.hidden = true;
  }
  state.selected = [];
  elements.compareBar.hidden = true;
  elements.stageItems.hidden = true;
  elements.stageItems.replaceChildren();
  elements.milestoneBar.hidden = true;
  elements.stageEmpty.hidden = !options.firstRun;
  elements.stageMessage.hidden = !!options.firstRun;
  elements.stageMessage.textContent = message;
  if (!options.keepSummary) elements.filmstripSummary.textContent = '';
}

function caption(item) {
  const replayed = item.captureMode === 'replayed' ? ' · Replayed from saved source' : '';
  return `${profileLabel(item.profileId)} · ${dateFormat.format(new Date(item.createdAt))} · ${KIND_LABELS[item.kind] ?? 'Update'}${replayed}`;
}

const pad = (value) => String(value).padStart(2, '0');
const dayKey = (iso) => {
  const at = new Date(iso);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
};
function dayLabel(iso) {
  const key = dayKey(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (key === dayKey(today.toISOString())) return 'Today';
  if (key === dayKey(yesterday.toISOString())) return 'Yesterday';
  return dayFormat.format(new Date(iso));
}

// What a lane's capture settings were, in words a reviewer recognises.
function settingsLabel(render) {
  if (!render || !render.width) return 'Earlier settings';
  return `${render.width}×${render.height}${render.dpr > 1 ? ` @${render.dpr}x` : ''}${render.area === 'full_page' ? ' full page' : ''}`;
}
const browserLabel = (browser) => (browser ?? '').replace(/^chromium (\d+).*/i, 'Chromium $1');

function frameCard(item, marks) {
  const entry = document.createElement('li');
  entry.className = 'frame-entry';
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'frame';
  card.dataset.id = item.id;
  const active = state.selected.includes(item.id);
  card.classList.toggle('is-selected', active);
  card.setAttribute('aria-pressed', String(active));
  const image = document.createElement('img');
  image.src = item.imageUrl;
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  const title = document.createElement('span');
  title.textContent = `Iteration ${item.iteration}`;
  const meta = document.createElement('small');
  meta.textContent = caption(item);
  card.append(image, title, meta);
  const milestone = state.milestoneByCheckpoint.get(item.checkpointId);
  if (milestone) {
    // Text carries the meaning; the star and chip only make it findable at a glance.
    card.classList.add('is-milestone');
    const star = document.createElement('i');
    star.className = `star${state.freshMilestones.has(milestone.id) ? ' is-new' : ''}`;
    star.textContent = '\u2605';
    star.setAttribute('aria-hidden', 'true');
    const line = document.createElement('small');
    line.className = 'milestone-line';
    const verdict = document.createElement('b');
    verdict.className = 'verdict';
    verdict.dataset.verdict = milestone.verdict;
    verdict.textContent = VERDICTS[milestone.verdict];
    line.append(`Milestone: ${milestone.name} `, verdict);
    card.append(star, line);
  }
  if (marks.laneStart) {
    card.classList.add('lane-start');
    card.title = `Capture settings changed: ${marks.laneStart}`;
  }
  if (marks.browser) {
    const dot = document.createElement('i');
    dot.className = 'browser-dot';
    dot.title = marks.browser;
    dot.setAttribute('aria-label', marks.browser);
    dot.setAttribute('role', 'img');
    card.append(dot);
  }
  const compare = document.createElement('button');
  compare.type = 'button';
  compare.className = 'compare-toggle';
  compare.dataset.compare = item.id;
  const comparing = state.selected.length === 2 && active;
  compare.textContent = comparing ? 'Comparing' : 'Compare';
  compare.setAttribute('aria-pressed', String(comparing));
  compare.setAttribute('aria-label', `Compare iteration ${item.iteration}, ${profileLabel(item.profileId)}`);
  entry.append(card, compare);
  return entry;
}

function gapTile(item) {
  const entry = document.createElement('li');
  entry.className = 'frame-entry';
  const tile = document.createElement('div');
  tile.className = 'gap-tile';
  tile.dataset.status = item.status;
  const title = document.createElement('strong');
  const detail = document.createElement('small');
  if (item.status === 'not_applicable') {
    title.textContent = `Not shown at ${profileLabel(item.profileId)}`;
    detail.textContent = 'Declared in rewindry.capture.json';
  } else if (item.status === 'skipped') {
    title.textContent = 'Skipped (frame budget)';
    detail.textContent = 'This update had more screens than its frame budget.';
  } else {
    title.textContent = REASON_LABELS[item.reasonCode] ?? (item.status === 'path_broken' ? 'Could not reach this screen' : 'Capture failed');
    detail.textContent = (item.reason ?? '').slice(0, 120);
  }
  const meta = document.createElement('small');
  meta.className = 'gap-meta';
  meta.textContent = `Iteration ${item.iteration} · ${caption(item)}`;
  tile.append(title, detail, meta);
  const compare = document.createElement('button');
  compare.type = 'button';
  compare.className = 'compare-toggle';
  compare.textContent = 'Compare';
  compare.disabled = true;
  compare.setAttribute('aria-disabled', 'true');
  compare.title = 'A gap has no image to compare';
  compare.setAttribute('aria-label', `Iteration ${item.iteration}, ${profileLabel(item.profileId)}: a gap has no image to compare`);
  entry.append(tile, compare);
  return entry;
}

// Versions grouped by day (each group's label sticks while its cards scroll past). Within one breakpoint, a change
// of capture settings gets a divider card; with several breakpoints interleaved, the first card of the new lane is marked.
function renderFilmstrip() {
  const groups = [];
  const lastLane = new Map();
  const singleProfile = new Set(state.items.map((item) => item.profileId)).size === 1;
  for (const item of state.items) {
    const key = dayKey(item.createdAt);
    let group = groups.at(-1);
    if (!group || group.key !== key) {
      group = { key, label: dayLabel(item.createdAt), firstImage: undefined, nodes: [] };
      groups.push(group);
    }
    if (item.gap) {
      group.nodes.push(gapTile(item));
      continue;
    }
    group.firstImage ??= item.id;
    const previous = lastLane.get(item.profileId);
    const marks = {};
    if (previous && previous.profileFingerprint !== item.profileFingerprint) {
      const change = `${settingsLabel(previous.render)} → ${settingsLabel(item.render)}`;
      if (singleProfile) {
        const divider = document.createElement('li');
        divider.className = 'lane-divider';
        divider.setAttribute('role', 'separator');
        divider.setAttribute('aria-label', `Capture settings changed: ${change}`);
        const text = document.createElement('span');
        text.textContent = change;
        divider.append(text);
        group.nodes.push(divider);
      } else {
        marks.laneStart = change;
      }
    } else if (previous?.render?.browser && item.render?.browser && previous.render.browser !== item.render.browser) {
      marks.browser = `Rendered with ${browserLabel(item.render.browser)} (was ${browserLabel(previous.render.browser).replace(/^Chromium /, '')})`;
    }
    lastLane.set(item.profileId, item);
    group.nodes.push(frameCard(item, marks));
  }
  elements.filmstrip.replaceChildren(...groups.map((group) => {
    const entry = document.createElement('li');
    entry.className = 'day-group';
    entry.dataset.day = group.key;
    const label = document.createElement('span');
    label.className = 'day-label';
    label.textContent = group.label;
    const list = document.createElement('ol');
    list.className = 'day-items';
    list.setAttribute('aria-label', group.label);
    list.append(...group.nodes);
    entry.append(label, list);
    return entry;
  }));
  // "Jump to date" earns its place only once history spans more than three days.
  const days = groups.filter((group) => group.firstImage);
  elements.jumpField.hidden = days.length <= 3;
  if (days.length > 3) {
    setOptions(elements.jumpDate, [{ value: '', label: 'Choose a day' },
      ...days.map((group) => ({ value: group.firstImage, label: `${group.label} (${group.key})` }))], '');
    elements.jumpDate.disabled = false;
  }
  elements.filmstrip.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function select(id) {
  if (!state.itemsById.get(id) || state.itemsById.get(id).gap) return;
  state.selected = [id];
  state.sweepWidth = '';
  renderFilmstrip();
  renderStage();
}

// Compare keeps at most two versions; adding a third replaces the older choice.
function toggleCompare(id) {
  if (!state.itemsById.get(id) || state.itemsById.get(id).gap) return;
  if (state.selected.includes(id)) {
    if (state.selected.length > 1) state.selected = state.selected.filter((item) => item !== id);
  } else {
    state.selected = [...state.selected, id].slice(-2);
  }
  state.selected.sort((a, b) => state.indexById.get(a) - state.indexById.get(b));
  renderFilmstrip();
  renderStage();
}

// Pixel compare modes only make sense in one lane: same breakpoint, same capture settings, same size.
const sameLane = ([older, newer]) => older.profileId === newer.profileId && older.profileFingerprint === newer.profileFingerprint;

function renderCompareBar(items) {
  const comparing = items.length === 2;
  elements.compareBar.hidden = !comparing;
  if (!comparing) return 'single';
  const pixelModes = sameLane(items);
  const mode = pixelModes ? state.mode : 'side';
  const buttons = [...elements.compareModes.querySelectorAll('.segment')];
  const visible = buttons.filter((button) => pixelModes || button.dataset.mode === 'side');
  for (const button of buttons) {
    button.hidden = !visible.includes(button);
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  // With only side by side possible, a one-button control would look like a call to action; the note says enough.
  elements.compareModes.hidden = !pixelModes;
  elements.compareModes.style.setProperty('--count', String(visible.length));
  elements.compareModes.style.setProperty('--index', String(Math.max(0, visible.findIndex((button) => button.dataset.mode === mode))));
  elements.compareNote.hidden = pixelModes;
  return mode;
}

function figureFor(item) {
  const figure = document.createElement('figure');
  const frame = document.createElement('div');
  frame.className = 'stage-image';
  const image = document.createElement('img');
  image.src = item.imageUrl;
  image.alt = `Iteration ${item.iteration}, ${profileLabel(item.profileId)}`;
  frame.append(image);
  figure.append(frame, captionFor([item]));
  return figure;
}

function captionFor(items) {
  const figcaption = document.createElement('figcaption');
  for (const item of items) {
    // One row per version, so two versions' details never run into each other.
    const row = document.createElement('div');
    row.className = 'caption-row';
    const title = document.createElement('strong');
    title.textContent = `Iteration ${item.iteration}`;
    const meta = document.createElement('span');
    meta.textContent = caption(item);
    const code = document.createElement('a');
    code.href = `/#checkpoint=${encodeURIComponent(item.checkpointId)}`;
    code.textContent = 'Code at this iteration';
    row.append(title, meta, code);
    figcaption.append(row);
  }
  if (items.some((item) => item.captureMode === 'replayed')) {
    const note = document.createElement('p');
    note.className = 'replay-note';
    note.textContent = 'Rendered later from this iteration’s saved files. Omitted dependencies, environment, data and browser state can change pixels.';
    figcaption.append(note);
  }
  return figcaption;
}

function stackedImages([older, newer], className) {
  const stack = document.createElement('div');
  stack.className = `compare-stack ${className}`;
  const base = document.createElement('img');
  base.className = 'stack-base';
  base.src = (className === 'is-onion' ? older : newer).imageUrl;
  base.alt = `Iteration ${(className === 'is-onion' ? older : newer).iteration}, ${profileLabel(newer.profileId)}`;
  const top = document.createElement('img');
  top.className = 'stack-top';
  top.src = (className === 'is-onion' ? newer : older).imageUrl;
  top.alt = `Iteration ${(className === 'is-onion' ? newer : older).iteration}, ${profileLabel(older.profileId)}`;
  stack.append(base, top);
  // Corner labels would cover a small crop; the caption below still names both versions.
  const fit = () => stack.classList.toggle('is-narrow', base.clientWidth < 200);
  base.addEventListener('load', fit, { once: true });
  if (base.complete) requestAnimationFrame(fit);
  return stack;
}

// A range input carries the value for keyboards and screen readers; Shift+Arrow moves 10 steps at a time.
function rangeControl(label, value, valueText, onChange, className) {
  const input = document.createElement('input');
  input.type = 'range';
  input.min = '0';
  input.max = '100';
  input.step = '1';
  input.value = String(value);
  input.className = className;
  input.setAttribute('aria-label', label);
  input.setAttribute('aria-valuetext', valueText(value));
  const apply = (next) => {
    const clamped = Math.max(0, Math.min(100, next));
    input.value = String(clamped);
    input.setAttribute('aria-valuetext', valueText(clamped));
    onChange(clamped);
  };
  input.addEventListener('input', () => apply(Number(input.value)));
  input.addEventListener('keydown', (event) => {
    if (!event.shiftKey || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    apply(Number(input.value) + (event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 10 : -10));
  });
  return input;
}

function swipeView(items) {
  const [older, newer] = items;
  const figure = document.createElement('figure');
  const stack = stackedImages(items, 'is-swipe');
  stack.style.setProperty('--split', `${state.split}%`);
  const handle = document.createElement('span');
  handle.className = 'swipe-handle';
  handle.setAttribute('aria-hidden', 'true');
  const range = rangeControl('Swipe position', state.split, (value) => `${value}% older version`, (value) => {
    state.split = value;
    // Set directly, no transition: the split must track the pointer one to one.
    stack.style.setProperty('--split', `${value}%`);
  }, 'swipe-range');
  const left = document.createElement('span');
  left.className = 'stack-label is-left';
  left.textContent = `Iteration ${older.iteration}`;
  const right = document.createElement('span');
  right.className = 'stack-label is-right';
  right.textContent = `Iteration ${newer.iteration}`;
  stack.append(range, handle, left, right);
  figure.append(stack, captionFor(items));
  return figure;
}

function onionView(items) {
  const [older, newer] = items;
  const figure = document.createElement('figure');
  const stack = stackedImages(items, 'is-onion');
  stack.style.setProperty('--mix', String(state.mix / 100));
  const label = document.createElement('label');
  label.className = 'mix-field';
  const before = document.createElement('span');
  before.textContent = `Iteration ${older.iteration}`;
  const after = document.createElement('span');
  after.textContent = `Iteration ${newer.iteration}`;
  const range = rangeControl('Onion skin mix', state.mix, (value) => `${value}% newer version`, (value) => {
    state.mix = value;
    stack.style.setProperty('--mix', String(value / 100));
  }, 'mix-range');
  label.append(before, range, after);
  figure.append(stack, label, captionFor(items));
  return figure;
}

// Pixels differ when any channel moves by more than `threshold` (lossy WebP shifts flat colours a little).
// Images of different sizes are compared over the larger area; anything only one of them covers counts as changed.
function diffImageData(older, newer, threshold = 8) {
  const width = Math.max(older.width, newer.width);
  const height = Math.max(older.height, newer.height);
  const mask = new Uint8Array(width * height);
  let changed = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inOld = x < older.width && y < older.height;
      const inNew = x < newer.width && y < newer.height;
      let differs = inOld !== inNew;
      if (inOld && inNew) {
        const a = (y * older.width + x) * 4;
        const b = (y * newer.width + x) * 4;
        for (let channel = 0; channel < 4 && !differs; channel++) differs = Math.abs(older.data[a + channel] - newer.data[b + channel]) > threshold;
      }
      if (differs) {
        mask[y * width + x] = 1;
        changed++;
      }
    }
  }
  return { width, height, mask, changed, ratio: changed / (width * height) };
}

function formatShare(ratio) {
  if (ratio === 0) return '0%';
  const percent = ratio * 100;
  return percent < 0.1 ? 'under 0.1%' : `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
}

async function pixelsOf(url, scale) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, width, height);
  return { image, data: context.getImageData(0, 0, width, height).data, width, height };
}

function diffView(items) {
  const [older, newer] = items;
  const figure = document.createElement('figure');
  const frame = document.createElement('div');
  frame.className = 'stage-image';
  const canvas = document.createElement('canvas');
  canvas.className = 'diff-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `Pixels that changed between iteration ${older.iteration} and iteration ${newer.iteration}`);
  frame.append(canvas);
  const status = document.createElement('p');
  status.className = 'diff-status';
  status.setAttribute('role', 'status');
  status.textContent = 'Comparing pixels…';
  figure.append(frame, status, captionFor(items));
  const request = state.request;
  const selection = state.selected.join();
  // Off the click handler, so the mode switch paints before the comparison runs.
  setTimeout(async () => {
    try {
      const probe = await pixelsOf(newer.imageUrl, 1);
      const scale = probe.width * probe.height > 4_000_000 ? 0.5 : 1;
      const [a, b] = await Promise.all([pixelsOf(older.imageUrl, scale), scale === 1 ? probe : pixelsOf(newer.imageUrl, scale)]);
      if (request !== state.request || selection !== state.selected.join() || state.mode !== 'diff') return;
      const result = diffImageData(a, b);
      canvas.width = result.width;
      canvas.height = result.height;
      const context = canvas.getContext('2d');
      context.globalAlpha = 0.35;
      context.drawImage(b.image, 0, 0, b.width, b.height);
      context.globalAlpha = 1;
      const overlay = new ImageData(result.width, result.height);
      for (let index = 0; index < result.mask.length; index++) {
        if (!result.mask[index]) continue;
        overlay.data.set([255, 0, 153, 255], index * 4);
      }
      const layer = new OffscreenCanvas(result.width, result.height);
      layer.getContext('2d').putImageData(overlay, 0, 0);
      context.drawImage(layer, 0, 0);
      status.textContent = `${formatShare(result.ratio)} of pixels changed${scale < 1 ? ' (compared at half resolution)' : ''}`;
      status.dataset.ratio = String(result.ratio);
    } catch {
      status.textContent = 'These versions could not be compared pixel by pixel.';
    }
  }, 0);
  return figure;
}

// A single version from a milestone iteration offers its sharp frame and its width sweep.
function renderMilestoneBar(items) {
  const milestone = items.length === 1 ? state.milestoneByCheckpoint.get(items[0].checkpointId) : undefined;
  elements.milestoneBar.hidden = !milestone;
  if (!milestone) return undefined;
  elements.milestoneTitle.replaceChildren();
  const star = document.createElement('span');
  star.className = 'star';
  star.setAttribute('aria-hidden', 'true');
  star.textContent = '\u2605';
  const verdict = document.createElement('b');
  verdict.className = 'verdict';
  verdict.dataset.verdict = milestone.verdict;
  verdict.textContent = VERDICTS[milestone.verdict];
  elements.milestoneTitle.append(star, ` Milestone: ${milestone.name} `, verdict);
  if (milestone.note) {
    const note = document.createElement('span');
    note.className = 'milestone-note';
    note.textContent = milestone.note;
    elements.milestoneTitle.append(note);
  }
  const buttons = [...elements.milestoneViews.querySelectorAll('.segment')];
  for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.view === state.milestoneView));
  elements.milestoneViews.style.setProperty('--count', '3');
  elements.milestoneViews.style.setProperty('--index', String(buttons.findIndex((button) => button.dataset.view === state.milestoneView)));
  return milestone;
}

async function milestoneFrames(milestone, stateId) {
  const key = `${milestone.id}:${stateId}`;
  if (!state.milestoneFrames.has(key)) {
    state.milestoneFrames.set(key, json(`/api/milestones/frames?milestone=${encodeURIComponent(milestone.id)}&state=${encodeURIComponent(stateId)}`)
      .then((body) => body.frames).catch(() => []));
  }
  return state.milestoneFrames.get(key);
}

function frameStatusText(frame) {
  if (frame.status === 'not_applicable') return frame.reason ?? 'Not applicable';
  return frame.reason ?? (frame.status === 'path_broken' ? 'Could not reach this screen' : 'Capture failed');
}

function milestoneView(milestone, item) {
  const figure = document.createElement('figure');
  const body = document.createElement('div');
  body.className = 'stage-image';
  body.textContent = 'Loading milestone frames…';
  figure.append(body);
  const view = state.milestoneView;
  const opened = state.sweepWidth;
  const stateId = item.stateId ?? state.stateId;
  void milestoneFrames(milestone, stateId).then((frames) => {
    if (state.milestoneView !== view || state.sweepWidth !== opened || !figure.isConnected) return;
    body.replaceChildren();
    if (view === 'sharp' || opened) {
      const frame = view === 'sharp'
        ? frames.find((candidate) => candidate.kind === 'profile' && candidate.label === item.profileId)
        : frames.find((candidate) => candidate.kind === 'sweep' && candidate.label === opened);
      if (opened) {
        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'back-button';
        back.textContent = '\u2190 All widths';
        back.addEventListener('click', () => { state.sweepWidth = ''; renderStage(true); });
        figure.prepend(back);
      }
      if (!frame?.imageUrl) {
        body.textContent = frame ? frameStatusText(frame) : `No sharp frame at ${profileLabel(item.profileId)} for this screen.`;
        return;
      }
      const image = document.createElement('img');
      image.src = frame.imageUrl;
      image.alt = `${milestone.name}, ${opened ? `${opened} px wide` : `${profileLabel(item.profileId)} at ${frame.render.dpr ?? 2}×`}`;
      body.append(image);
      const caption = document.createElement('figcaption');
      const row = document.createElement('div');
      row.className = 'caption-row';
      const title = document.createElement('strong');
      title.textContent = opened ? `${opened} px` : `Sharp (${frame.render.dpr ?? 2}\u00d7) · ${profileLabel(item.profileId)}`;
      const meta = document.createElement('span');
      meta.textContent = `${frame.render.width}\u00d7${frame.render.height} CSS px · lossless PNG${frame.captureMode === 'replayed' ? ' · Replayed from saved source' : ''}`;
      row.append(title, meta);
      caption.append(row);
      figure.append(caption);
      return;
    }
    // The width sweep as a contact sheet: every width, scaled to fit, each opening full size.
    const sweep = frames.filter((frame) => frame.kind === 'sweep');
    if (!sweep.length) {
      body.textContent = 'This milestone has no width sweep for this screen.';
      return;
    }
    const sheet = document.createElement('ol');
    sheet.className = 'contact-sheet';
    sheet.setAttribute('aria-label', 'Width sweep');
    sheet.append(...sweep.map((frame) => {
      const entry = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sweep-cell';
      button.dataset.width = frame.label;
      button.disabled = !frame.imageUrl;
      if (frame.imageUrl) {
        const image = document.createElement('img');
        image.src = frame.imageUrl;
        image.alt = '';
        image.loading = 'lazy';
        image.decoding = 'async';
        button.append(image);
      } else {
        const gap = document.createElement('small');
        gap.textContent = frameStatusText(frame);
        button.append(gap);
      }
      const label = document.createElement('span');
      label.textContent = `${frame.label} px`;
      button.append(label);
      button.setAttribute('aria-label', frame.imageUrl ? `Open ${frame.label} px` : `${frame.label} px: ${frameStatusText(frame)}`);
      button.addEventListener('click', () => { state.sweepWidth = frame.label; renderStage(true); });
      entry.append(button);
      return entry;
    }));
    body.replaceWith(sheet);
  });
  return figure;
}

function renderStage(entering = false) {
  const items = state.selected.map((id) => state.itemsById.get(id)).filter(Boolean);
  const milestone = renderMilestoneBar(items);
  if (milestone && state.milestoneView !== 'frame') {
    elements.compareBar.hidden = true;
    elements.stageMessage.hidden = true;
    elements.stageEmpty.hidden = true;
    elements.stageItems.hidden = false;
    elements.stageItems.classList.remove('is-compare');
    elements.stageItems.dataset.mode = state.milestoneView;
    elements.stageItems.replaceChildren(milestoneView(milestone, items[0]));
    if (entering) {
      elements.stageItems.classList.remove('is-entering');
      void elements.stageItems.offsetWidth;
      elements.stageItems.classList.add('is-entering');
    }
    return;
  }
  const mode = renderCompareBar(items);
  elements.stageMessage.hidden = true;
  elements.stageEmpty.hidden = true;
  elements.stageItems.hidden = false;
  elements.stageItems.classList.toggle('is-compare', mode === 'side');
  elements.stageItems.dataset.mode = mode;
  const views = mode === 'swipe' ? [swipeView(items)] : mode === 'onion' ? [onionView(items)] : mode === 'diff' ? [diffView(items)] : items.map(figureFor);
  elements.stageItems.replaceChildren(...views);
  // Only a mode switch cross-fades; selecting a version or the first load does not animate.
  if (entering) {
    elements.stageItems.classList.remove('is-entering');
    void elements.stageItems.offsetWidth;
    elements.stageItems.classList.add('is-entering');
  }
}

// Listeners are attached once; the filmstrip delegates to whichever card or button was used.
elements.filmstrip.addEventListener('click', (event) => {
  const compare = event.target.closest('.compare-toggle');
  if (compare?.dataset.compare) return toggleCompare(compare.dataset.compare);
  const card = event.target.closest('.frame');
  if (card) select(card.dataset.id);
});
elements.filmstrip.addEventListener('keydown', (event) => {
  const card = event.target.closest('.frame');
  if (!card || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
  event.preventDefault();
  const images = state.items.filter((item) => !item.gap);
  const index = images.findIndex((item) => item.id === card.dataset.id) + (event.key === 'ArrowRight' ? 1 : -1);
  const next = images[index];
  if (next) {
    select(next.id);
    elements.filmstrip.querySelector(`.frame[data-id="${CSS.escape(next.id)}"]`)?.focus();
  }
});
elements.compareModes.addEventListener('click', (event) => {
  const button = event.target.closest('.segment');
  if (!button || button.dataset.mode === state.mode) return;
  state.mode = button.dataset.mode;
  renderStage(true);
});
elements.stageItems.addEventListener('animationend', () => elements.stageItems.classList.remove('is-entering'));
elements.milestoneViews.addEventListener('click', (event) => {
  const button = event.target.closest('.segment');
  if (!button || (button.dataset.view === state.milestoneView && !state.sweepWidth)) return;
  state.milestoneView = button.dataset.view;
  state.sweepWidth = '';
  renderStage(true);
});
elements.milestonesOnly.addEventListener('change', () => {
  state.milestonesOnly = elements.milestonesOnly.checked;
  state.selected = [];
  render();
});
elements.jumpDate.addEventListener('change', () => {
  const id = elements.jumpDate.value;
  if (!id) return;
  select(id);
  const card = elements.filmstrip.querySelector(`.frame[data-id="${CSS.escape(id)}"]`);
  card?.closest('.day-group')?.scrollIntoView({ inline: 'start', block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  card?.focus({ preventScroll: true });
});
elements.showGaps.addEventListener('change', () => {
  state.showGaps = elements.showGaps.checked;
  render();
});
elements.zoomComponent.addEventListener('click', () => setZoom('component'));
elements.zoomScreen.addEventListener('click', () => setZoom('screen'));
elements.componentSelect.addEventListener('change', () => {
  state.componentKey = elements.componentSelect.value;
  state.occurrence = 0;
  state.selected = [];
  void loadRecords();
});
elements.stateSelect.addEventListener('change', () => {
  state.stateId = elements.stateSelect.value;
  state.occurrence = 0;
  state.selected = [];
  if (state.zoom === 'screen') return void loadRecords();
  updateInstances();
  updateProfiles();
  render();
});
elements.instanceSelect.addEventListener('change', () => {
  state.occurrence = Number(elements.instanceSelect.value);
  state.selected = [];
  render();
});
elements.profileSelect.addEventListener('change', () => {
  state.profileId = elements.profileSelect.value;
  state.selected = [];
  render();
});
elements.refresh.addEventListener('click', () => void loadSummary());

// The pixel comparison is a pure function; it is exposed so tests can check it on known images.
globalThis.rewindryHistory = Object.freeze({ diffImageData, formatShare });

try {
  const events = new EventSource('/api/events');
  events.addEventListener('refresh', () => void loadSummary());
} catch { /* Manual refresh still works. */ }

void loadSummary();
