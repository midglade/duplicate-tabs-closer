"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadBackground } = require("./fakeBrowser");

const ROOT = path.join(__dirname, "..");

test("handleMessage awaits ensureInitialized before dispatching and returns true", async () => {
    let releaseInit;
    const initDone = new Promise(resolve => { releaseInit = resolve; });
    const calls = [];
    const listeners = [];
    const ctx = vm.createContext({
        Promise,
        Set,
        Object,
        chrome: {
            runtime: {
                id: "dtc",
                getURL: p => `chrome-extension://dtc/${p}`,
                onMessage: { addListener: fn => listeners.push(fn) },
                onMessageExternal: { addListener: () => null },
                sendMessage: () => Promise.resolve()
            }
        },
        ensureInitialized: () => initDone,
        defaultOptions: { scope: { value: "C" } },
        monitoringPaused: false,
        markTabEdited: id => calls.push(["markTabEdited", id]),
        getMonitorPauseState: () => {
            calls.push(["getMonitorPauseState"]);
            return { paused: false, pausedUntil: null };
        },
        closeDuplicateTabs: (w, s) => calls.push(["closeDuplicateTabs", w, s]),
        requestDuplicateTabsFromPanel: w => calls.push(["requestDuplicateTabsFromPanel", w])
    });
    vm.runInContext(fs.readFileSync(path.join(ROOT, "messageListener.js"), "utf8"), ctx);
    const handler = listeners[0];
    const extSender = { id: "dtc", url: "chrome-extension://dtc/popup/popup.html" };

    const responses = [];
    handler({ action: "tabEdited" }, { id: "dtc", url: "https://example.com/", tab: { id: 9 } }, () => null);
    assert.equal(handler({ action: "getMonitorPauseState" }, extSender, r => responses.push(r)), true);
    assert.equal(handler({ action: "closeDuplicateTabs", data: { windowId: 1, skipWhitelisted: true } }, extSender, () => null), true);

    await new Promise(r => setImmediate(r));
    assert.deepEqual(calls, [], "must not dispatch before ensureInitialized resolves");

    releaseInit();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(calls, [
        ["markTabEdited", 9],
        ["getMonitorPauseState"],
        ["closeDuplicateTabs", 1, true]
    ]);
    assert.deepEqual(responses, [{ paused: false, pausedUntil: null }]);
});

test("setStoredOptions batches multiple option updates in a single storage write", async () => {
    const env = loadBackground([]);
    for (const [k, v] of Object.entries(env.api.defaultOptions)) env.state.localStorage[k] = { value: v.value };
    const sender = { id: "dtc", url: "chrome-extension://dtc/popup/popup.html" };
    const beforeWrites = env.state.localWrites;

    await new Promise(resolve => {
        env.state.listeners.onMessage[0]({
            action: "setStoredOptions",
            data: { options: { ignore3w: true, caseInsensitive: true, ignoreHashPart: true } }
        }, sender, resolve);
    });

    assert.equal(env.state.localWrites - beforeWrites, 1, "should write once instead of once per option");
    assert.equal(env.state.localStorage.ignore3w.value, true);
    assert.equal(env.state.localStorage.caseInsensitive.value, true);
    assert.equal(env.state.localStorage.ignoreHashPart.value, true);
    assert.equal(env.api.options.ignore3w, true);
    assert.equal(env.api.options.caseInsensitive, true);
    assert.equal(env.api.options.ignoreHashPart, true);
});

test("urlUtils handles malformed URLs without throwing", () => {
    const env = loadBackground([]);
    env.api.options.ignorePathPart = true;
    env.api.options.urlRules = [{ type: "hostname", regex: /example/, normalized: "x" }];
    for (const bad of ["http://[::1", "https://example.com:notaport/a", "http://"]) {
        assert.doesNotThrow(() => env.api.getMatchingURL(bad));
        assert.doesNotThrow(() => env.api.getMatchPatternURL(bad));
    }
    env.api.options.urlRules = [];
    for (const bad of ["http://[::1", "https://example.com:notaport/a"]) {
        assert.equal(env.api.getMatchPatternURL(bad), null);
    }
});

test("updateBadgesValue does not fan out openPopup across multiple windows", async () => {
    let openPopupCalls = 0;
    const sessionSets = [];
    const ctx = vm.createContext({
        Promise,
        Set,
        chrome: {
            action: {
                setIcon: () => null,
                openPopup: () => {
                    openPopupCalls += 1;
                    return Promise.resolve();
                }
            },
            storage: {
                session: {
                    set: v => {
                        sessionSets.push(v);
                        return Promise.resolve();
                    },
                    remove: () => Promise.resolve()
                }
            }
        },
        monitoringPaused: false,
        environment: { isFirefox: false, isChrome: true },
        options: {
            searchInAllWindows: true,
            openPopupOnDuplicateDetected: true,
            hideWhitelistedTabs: false,
            showBadgeIfNoDuplicateTabs: true,
            badgeColorDuplicateTabs: "#f00",
            badgeColorNoDuplicateTabs: "#00f"
        },
        tabsInfo: {
            counts: new Map([[1, 0], [2, 0], [3, 0]]),
            hasNbDuplicateTabs(w) { return this.counts.has(w); },
            getNbDuplicateTabs(w) { return this.counts.get(w); },
            setNbDuplicateTabs(w, n) { this.counts.set(w, n); }
        },
        getWindows: async () => [{ id: 1, focused: false }, { id: 2, focused: true }, { id: 3, focused: false }],
        getTabs: async () => [{ id: 10, windowId: 1 }, { id: 20, windowId: 2 }, { id: 30, windowId: 3 }],
        setTabBadgeText: () => null,
        setTabBadgeBackgroundColor: () => null,
        wait: () => new Promise(() => null)
    });
    vm.runInContext(`${fs.readFileSync(path.join(ROOT, "badge.js"), "utf8")}\nglobalThis.updateBadgesValue = updateBadgesValue;`, ctx);
    const groups = new Map([["https://example.com", new Set([{ id: 10, url: "https://example.com" }, { id: 20, url: "https://example.com" }])]]);
    await ctx.updateBadgesValue(groups, 2, 20);
    await new Promise(r => setImmediate(r));
    assert.equal(openPopupCalls, 1, "openPopup must only fire once, not once per window");
    assert.equal(sessionSets.length, 1);
    assert.equal(sessionSets[0].autoOpenedTabId, 20);
});
