const TEXT = {
    ja: {
        lead: "ページの画像を確認して、選んで、まとめて保存するSafari機能拡張です。",
        iosEnable: "「設定」のSafari →「機能拡張」で ImageCrate をオンにします（iOS 18以降はSafariが「アプリ」の中にあります）。",
        iosOpen: "Safariで画像のあるページを開き、アドレスバーの機能拡張メニューから ImageCrate を選びます。",
        save: "保存したい画像を選び、保存ボタンを押します。",
        macUnknown: "ImageCrate はSafariの設定でオンにできます。",
        macOn: "機能拡張は現在オンです。",
        macOff: "機能拡張は現在オフです。",
        macEnable: "Safariの設定 →「機能拡張」で ImageCrate をオンにします。",
        macOpen: "画像のあるページを開き、ツールバーの ImageCrate ボタンを押します。",
        openSettings: "終了してSafariの設定を開く",
        privacyPolicy: "プライバシーポリシー",
    },
    en: {
        lead: "A Safari extension to review, select and save the images on a page.",
        iosEnable: "In Settings, go to Safari → Extensions and turn on ImageCrate (on iOS 18 or later, Safari is under Apps).",
        iosOpen: "Open a page with images in Safari and choose ImageCrate from the extensions menu in the address bar.",
        save: "Select the images you want and tap or click the save button.",
        macUnknown: "You can turn on ImageCrate in Safari Settings.",
        macOn: "The extension is currently on.",
        macOff: "The extension is currently off.",
        macEnable: "In Safari Settings → Extensions, turn on ImageCrate.",
        macOpen: "Open a page with images and click the ImageCrate toolbar button.",
        openSettings: "Quit and Open Safari Settings…",
        privacyPolicy: "Privacy Policy",
    },
};

function localize(language) {
    const lang = String(language).toLowerCase().startsWith("ja") ? "ja" : "en";
    document.documentElement.lang = lang;
    for (const element of document.querySelectorAll("[data-text]")) {
        element.textContent = TEXT[lang][element.dataset.text];
    }
}

function show(platform, enabled, language) {
    if (language) {
        localize(language);
    }

    document.body.classList.add(`platform-${platform}`);

    if (typeof enabled === "boolean") {
        document.body.classList.toggle(`state-on`, enabled);
        document.body.classList.toggle(`state-off`, !enabled);
    } else {
        document.body.classList.remove(`state-on`);
        document.body.classList.remove(`state-off`);
    }
}

function openPreferences() {
    webkit.messageHandlers.controller.postMessage("open-preferences");
}

function openPrivacyPolicy() {
    webkit.messageHandlers.controller.postMessage("open-privacy-policy");
}

localize(navigator.language);
document.querySelector("button.open-preferences").addEventListener("click", openPreferences);
document.querySelector("button.open-privacy-policy").addEventListener("click", openPrivacyPolicy);
