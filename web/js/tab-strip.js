/**
 * Single-line tabs that scroll sideways. A group's header always stays one row; when its tabs do
 * not fit, the strip scrolls (touch swipe, trackpad, or the mouse wheel) instead of wrapping or
 * hiding tabs behind dockview's overflow dropdown.
 *
 * workspace.js creates dockview with `scrollbars: 'native'` (the strip itself is the scroller, so
 * a touch swipe works) and `disableTabsOverflowList: true`. dockview already turns a vertical
 * mouse wheel over an overflowing strip into a horizontal scroll (its own non-passive wheel
 * listener on the strip), so this module only adds what dockview does not do: keep the active
 * tab in view.
 */

/** The scrolling tab strip of a group, or null for a vertical header. */
function stripOf(group) {
  const strip = group?.element?.querySelector('.dv-tabs-container');
  return strip && !strip.classList.contains('dv-tabs-container-vertical') ? strip : null;
}

/** Scroll `strip` sideways just enough for its active tab to be fully visible. */
function revealActiveTab(strip) {
  const tab = strip.querySelector('.dv-tab.dv-active-tab');
  if (!tab) return;
  const view = strip.getBoundingClientRect();
  const box = tab.getBoundingClientRect();
  if (box.left < view.left) strip.scrollLeft += box.left - view.left;
  else if (box.right > view.right) strip.scrollLeft += box.right - view.right;
}

/**
 * Keep the active tab of every group in view, now and as groups, panels and layouts change.
 * @param {any} api the dockview api
 * @returns {{dispose: () => void}}
 */
export function scrollableTabs(api) {
  const seen = new WeakSet();
  let frame = 0;
  const pending = new Set();

  // Wait a frame: dockview marks the active tab and lays the strip out after its events fire.
  const scheduleReveal = (group) => {
    if (!group) return;
    pending.add(group);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const groups = [...pending];
      pending.clear();
      for (const target of groups) {
        const strip = stripOf(target);
        if (strip) revealActiveTab(strip);
      }
    });
  };
  // A layout change may bring strips this module has not seen (groups of a restored layout):
  // reveal their active tab once, but never fight a user who scrolled an already known strip.
  const revealNewStrips = () => {
    for (const group of api.groups) {
      const strip = stripOf(group);
      if (!strip || seen.has(strip)) continue;
      seen.add(strip);
      scheduleReveal(group);
    }
  };

  const disposables = [
    api.onDidAddGroup(revealNewStrips),
    api.onDidLayoutChange(revealNewStrips),
    api.onDidActivePanelChange((panel) => scheduleReveal(panel?.group)),
    api.onDidAddPanel((panel) => scheduleReveal(panel.group)),
    api.onDidRemovePanel(() => api.groups.forEach(scheduleReveal)),
  ];
  revealNewStrips();
  return {
    dispose: () => {
      cancelAnimationFrame(frame);
      pending.clear();
      for (const disposable of disposables.splice(0)) disposable.dispose();
    },
  };
}
