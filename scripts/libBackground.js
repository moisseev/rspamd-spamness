/* global browser, libCommon */

"use strict";

const libBackground = {
    defaultOptions: {
        "bayes-stripNonTextBodies": true,
        "defaultTrainingFolderAccount": "",
        "display-column": "both",
        "display-columnImageOnlyForPositive": false,
        "display-messageRules": true,
        "display-messageScore": true,
        "fuzzyFlagHam": null,
        "fuzzyFlagSpam": null,
        "fuzzyWeightHam": null,
        "fuzzyWeightSpam": null,
        "header": "",
        "headers-colorizeSymbols": true,
        "headers-group_symbols": true,
        "headers-show_n_lines": "3",
        "headers-symbols_order": "score",
        "serverBaseUrl": null,
        "serverPassword": null,
        "trainingButtonHam-defaultAction": "move",
        "trainingButtonSpam-defaultAction": "move",
        "trainingButtons-enabled": true
    }
};

libBackground.createPopupWindow = function (url, width = 480, height = 300) {
    const {messenger} = window.browser.extension.getBackgroundPage();
    messenger.windows.create({
        allowScriptsToClose: true,
        height: height,
        type: "popup",
        url: url,
        width: width
    });
};

libBackground.buildUrl = function (baseUrl, path) {
    const normalizedBase = baseUrl.replace(/\/+$/, "");
    return new URL(`${normalizedBase}${path}`);
};

/*
 * Text of a reply of Rspamd that is not a success: the status, the `error` field of the body or the
 * reason phrase, then the `hint` that tells what to do. Reads the body of the reply.
 */
libBackground.describeResponse = async function (response, label = "Status: ") {
    let body = null;

    try {
        body = await response.json();
    } catch {
        // No body (a refused learning on Rspamd before 4.3.5) or not JSON: the reason phrase is used
    }

    // Rspamd 4.3.5 replaces control characters in the reason phrase
    const text = String(body?.error || response.statusText).replace(/[\p{Cc}]/gu, " ");

    /*
     * The text is limited to 1024 characters, as the reason phrase by Rspamd 4.3.5. A long text starts with
     * a message ID usually, and the reason is at its end, which is kept too.
     */
    const shortText = (text.length <= 1024)
        ? text
        : `${text.slice(0, 511)}…${text.slice(-512)}`;

    // Whitespace does not break lines in the notification area, so the hint needs a visible separator
    return `${label}${response.status}\n${shortText}` + (body?.hint ? ` — ${body.hint}` : "");
};

libBackground.prepareNotificationDetails = function (messageName, string = "", logLevel = "warn") {
    const useStringOnly = !messageName || messageName.trim() === "";
    const translatedMessage = useStringOnly
        ? string
        : string + "\n\n" + browser.i18n.getMessage(messageName);

    const validLogLevels = ["log", "info", "warn", "error"];
    const logMethod = validLogLevels.includes(logLevel) ? logLevel : "warn";

    return {logMethod, translatedMessage};
};

libBackground.displayNotification = function (messageName, string = "", logLevel = "warn") {
    const {logMethod, translatedMessage} = libBackground.prepareNotificationDetails(messageName, string, logLevel);

    // eslint-disable-next-line no-console
    console[logMethod]("Rspamd-spamness:", translatedMessage);

    browser.notifications.create({
        iconUrl: browser.runtime.getURL("images/icon.svg"),
        message: translatedMessage,
        title: "Rspamd-spamness",
        type: "basic"
    });
};

/*
 * All messages of a list of messages. Thunderbird returns a list by pages of 100 messages: the next page is read
 * with messages.continueList(), and `id` of the list is null after the last one.
 */
libBackground.getAllMessages = async function (messageList) {
    const messages = [...messageList.messages];
    let page = messageList;

    while (page.id) {
        // eslint-disable-next-line no-await-in-loop
        page = await browser.messages.continueList(page.id);
        messages.push(...page.messages);
    }

    return messages;
};

