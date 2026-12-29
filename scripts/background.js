/* global browser, libBackground, libHeader, libMimeStrip, messenger, messageHeader */

"use strict";

const notificationSound = new Audio("sounds/notification.mp3");
notificationSound.volume = 0.3;

/*
 * Messages displayed in tabs. A message is sent to Rspamd only, while it is displayed in the tab: the replies
 * of the server are shown in the notification area of its header.
 */
const displayedMessages = new Map();

/*
 * Whether the message is open in the tab: it is displayed there and selected alone. The selection is read from
 * Thunderbird every time, as not every change of it is reported to the add-on (e.g. a collapsed thread). The
 * message can be replaced in the tab meanwhile: whether it is displayed is checked once more after the reading.
 * A message tab or window shows one message and has no selection.
 */
async function isOpenMessage(tab, message) {
    if (displayedMessages.get(tab.id) !== message.id) return false;
    return (await isSelectedAlone(tab, message)) && displayedMessages.get(tab.id) === message.id;
}

/*
 * Whether the message is selected alone in the tab. The selection is read asynchronously: its list can be outdated,
 * when it is returned, so whether the message is displayed is checked once more after the reading by the callers
 * (isOpenMessage, withTab).
 */
async function isSelectedAlone(tab, message) {
    if (!tab.mailTab) return true;

    // A list, which cannot be read, means that nothing is selected in the tab any more
    const messageList = await browser.mailTabs.getSelectedMessages(tab.id).catch(() => null);

    // A list of several pages is not a selection of one message, whatever its first page is
    return messageList?.id === null && messageList.messages.length === 1 && messageList.messages[0].id === message.id;
}

function disableSymGroupingMenuitem(group) {
    browser.menus.update("rspamdSpamnessSymbolPopupGroup", {enabled: !group});
    browser.menus.update("rspamdSpamnessSymbolPopupUngroup", {enabled: group});
}
function disableSymOrderMenuitem(order) {
    browser.menus.update("rspamdSpamnessSymbolPopupSortByName", {enabled: (order !== "name")});
    browser.menus.update("rspamdSpamnessSymbolPopupSortByScore", {enabled: (order !== "score")});
}
function groupSymbols(group) {
    disableSymGroupingMenuitem(group);
    browser.popup.disableSymGroupingMenuitem(group);
    browser.storage.local.set({"headers-group_symbols": group});
    messageHeader.updateHeaders();
}
function sortSymbols(order) {
    disableSymOrderMenuitem(order);
    browser.popup.disableSymOrderMenuitem(order);
    browser.storage.local.set({"headers-symbols_order": order});
    messageHeader.updateHeaders();
}

/*
 * Hides the spinner of a request in the header of the tab. The header stays the same, when another message is
 * displayed in the tab: the spinner is hidden there at once then, not only at the end of the request.
 */
function hideSpinner(tab) {
    browser.spamHeaders
        .setHeaderValue(tab.windowId, tab.index, "in-progress-spinner", "classListAdd", "spinner-hidden");
}

