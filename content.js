(() => {
  // Skip pages where a working copy is already running. A copy left over from
  // before an extension update has no runtime id, so it gets replaced.
  if (globalThis.pasIsRunning?.()) return;
  globalThis.pasIsRunning = () => Boolean(chrome.runtime?.id);

  const DEBOUNCE_DELAY = 2500; // Save 2.5s after typing stops
  const MAX_WAIT = 10 * 1000; // Save at least this often during non-stop typing

  // Unsaved text by storage key, so each field and page is saved separately
  const pending = new Map();

  // Helper function to sanitize URLs (remove volatile query parameters)
  function getCleanUrl() {
    const url = new URL(window.location.href);
    return url.origin + url.pathname; 
  }

  // Helper function to generate a unique ID for a specific text area
  function getUniqueInputId(element) {
    if (element.id) return element.id;
    if (element.name) return element.name;
    
    // Fallback: use its exact index relative to every editable field on the
    // page, combining textareas and contenteditable elements
    const editableFields = Array.from(
      document.querySelectorAll('textarea, [contenteditable]')
    );
    return 'input_index_' + editableFields.indexOf(element);
  }

  // Helper function to extract the current text from an editable target
  function getTargetText(target) {
    // Textareas store their content in the value property
    if (target.tagName.toLowerCase() === 'textarea') {
      return target.value;
    }

    // Contenteditable elements store their content in innerText. When the
    // target only inherits editability, read from the editable host element.
    const editableRoot = target.closest('[contenteditable]') || target;
    return editableRoot.innerText;
  }

  // background.js writes the draft, so it is still saved if this page closes.
  function flush(key) {
    const entry = pending.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(key);
    if (!chrome.runtime?.id) return; // Extension was updated or removed
    chrome.runtime.sendMessage({ type: 'save-draft', key, draft: entry.draft }).catch(() => {});
  }

  document.addEventListener('input', (event) => {
    const target = event.target;

    // Only target text areas or contenteditable elements (attribute set to
    // true, or inherited from an ancestor)
    const isTextarea = target.tagName.toLowerCase() === 'textarea';
    const isContentEditable = target.isContentEditable === true;
    if (!isTextarea && !isContentEditable) return;

    // Read the page and text now: single-page apps can change both before the
    // timer fires.
    const key = `${getCleanUrl()}|${getUniqueInputId(target)}`;
    const now = Date.now();
    const previous = pending.get(key);
    clearTimeout(previous?.timer);
    const firstChangeAt = previous?.firstChangeAt ?? now;
    const delay = Math.max(0, Math.min(DEBOUNCE_DELAY, firstChangeAt + MAX_WAIT - now));
    pending.set(key, {
      firstChangeAt,
      draft: { text: getTargetText(target), timestamp: now },
      timer: setTimeout(() => flush(key), delay)
    });
  });

  // Reloading, leaving or closing the page saves whatever is still waiting.
  window.addEventListener('pagehide', () => [...pending.keys()].forEach(flush));
})();
