"use strict";

// Content scripts run inside web pages, so a compromised page process could forge their
// messages. They may only report typed input; every other action needs an extension page.
const isFromWebPage = (sender) => Boolean(sender && sender.tab) &&
    !(sender.url || "").startsWith(chrome.runtime.getURL(""));

const _readyForMessage = () => (typeof ensureInitialized === "function" ? ensureInitialized() : Promise.resolve());

const _HANDLED_ACTIONS = new Set([
    "setStoredOption",
    "setStoredOptions",
    "getStoredOptions",
    "getDuplicateTabs",
    "closeDuplicateTabs",
    "toggleMonitorPause",
    "pauseMonitoring",
    "resumeMonitoring",
    "getMonitorPauseState"
]);

const handleMessage = (message, sender, response) => {
    if (!message || !message.action) return;
    if (message.action === "tabEdited") {
        if (sender && sender.tab && sender.id === chrome.runtime.id) {
            _readyForMessage().then(() => markTabEdited(sender.tab.id)).catch(() => {
                // ignore
            });
        }
        return;
    }
    if (isFromWebPage(sender)) return;
    if (!_HANDLED_ACTIONS.has(message.action)) return;
    _readyForMessage().then(async () => {
        switch (message.action) {
            case "setStoredOption": {
                if (!message.data || !(message.data.name in defaultOptions)) return response({});
                await setStoredOption(message.data.name, message.data.value, message.data.refresh);
                return response({});
            }
            case "setStoredOptions": {
                if (!message.data || typeof message.data.options !== "object" || message.data.options === null) return response({});
                const opts = Object.entries(message.data.options).filter(([name]) => name in defaultOptions);
                if (!opts.length) return response({});
                await setStoredOptions(opts, true);
                return response({});
            }
            case "getStoredOptions": {
                const storedOptions = await getStoredOptions();
                return response({ data: storedOptions });
            }
            case "getDuplicateTabs": {
                if (!message.data) return response({});
                if (monitoringPaused) {
                    chrome.runtime.sendMessage({ action: "updateDuplicateTabsTable", data: { duplicateTabs: null } }).catch(() => {
                        // ignore: panel may not be open
                    });
                } else {
                    requestDuplicateTabsFromPanel(message.data.windowId);
                }
                return response({});
            }
            case "closeDuplicateTabs": {
                if (!message.data) return response({});
                closeDuplicateTabs(message.data.windowId, message.data.skipWhitelisted);
                return response({});
            }
            case "toggleMonitorPause": {
                await toggleMonitorPause();
                return response(getMonitorPauseState());
            }
            case "pauseMonitoring": {
                // data.minutes: 15 or 60 for a timed pause, null to pause until the browser restarts.
                const minutes = message.data && typeof message.data.minutes === "number" ? message.data.minutes : null;
                await pauseMonitoring(minutes);
                return response(getMonitorPauseState());
            }
            case "resumeMonitoring": {
                await resumeMonitoring();
                return response(getMonitorPauseState());
            }
            case "getMonitorPauseState": {
                return response(getMonitorPauseState());
            }
        }
    }).catch(() => response({}));
    return true;
};

// Extension IDs allowed to control this extension through runtime.sendMessage.
// When the manifest has no externally_connectable key, Chrome and Firefox let EVERY
// installed extension message this one, so this list is the only gate. Keep it empty
// in published builds; to run the dtc-test companion, add its ID here locally.
const TRUSTED_EXTERNAL_SENDER_IDS = [];

const isTrustedExternalSender = (sender) => Boolean(sender && sender.id) && TRUSTED_EXTERNAL_SENDER_IDS.includes(sender.id);

const handleExternalMessage = (message, sender, response) => {
    if (!isTrustedExternalSender(sender)) return false;
    return handleMessage(message, sender, response);
};

chrome.runtime.onMessage.addListener(handleMessage);
if (chrome.runtime.onMessageExternal) {
    chrome.runtime.onMessageExternal.addListener(handleExternalMessage);
}