async function sendMessageToRspamd(message, buttonId, tab, action) {
    const localStorage = await browser.storage.local.get([
        "bayes-stripNonTextBodies",
        "fuzzyFlagHam",
        "fuzzyWeightHam",
        "fuzzyFlagSpam",
        "fuzzyWeightSpam",
        "serverPassword",
        "serverBaseUrl"
    ]);

    if (!localStorage.serverBaseUrl) {
        libBackground.displayNotification(
            "spamnessOptions.serverBaseUrl.label",
            browser.i18n.getMessage("spamness.alertText.pleaseConfigure")
        );
        return;
    }

    const hamSpam = (buttonId === "rspamdSpamnessButtonHam") ? "Ham" : "Spam";
    const trainedAs = browser.i18n.getMessage("spamness.alertText.trainedAs") + hamSpam;
    const headers = new Headers();

    if (action === "fuzzy") {
        const flag = localStorage[`fuzzyFlag${hamSpam}`];
        if (!flag) {
            libBackground.displayNotification(
                "spamness.alertText.trainingAborted",
                browser.i18n.getMessage("spamness.alertText.missingFlagFor") + hamSpam + "."
            );
            // Abort training
            return;
        }
        headers.append("Flag", flag);

        const weight = localStorage[`fuzzyWeight${hamSpam}`];
        if (weight) headers.append("Weight", weight);
    }

    if (localStorage.serverPassword) headers.append("Password", localStorage.serverPassword);

    function parseSymbols(symbols) {
        const regexp = action === "bayes" ? /BAYES_/ : /(BAYES_|FUZZY_)/;
        return Object.keys(symbols)
            .filter((s) => regexp.test(s))
            .sort()
            .map((k) => {
                const s = symbols[k];
                return action === "bayes"
                    ? `${s.score.toFixed(2)} [${s.score < 0 ? "-" : ""}${s.options[0]}]`
                    : `${s.name} (${s.score.toFixed(2)}) [${s.options[0]}]`;
            })
            .join("; ") || "∅";
    }

    async function handleResponse(response) {
        try {
            const {symbols} = await response.json();
            return [null, parseSymbols(symbols), "info"];
        } catch (error) {
            return ["spamness.alertText.failedToParseResponse", `${error.name}: ${error.message}`, "error"];
        }
    }

    const endpoint = {
        bayes: "/learn" + hamSpam.toLowerCase(),
        check: "/checkv2",
        fuzzy: "/fuzzyadd"
    };
    const file = await browser.messages.getRaw(message.id);
    let messageBody = file;
    if (action === "bayes" && localStorage["bayes-stripNonTextBodies"]) {
        const rawText = typeof file === "string" ? file : await file.text();
        messageBody = libMimeStrip.stripNonTextBodies(rawText);
    }

    /*
     * Runs the function for the tab of the message, read anew: it can be moved or closed meanwhile. The tab is read
     * after the selection, right before the function: its position can change during the reading. Whether the
     * message is displayed is checked last, when nothing is awaited any more. Returns false, if the function was
     * not run, and what it returned otherwise (true, if it returned nothing).
     */
    async function withTab(write, onlyIfOpen = true) {
        if (onlyIfOpen && !(await isSelectedAlone(tab, message))) return false;
        const currentTab = await browser.tabs.get(tab.id).catch(() => null);
        if (!currentTab || (onlyIfOpen && displayedMessages.get(tab.id) !== message.id)) return false;

        return write(currentTab) ?? true;
    }

    /*
     * Shows a reply of Rspamd in the notification area: only there, and only while the message is open in the
     * tab. The experiment checks, whether the message is displayed there, at the very moment of writing: the
     * add-on learns of another message displayed in the tab only after a pause. The sound follows a written reply.
     * The tab is passed by its id: the experiment finds it, wherever it is moved to meanwhile.
     */
    async function showReply(string = "", logLevel = "warn") {
        if (!(await isOpenMessage(tab, message))) return;

        const written = await browser.spamHeaders
            .showNotification(tab.id, message.id, string, logLevel).catch(() => false);
        if (written && string) notificationSound.play();
    }

    async function sendRequestToRspamd(endpointType) {
        async function displayResponseNotification(response) {
            if (response.status === 200) {
                if (action === "check") {
                    const [messageName, string, logLevel] = await handleResponse(response);
                    if (logLevel === "info") {
                        await showReply(string, logLevel);
                    } else {
                        libBackground.displayNotification(messageName, string, logLevel);
                    }
                } else if (action === "fuzzy") {
                    await showReply("Fuzzy: " + trainedAs, "info");
                }
            } else if (action !== "bayes") {
                await showReply(await libBackground.describeResponse(response), "log");
            }
        }

        const shown = await withTab(({windowId, index}) => {
            browser.spamHeaders.setHeaderHidden(windowId, index, "expandedRspamdSpamnessRow", false);
            browser.spamHeaders
                .setHeaderValue(windowId, index, "in-progress-spinner", "classListRemove", "spinner-hidden");
        });

        const serverUrl = libBackground.buildUrl(localStorage.serverBaseUrl, endpoint[endpointType]);
        try {
            const response = await fetch(serverUrl, {
                body: messageBody,
                headers: headers,
                method: "POST",
            });

            // Every reply of the server goes to the notification area, not to a system notification
            await displayResponseNotification(response);

            return response;
        } catch (error) {
            await showReply();
            libBackground.displayNotification("spamness.alertText.failedToSendRequestToRspamd", error.message);
            return null;
        } finally {
            // The header of the tab is the same with another message: the spinner is hidden in it anyway
            if (shown) await withTab(hideSpinner, false);
        }
    }

    await showReply();

    if (action === "bayes") {
        const bayesRequestSequence = ["check", "bayes", "check"];
        let msg = "Bayes: ";

        for (const [index, endpointType] of bayesRequestSequence.entries()) {
            // The scan after the training only shows its result: it is not needed, if the message is not open
            // eslint-disable-next-line no-await-in-loop
            if (index === bayesRequestSequence.length - 1 && !(await isOpenMessage(tab, message))) break;

            // eslint-disable-next-line no-await-in-loop
            const response = await sendRequestToRspamd(endpointType);
            if (!response) break;
            if (response.status === 200) {
                if (endpointType === "bayes") {
                    msg += trainedAs + " 🡆 ";
                } else {
                    // eslint-disable-next-line no-await-in-loop
                    msg += (await handleResponse(response))[1] + (index < bayesRequestSequence.length - 1 ? " 🡆 " : "");
                }
                // eslint-disable-next-line no-await-in-loop
                await showReply(msg, "info");
            } else {
                // eslint-disable-next-line no-await-in-loop
                msg += await libBackground.describeResponse(response);
                // eslint-disable-next-line no-await-in-loop
                await showReply(msg, "log");
                break;
            }
        }
    } else {
        await sendRequestToRspamd(action);
    }
}

