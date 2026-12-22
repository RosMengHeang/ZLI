/** What a page scrolled, as child indexes from the root element. An empty path is the page itself. */
export type ScrollMark = { path: number[]; x: number; y: number };

/**
 * Runs in every frame of a page before it is parked. Answers "keep" when the frame holds something a fresh load
 * would not bring back, and otherwise where it is scrolled to. Frameworks such as React write what was typed back as
 * the field's default, so once a person or an agent has used the page any filled field counts.
 */
export const PARK_CHECK_SCRIPT = `(() => {
  const used = navigator.userActivation?.hasBeenActive !== false;
  const changed = (element) => {
    // Made in this page, such as the preview of a picture not sent yet, and gone with it.
    if ([element.src, element.currentSrc, element.data].some((source) => String(source).startsWith('blob:'))) return true;
    if (element instanceof HTMLMediaElement) return !element.paused || element.currentTime > 0 || !!element.srcObject;
    if (element instanceof HTMLInputElement) {
      if (['hidden', 'button', 'submit', 'reset', 'image'].includes(element.type)) return false;
      if (element.type === 'file') return element.files.length > 0;
      if (['checkbox', 'radio'].includes(element.type)) return element.checked !== element.defaultChecked;
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
      return element.value !== element.defaultValue || (used && element.value !== '' && !element.disabled && !element.readOnly);
    if (element instanceof HTMLSelectElement) {
      const options = [...element.options];
      if (element.multiple) return options.some((option) => option.selected !== option.defaultSelected);
      const preset = options.findLastIndex((option) => option.defaultSelected);
      const first = element.size > 1 ? -1 : options.findIndex((option) => !option.disabled && !option.parentElement.disabled);
      return element.selectedIndex !== (preset < 0 ? first : preset);
    }
    return used && element.isContentEditable === true && element.textContent.trim() !== '';
  };
  const scrolled = [];
  const pathOf = (element) => {
    const path = [];
    for (let node = element; node.parentElement; node = node.parentElement) path.unshift([...node.parentElement.children].indexOf(node));
    return path;
  };
  const holds = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (changed(element) || (element.shadowRoot && holds(element.shadowRoot))) return true;
      if (root === document && element !== document.scrollingElement && (element.scrollTop || element.scrollLeft))
        scrolled.push({ path: pathOf(element), x: element.scrollLeft, y: element.scrollTop });
    }
    return false;
  };
  // Only this address's storage can be read; TabParking keeps tabs that have been to more than one.
  let stored = 0;
  try { stored = sessionStorage.length; } catch { /* A sandboxed frame has no storage to lose. */ }
  // A page some script wrote into an empty tab has no address to load it from again.
  const written = window === top && location.protocol === 'about:' && document.body?.childElementCount > 0;
  if (stored > 0 || written || window.__zliAnnotate || window.__zliAnnotateMarks || holds(document)) return 'keep';
  if (scrollX || scrollY) scrolled.push({ path: [], x: scrollX, y: scrollY });
  return scrolled.slice(0, 50);
})()`;

/** Scrolls a page back as its content arrives, for up to two seconds or until someone scrolls or clicks. */
export function scrollBackScript(marks: readonly ScrollMark[]): string {
  return `(() => {
    const end = performance.now() + 2000;
    let stopped = false;
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) addEventListener(type, () => { stopped = true; }, { once: true, capture: true, passive: true });
    const step = () => {
      if (stopped) return;
      let waiting = false;
      for (const mark of ${JSON.stringify(marks)}) {
        const element = mark.path.length ? mark.path.reduce((node, index) => node?.children[index], document.documentElement) : document.scrollingElement;
        element?.scrollTo({ left: mark.x, top: mark.y, behavior: 'instant' });
        if (!element || Math.abs(element.scrollTop - mark.y) > 2) waiting = true;
      }
      if (waiting && performance.now() < end) setTimeout(step, 50);
    };
    step();
  })()`;
}
