"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadBackground } = require("./fakeBrowser");

const flush = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve));
};

// Two copies of the same page. With default options the older tab (id 1) is kept and the
// observed newer tab (id 2) is closed, so every test below starts from "2 gets closed".
const runAutoClose = async ({ tab1 = {}, tab2 = {}, edited = [], options = {} } = {}) => {
    const tabs = [
        { id: 1, url: "https://example.com/form", ...tab1 },
        { id: 2, url: "https://example.com/form", ...tab2 }
    ];
    const { api, state } = loadBackground(tabs, { onDuplicateTabDetected: "A", ...options });
    for (const id of edited) api.tabsInfo.setEditedTab(id);
    await api.searchForDuplicateTabsToClose({ ...state.tabs[1] });
    await flush();
    return state.removed;
};

test("baseline: the newer copy is closed", async () => {
    assert.deepEqual(await runAutoClose(), [2]);
});

test("a copy playing audio is kept by default", async () => {
    assert.deepEqual(await runAutoClose({ tab2: { audible: true } }), [1]);
});

test("audio protection can be turned off", async () => {
    assert.deepEqual(await runAutoClose({ tab2: { audible: true }, options: { keepAudibleTab: false } }), [2]);
});

test("when both copies play audio the normal rules decide", async () => {
    assert.deepEqual(await runAutoClose({ tab1: { audible: true }, tab2: { audible: true } }), [2]);
});

test("a pinned copy still wins over an audible one", async () => {
    assert.deepEqual(await runAutoClose({ tab1: { pinned: true }, tab2: { audible: true } }), [2]);
});

test("typed-input protection is off by default", async () => {
    assert.deepEqual(await runAutoClose({ edited: [2] }), [2]);
});

test("a copy with typed input is kept when the option is on", async () => {
    assert.deepEqual(await runAutoClose({ edited: [2], options: { keepEditedTab: true } }), [1]);
});

test("typed input wins over pinned and audible copies", async () => {
    const removed = await runAutoClose({ tab1: { pinned: true, audible: true }, edited: [2], options: { keepEditedTab: true } });
    assert.deepEqual(removed, [1]);
});

test("neither copy is closed when both hold typed input", async () => {
    assert.deepEqual(await runAutoClose({ edited: [1, 2], options: { keepEditedTab: true } }), []);
});

test("the edited flag is dropped when the tab is removed", () => {
    const { api } = loadBackground([{ id: 1, url: "https://example.com/" }]);
    api.tabsInfo.setEditedTab(1);
    assert.equal(api.tabsInfo.isEditedTab(1), true);
    api.tabsInfo.removeTab(1);
    assert.equal(api.tabsInfo.isEditedTab(1), false);
});

test("both permission and option orderings protect already-open tabs once", async () => {
    const origins = ["http://*/*", "https://*/*"];
    const source = fs.readFileSync(path.join(__dirname, "..", "tabProtection.js"), "utf8");

    for (const optionFirst of [true, false]) {
        let granted = false;
        let registered = [];
        const injected = [];
        const options = { keepEditedTab: false };
        const { syncEditGuard, onEditGuardPermissionsAdded } = vm.runInNewContext(
            `${source}\n;({ syncEditGuard, onEditGuardPermissionsAdded });`,
            {
                options,
                getTabs: () => Promise.resolve([{ id: 7 }, { id: 8, discarded: true }]),
                chrome: {
                    permissions: { contains: () => Promise.resolve(granted) },
                    scripting: {
                        getRegisteredContentScripts: () => Promise.resolve(registered),
                        registerContentScripts: scripts => {
                            registered = scripts;
                            return Promise.resolve();
                        },
                        executeScript: ({ target }) => {
                            injected.push(target.tabId);
                            return Promise.resolve();
                        }
                    }
                }
            }
        );

        const enableOption = async () => {
            options.keepEditedTab = true;
            await syncEditGuard();
        };
        const grantPermission = async () => {
            granted = true;
            onEditGuardPermissionsAdded({ origins });
            await syncEditGuard();
        };
        const [first, second] = optionFirst ? [enableOption, grantPermission] : [grantPermission, enableOption];
        await first();
        assert.deepEqual(injected, [], "both the option and permission are required");
        await second();
        await syncEditGuard();
        assert.equal(registered.length, 1);
        assert.deepEqual(injected, [7], optionFirst ? "option saved first" : "permission granted first");
    }
});

// messageListener.js on its own, with the background functions it calls replaced by spies.
const loadMessageListener = () => {
    const calls = [];
    const listeners = [];
    const spy = name => (...args) => {
        calls.push([name, ...args]);
        return Promise.resolve();
    };
    const context = vm.createContext({
        console,
        chrome: {
            runtime: {
                id: "dtc",
                getURL: p => `chrome-extension://dtc/${p}`,
                sendMessage: () => Promise.resolve(),
                onMessage: { addListener: fn => listeners.push(fn) }
            }
        },
        defaultOptions: { keepEditedTab: { value: false } },
        monitoringPaused: false,
        markTabEdited: spy("markTabEdited"),
        setStoredOption: spy("setStoredOption"),
        closeDuplicateTabs: spy("closeDuplicateTabs"),
        toggleMonitorPause: spy("toggleMonitorPause"),
        getStoredOptions: spy("getStoredOptions"),
        refreshGlobalDuplicateTabsInfo: spy("refreshGlobalDuplicateTabsInfo"),
        requestDuplicateTabsFromPanel: spy("requestDuplicateTabsFromPanel")
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "messageListener.js"), "utf8"), context);
    const send = (message, sender) => listeners[0](message, sender, () => null);
    return { calls, send };
};

const contentScriptSender = { id: "dtc", url: "https://example.com/form", tab: { id: 7 } };

const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve));

test("a content script can report typed input for its own tab", async () => {
    const { calls, send } = loadMessageListener();
    send({ action: "tabEdited" }, contentScriptSender);
    await flushMicrotasks();
    assert.deepEqual(calls, [["markTabEdited", 7]]);
});

test("a content script cannot change settings or close tabs", async () => {
    const { calls, send } = loadMessageListener();
    send({ action: "setStoredOption", data: { name: "keepEditedTab", value: true } }, contentScriptSender);
    send({ action: "closeDuplicateTabs", data: { windowId: 1 } }, contentScriptSender);
    send({ action: "toggleMonitorPause" }, contentScriptSender);
    await flushMicrotasks();
    assert.deepEqual(calls, []);
});

test("extension pages, including the options page in a tab, keep full access", async () => {
    const { calls, send } = loadMessageListener();
    send({ action: "closeDuplicateTabs", data: { windowId: 1 } }, { id: "dtc", url: "chrome-extension://dtc/popup/popup.html" });
    send({ action: "toggleMonitorPause" }, { id: "dtc", url: "chrome-extension://dtc/optionPage/optionPage.html", tab: { id: 3 } });
    await flushMicrotasks();
    assert.deepEqual(calls.map(c => c[0]), ["closeDuplicateTabs", "toggleMonitorPause"]);
});