async function moveMessage(buttonId, windowId, tabIndex, selectedAction, contextMessages) {
    // An exception has no place in the notification area of a message, so it is a system notification
    try {
        await performTrainingAction(buttonId, windowId, tabIndex, selectedAction, contextMessages);
    } catch (error) {
        libBackground.error(error);
        libBackground.displayNotification(
            "spamness.alertText.failedToProcessMessage",
            error.message
        );
    }
}

/*
 * The context menu of the message list acts on the message under the cursor, which may be not selected:
 * these messages are passed by the menus API, not selected with mailTabs.getSelectedMessages().
 */
function moveMessageFromContextMenu(buttonId, info) {
    return moveMessage(buttonId, "contextMenuPopup", null, null, info.selectedMessages);
}

// Moves or copies the message to a training folder, or sends it to Rspamd
async function performTrainingAction(buttonId, windowId, tabIndex, selectedAction, contextMessages) {
    // eslint-disable-next-line no-useless-assignment
    let ids = [];
    // eslint-disable-next-line no-useless-assignment
    let message = null;

    const tabs = await browser.tabs.query({active: true, currentWindow: true});

    // Defensive check (unlikely but safe)
    if (!tabs?.length) {
        libBackground.displayNotification("spamness.alertText.noActiveTab");
        return;
    }

    // The tab of the message
    let [tab] = tabs;

    // The context menu of the message list
    if (windowId === "contextMenuPopup") {
        const messageList = contextMessages ?? await browser.mailTabs.getSelectedMessages();
        if (!messageList.messages.length) return;
        ids = (await libBackground.getAllMessages(messageList)).map((msg) => msg.id);
        [message] = messageList.messages;

    // A training button: the message displayed in the tab or window of the button
    } else {
        const window = await browser.windows.get(windowId, {populate: true});
        tab = (window.type === "messageDisplay") ? window.tabs[tabIndex] : tabs[0];
        message = await browser.messageDisplay.getDisplayedMessage(tab.id);
        ids = [message.id];
    }

    async function getDefaultAction() {
        const [, buttonType] = buttonId.match(/^rspamdSpamnessButton(Ham|Spam)$/) || [];
        if (!buttonType) return "move";

        const key = `trainingButton${buttonType}-defaultAction`;
        const {[key]: defaultAction} = await browser.storage.local.get(key);

        return ["move", "copy", "bayes", "fuzzy", "check"].includes(defaultAction)
            ? defaultAction
            : "move";
    }

    const action = selectedAction ?? await getDefaultAction();

    if (["bayes", "fuzzy", "check"].includes(action)) {
        // Rspamd is sent the open message only: its notification area shows the replies of the server
        if (!(await isOpenMessage(tab, message))) {
            libBackground.displayNotification("spamness.alertText.openMessageOnly");
            return;
        }

        await sendMessageToRspamd(message, buttonId, tab, action);
        return;
    }

    const accountId = (message.external) ? null : message.folder?.accountId;
    const trainFolder = {
        rspamdSpamnessButtonHam: "TrainHam",
        rspamdSpamnessButtonSpam: "TrainSpam"
    };
    const {account, path} = await libBackground.getDestination(accountId, trainFolder[buttonId]);
    if (!account) {
        libBackground.displayNotification("spamness.alertText.destinationFolderAccountIsNotSet");
        return;
    }
    if (!path) {
        libBackground.displayNotification("spamness.alertText.destinationFolderLocationIsNotSet");
        return;
    }
    const folders = path.trim().replace(/(^\/|\/$)/g, "").split("/");
    const destination = folders.reduce((prev, curr, i, arr) => {
        const folder = (i) ? prev.subFolders : prev.folders;
        const subFolder =
            folder.find((f) => f.path.replace(/.*[/]/, "") === decodeURIComponent(curr) || f.name === curr);
        // Break loop by mutating iterated copy
        if (!subFolder) arr.splice(1);
        return subFolder;
    }, account);

    if (typeof destination === "undefined") {
        libBackground.displayNotification("spamness.alertText.destinationFolderNotFound");
        return;
    }

    if (action === "move" && message.external) {
        libBackground.displayNotification("spamness.alertText.moveNotPermittedForExternalMessages");
        return;
    }

    browser.messages[action](ids, destination).catch(function (error) {
        libBackground.error(error);
        if ((/^Unexpected error (copy|mov)ing messages: 2147500037$/).test(error.message)) {
            libBackground.displayNotification(
                "spamness.alertText.error_2147500037_workaround",
                error.message + "\n\n"
            );
        } else {
            libBackground.displayNotification(
                "spamness.alertText.failedToMoveOrCopyMessage",
                error.message + "\n\n"
            );
        }
    });
}