libBackground.getDestination = async function (accountId, folder) {
    const accountKey = accountId + "-account" + folder;
    let folderKey = accountId + "-folder" + folder;
    let isDefault = false;
    const localStorage = await browser.storage.local.get([accountKey, "defaultTrainingFolderAccount"]);
    const account = localStorage[accountKey];
    const defaultTrainingFolderAccount = await browser.accounts.get(localStorage.defaultTrainingFolderAccount);

    // Use default folder if account preference doesn't exist
    if (!account) {
        folderKey = "folder" + folder;
        isDefault = true;
    }

    const path = (await browser.storage.local.get(folderKey))[folderKey];
    return {
        account: account
            ? await browser.accounts.get(account)
            : defaultTrainingFolderAccount,
        defaultTrainingFolderAccount: defaultTrainingFolderAccount,
        isDefault: isDefault,
        path: path ?? ""
    };
};

libBackground.syncHeaderPrefs = async function (prefVal) {

    /*
     * Add headers containing symbols to "mailnews.customHeaders" for support of Bayes and Fuzzy columns,
     * if symbols are managed separately from score headers.
     */
    const symbolHeaders = ["x-rspamd-report", "x-spam-result"];

    const customHeaders = await getHeadersPref("mailnews.customHeaders", /\s*:\s*/);
    const {header} = await browser.storage.local.get("header");
    const curUserHeaders = libCommon.getUserHeaders(header);
    const newUserHeaders = prefVal.toLowerCase().split(/, */);

    if (prefVal !== "") {
        const valid = newUserHeaders.every(function (h) {
            return isRFC5322HeaderName(h);
        });
        if (!valid) {
            showAlert("spamness.alertText.colonInHeaderName");
            return Promise.reject(new Error("Invalid character in header name."));
        }
    }

    const newHeaders = [...libCommon.scoreHeaders, ...symbolHeaders, ...newUserHeaders];
    setHeadersPref("mailnews.customHeaders", customHeaders, ": ", curUserHeaders, newHeaders);

    const setting = {header: newUserHeaders.join(", ")};
    await browser.storage.local.set(setting);
    browser.scoreColumn.setLocalStorage(setting);

    // flush to disk
    browser.scoreColumn.savePrefFile();
    return Promise.resolve();

    async function getHeadersPref(prefName, separator) {
        let chdrs = await browser.scoreColumn.getCharPref(prefName);
        chdrs = chdrs.trim();
        return (chdrs === "")
            ? []
            : chdrs.split(separator);
    }

    function isRFC5322HeaderName(str) {
        return (/^[\x21-\x39\x3B-\x7E]+$/).test(str);
    }

    function setHeadersPref(prefName, arr, separator, rmvHeaders, addHeaders) {
        const h = {
            add: addHeaders,
            rmv: rmvHeaders
        };
        let modified = null;
        if (typeof h.rmv === "string")
            h.rmv = [h.rmv];
        if (typeof h.add === "string")
            h.add = [h.add];

        h.rmv.forEach(function (hdr) {
            const i = arr.indexOf(hdr);
            if (i >= 0 && h.add.indexOf(hdr) === -1) {
                arr.splice(i, 1);
                modified = true;
            }
        });
        h.add.forEach(function (hdr) {
            // Skip empty strings
            if (!hdr) return;
            if (arr.indexOf(hdr) === -1) {
                arr.push(hdr);
                modified = true;
            }
        });
        if (modified) {
            const newPref = arr.join(separator);
            browser.scoreColumn.setCharPref(prefName, newPref);
        }
    }

    function showAlert(messageName) {
        window.alert(browser.i18n.getMessage(messageName));
        const prefEl = document.getElementById("headerNameForm");
        if (prefEl) prefEl.focus();
    }
};


libBackground.error = function (msg) {
    // eslint-disable-next-line no-console
    console.error(msg);
};
