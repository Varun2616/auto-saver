// background.js
// Garbage collector, keyboard shortcut and content-script registration for the
// sites the user has switched on in the popup.

const CONTENT_SCRIPT_ID = 'auto-saver';
const GC_ALARM_NAME = 'draft-garbage-collector';
const GC_INTERVAL_MINUTES = 60; // Run the GC once per hour
const MAX_DRAFT_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours
const MAX_HISTORY_ITEMS = 5; // Cap the rolling history per input
const MIN_TEXT_LENGTH_DIFF = 5; // Minimum character change to record a small edit
const MIN_SAVE_INTERVAL_MS = 30 * 1000; // Minimum time between snapshots for small edits

// Garbage collector: purges expired drafts. Entries are rolling history
// stacks (arrays of { text, timestamp } objects), so each draft inside an
// array is inspected individually. Legacy single-draft entries are also
// handled.
function garbageCollect() {
  chrome.storage.local.get(null, (items) => {
    const now = Date.now();
    const keysToRemove = [];
    const updates = {};

    for (const [key, entry] of Object.entries(items)) {
      if (Array.isArray(entry)) {
        // Keep drafts that are still fresh (or undated); drop the stale ones
        const freshDrafts = entry.filter((draft) => {
          if (!draft || typeof draft.timestamp !== 'number') return true;
          return now - draft.timestamp <= MAX_DRAFT_AGE_MS;
        });

        if (freshDrafts.length === 0) {
          // Nothing recent left: remove the storage key entirely
          keysToRemove.push(key);
        } else if (freshDrafts.length !== entry.length) {
          // Some drafts expired: save the trimmed array back
          updates[key] = freshDrafts;
        }
      } else if (entry && typeof entry.timestamp === 'number' && now - entry.timestamp > MAX_DRAFT_AGE_MS) {
        // Legacy single-draft entry that has expired
        keysToRemove.push(key);
      }
    }

    if (Object.keys(updates).length > 0) {
      chrome.storage.local.set(updates, () => {
        console.log(`Garbage collector trimmed ${Object.keys(updates).length} draft history(ies).`);
      });
    }

    if (keysToRemove.length > 0) {
      chrome.storage.local.remove(keysToRemove, () => {
        console.log(`Garbage collector removed ${keysToRemove.length} expired draft(s).`);
      });
    }
  });
}

// Register the periodic alarm so the GC runs on a schedule.
function createGcAlarm() {
  chrome.alarms.create(GC_ALARM_NAME, { periodInMinutes: GC_INTERVAL_MINUTES });
}

// Register content.js for exactly the sites the user has switched on, so it
// loads again after every reload or navigation. The granted host permissions
// are the only record of which sites are on.
async function syncContentScript() {
  const { origins = [] } = await chrome.permissions.getAll();
  const registered = await chrome.scripting.getRegisteredContentScripts();
  if (registered.length > 0) {
    await chrome.scripting.unregisterContentScripts();
  }
  if (origins.length > 0) {
    await chrome.scripting.registerContentScripts([
      { id: CONTENT_SCRIPT_ID, js: ['content.js'], matches: origins, runAt: 'document_idle' }
    ]);
  }
}

// Run syncs one at a time so quick on/off clicks cannot overlap.
let syncQueue = Promise.resolve();
function queueSync() {
  syncQueue = syncQueue
    .then(syncContentScript)
    .catch((err) => console.error('Content script sync failed:', err));
  return syncQueue;
}

// Start saving in pages of these sites that are already open. content.js skips
// pages where it is already running.
async function injectOpenTabs(origins) {
  if (origins.length === 0) return;
  const tabs = await chrome.tabs.query({ url: origins });
  await Promise.all(tabs.map((tab) =>
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
      .catch((err) => console.warn('Could not start saving in an open tab:', err.message))
  ));
}

chrome.permissions.onAdded.addListener((added) => {
  queueSync();
  injectOpenTabs(added.origins || []);
});
chrome.permissions.onRemoved.addListener(queueSync);

// Add a draft to its input's rolling history. Pages that were open when their
// site was switched off can still send text, so check the permission here.
async function saveDraft({ key, draft }, origin) {
  if (!await chrome.permissions.contains({ origins: [`${origin}/*`] })) return;

  const stored = (await chrome.storage.local.get(key))[key];
  const history = Array.isArray(stored) ? stored : [];
  const latest = history[0];
  if (latest) {
    if (latest.text === draft.text) return;
    // Ignore tiny edits made shortly after the last snapshot, so they don't
    // push useful drafts out of the history.
    const lengthDiff = Math.abs(draft.text.length - latest.text.length);
    if (lengthDiff < MIN_TEXT_LENGTH_DIFF && draft.timestamp - latest.timestamp < MIN_SAVE_INTERVAL_MS) return;
  }
  await chrome.storage.local.set({ [key]: [draft, ...history].slice(0, MAX_HISTORY_ITEMS) });
}

// Save one draft at a time so two saves cannot overwrite each other.
let saveQueue = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'save-draft' || !sender.origin) return;
  saveQueue = saveQueue
    .then(() => saveDraft(message, sender.origin))
    .catch((err) => console.error('Draft save failed:', err));
});

// On install/update and browser startup: ensure the GC alarm exists and the
// registered script matches the granted sites (Chrome drops it on update).
async function initialize() {
  createGcAlarm();
  await queueSync();
  const { origins = [] } = await chrome.permissions.getAll();
  await injectOpenTabs(origins);
}
chrome.runtime.onInstalled.addListener(initialize);
chrome.runtime.onStartup.addListener(initialize);

// Trigger the garbage collector whenever the alarm fires.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === GC_ALARM_NAME) {
    garbageCollect();
  }
});

// Keyboard shortcut (Alt+Shift+S) opens the extension popup.
chrome.commands.onCommand.addListener((command) => {
  if (command === 'open_popup') {
    chrome.action.openPopup();
  }
});