function addTrainButtonsToWindow(windowId, tabIndex) {
    browser.trainButtons.addButtonsToWindowById(windowId, tabIndex).then((targetIds) => {
        targetIds.forEach(function (targetId) {
            browser.trainButtons.onButtonCommand.addListener((selectedAction) => {
                moveMessage(targetId, windowId, tabIndex, selectedAction);
            }, targetId, windowId, tabIndex);
        });
    });
}

function initMessageHeader(justAddButtons) {
    browser.windows.getAll({populate: true, windowTypes: ["normal", "messageDisplay"]}).then((windows) => {
        const tabPromises = [];

        windows.forEach(function (window) {
            window.tabs
                .filter((tab) => (window.type === "normal" &&
                    (tab.mailTab || tab.type === "messageDisplay") ||
                    window.type === "messageDisplay"))
                .forEach((tab) => {
                    if (justAddButtons) {
                        tabPromises.push(Promise.resolve(addTrainButtonsToWindow(tab.windowId, tab.index)));
                    } else {
                        tabPromises.push(browser.messageDisplay.getDisplayedMessage(tab.id).then((message) => {
                            if (!message) return null;
                            displayedMessages.set(tab.id, message.id);
                            addControlsToWindow(tab.windowId, tab.index);
                            return browser.messages.getFull(message.id).then(async (messagepart) => {
                                if (messagepart?.headers) {
                                    await messageHeader.displayHeaders(false, tab, message, messagepart.headers);
                                }
                            });
                        }));
                    }
                });
        });

        // Process all tabs in parallel
        Promise.allSettled(tabPromises).then((results) => {
            const failures = results.filter((r) => r.status === "rejected");
            if (failures.length > 0) {
                libBackground.error(`Failed to initialize ${failures.length} of ${results.length} tabs`);
                failures.forEach((f) => libBackground.error(f.reason));
            }
        });
    });
}

browser.storage.local.get(libBackground.defaultOptions.keys).then((localStorage) => {
    const missing = {};
    for (const k in libBackground.defaultOptions) {
        if (!Object.prototype.hasOwnProperty.call(localStorage, k)) {
            missing[k] = libBackground.defaultOptions[k];
            localStorage[k] = libBackground.defaultOptions[k];
        }
    }
    if (Object.keys(missing).length > 0) browser.storage.local.set(missing);

    libBackground.syncHeaderPrefs(localStorage.header);

    browser.scoreColumn.setLocalStorage({
        "display-column": localStorage["display-column"],
        "display-columnImageOnlyForPositive": localStorage["display-columnImageOnlyForPositive"],
        "header": localStorage.header
    });
    browser.scoreColumn.init();

    disableSymGroupingMenuitem(localStorage["headers-group_symbols"]);
    disableSymOrderMenuitem(localStorage["headers-symbols_order"]);
});

browser.mailTabs.onSelectedMessagesChanged.addListener((tab, selectedMessages) => {
    const [selectedMessage] = selectedMessages.messages;

    // The displayed message was reselected alone (e.g. after column sorting)
    if (selectedMessages.messages.length === 1 && selectedMessage.id === displayedMessages.get(tab.id)) return;

    // The selected message is displayed, when it is loaded: until then the headers of the previous one are shown
    displayedMessages.delete(tab.id);
    if (!selectedMessage) return;

    // Hide headers until message is loaded
    ["expandedRspamdSpamnessRow", "expandedRspamdSpamnessRulesRow"].forEach(function (id) {
        browser.spamHeaders.setHeaderHidden(tab.windowId, tab.index, id, true);
    });
});

initMessageHeader();

browser.messageDisplay.onMessageDisplayed.addListener((tab, message) => {
    // A request can be still running for the message displayed before: its spinner is not shown in this header
    if (displayedMessages.get(tab.id) !== message.id) hideSpinner(tab);
    displayedMessages.set(tab.id, message.id);
    addControlsToWindow(tab.windowId, tab.index);

    browser.messages.getFull(message.id).then(async (messagepart) => {
        const {headers} = messagepart;
        if (headers) await messageHeader.displayHeaders(false, tab, message, headers);
    }).catch((e) => libBackground.error(e));
});

browser.tabs.onRemoved.addListener((tabId) => displayedMessages.delete(tabId));

browser.runtime.onMessage.addListener(function handleMessage(request, sender, sendResponse) {
    switch (request.method) {
        case "addTrainButtonsToNormalWindows":
            initMessageHeader(true);
            break;
        case "getRulesDialogContent":
            (function () {
                const re = /([\t ]+(?:(?:Symbol?: )?[^)\t ]+\)(?:\[[^\]]*\])?|Message-ID: [^ ]+?))/g;
                const content = libHeader.headerStr[0].replace(re, "\n$1");
                sendResponse({response: content});
            }());
            break;
        case "syncHeaderPrefs":
            libBackground.syncHeaderPrefs(request.data);
            break;
        default:
            libBackground.error("Unknown request: " + request);
    }
});

async function addControlsToWindow(windowId, tabIndex) {
    browser.spamHeaders.addHeadersToWindowById(windowId, tabIndex);
    const localStorage =
        await browser.storage.local.get(["trainingButtons-enabled", "headers-symbols_order", "headers-group_symbols"]);
    if (localStorage["trainingButtons-enabled"]) {
        addTrainButtonsToWindow(windowId, tabIndex);
    }

    browser.popup.addPopupToWindowById(
        windowId, tabIndex,
        localStorage["headers-symbols_order"], localStorage["headers-group_symbols"]
    ).then((success) => {
        if (!success) return;
        browser.popup.onSymbolPopupCommand.addListener(function (id) {
            switch (id) {
                case "copyMenuitem":
                    break;
                case "copyFuzzyHashMenuitem":
                    break;
                case "openFuzzyDelistMenuitem":
                    break;
                case "rspamdSpamnessSymbolPopupSortByName":
                    sortSymbols("name");
                    break;
                case "rspamdSpamnessSymbolPopupSortByScore":
                    sortSymbols("score");
                    break;
                case "rspamdSpamnessSymbolPopupGroup":
                    groupSymbols(true);
                    break;
                case "rspamdSpamnessSymbolPopupUngroup":
                    groupSymbols(false);
                    break;
                case "rspamdSpamnessSymbolTrainHam":
                    moveMessage("rspamdSpamnessButtonHam", windowId, tabIndex);
                    break;
                case "rspamdSpamnessSymbolTrainSpam":
                    moveMessage("rspamdSpamnessButtonSpam", windowId, tabIndex);
                    break;
                case "rspamdSpamnessSymbolPopupOpenRulesDialog":
                    libBackground.createPopupWindow("/content/rulesDialog.html", 200, 200);
                    break;
                case "rspamdSpamnessSymbolPopupOptions":
                    browser.runtime.openOptionsPage();
                    break;
                default:
                    libBackground.error("Unknown menuitem id: " + id);
            }
        });
    });
}

(function appendPopup() {
    function onCreated() {
        if (browser.runtime.lastError) libBackground.error(browser.runtime.lastError);
    }

    function appendMenuitem(id, label, command, icons) {
        browser.menus.create({
            contexts: ["message_list", "page"],
            icons: icons,
            id: id,
            onclick: command,
            title: messenger.i18n.getMessage(label)
        }, onCreated);
    }

    function menuseparator() {
        browser.menus.create({
            contexts: ["message_list", "page"],
            type: "separator"
        }, onCreated);
    }

    appendMenuitem(
        "rspamdSpamnessSymbolPopupSortByName",
        "spamness.popupSortByName.label",
        () => sortSymbols("name"),
        {16: "images/sort-name.svg"}
    );
    appendMenuitem(
        "rspamdSpamnessSymbolPopupSortByScore",
        "spamness.popupSortByScore.label",
        () => sortSymbols("score"),
        {16: "images/sort-score.svg"}
    );
    menuseparator();
    appendMenuitem(
        "rspamdSpamnessSymbolPopupGroup",
        "spamness.popupGroup.label",
        () => groupSymbols(true),
        {16: "images/group.svg"}
    );
    appendMenuitem(
        "rspamdSpamnessSymbolPopupUngroup",
        "spamness.popupUngroup.label",
        () => groupSymbols(false),
        {16: "images/ungroup.svg"}
    );
    menuseparator();
    appendMenuitem(
        "rspamdSpamnessSymbolTrainHam",
        "spamness.buttonTrainHam.label",
        (info) => moveMessageFromContextMenu("rspamdSpamnessButtonHam", info),
        {16: "images/arrow-down.svg"}
    );
    appendMenuitem(
        "rspamdSpamnessSymbolTrainSpam",
        "spamness.buttonTrainSpam.label",
        (info) => moveMessageFromContextMenu("rspamdSpamnessButtonSpam", info),
        {16: "images/arrow-up.svg"}
    );
    menuseparator();
    appendMenuitem(
        "open-rules",
        "spamness.popupRawExtendedHeader.label",
        () => libBackground.createPopupWindow("/content/rulesDialog.html", 200, 200),
        {16: "images/document.svg"}
    );
    menuseparator();

    /*
     * Note: Icon may not display when menu item overlaps taskbar due to Thunderbird bug
     * with lazy loading moz-extension:// resources for items positioned over taskbar.
     */
    appendMenuitem(
        "open-options",
        "spamnessOptions.title",
        () => browser.runtime.openOptionsPage(),
        {16: "images/settings.svg"}
    );
}());
