//
//  ViewController.swift
//  Shared (App)
//
//

import WebKit

#if os(iOS)
import UIKit
typealias PlatformViewController = UIViewController
#elseif os(macOS)
import Cocoa
import SafariServices
typealias PlatformViewController = NSViewController
#endif

let extensionBundleIdentifier = "com.imagecrate.app.Extension"
let privacyPolicyURL = URL(string: "https://github.com/TaigaShinohara/ImageCrate-public/blob/main/docs/PRIVACY_POLICY.md")!

class ViewController: PlatformViewController, WKNavigationDelegate, WKScriptMessageHandler {

    @IBOutlet var webView: WKWebView!

    override func viewDidLoad() {
        super.viewDidLoad()

        self.webView.navigationDelegate = self

        self.webView.configuration.userContentController.add(self, name: "controller")

        self.webView.loadFileURL(Bundle.main.url(forResource: "Main", withExtension: "html")!, allowingReadAccessTo: Bundle.main.resourceURL!)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // The user's preferred language, independent of the bundle's localizations.
        let language = Locale.preferredLanguages.first?.hasPrefix("ja") == true ? "ja" : "en"
#if os(iOS)
        webView.evaluateJavaScript("show('ios', undefined, '\(language)')")
#elseif os(macOS)
        webView.evaluateJavaScript("show('mac', undefined, '\(language)')")

        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { (state, error) in
            guard let state = state, error == nil else {
                // Insert code to inform the user that something went wrong.
                return
            }

            DispatchQueue.main.async {
                webView.evaluateJavaScript("show('mac', \(state.isEnabled), '\(language)')")
            }
        }
#endif
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.body as? String == "open-privacy-policy" {
#if os(iOS)
            UIApplication.shared.open(privacyPolicyURL)
#elseif os(macOS)
            NSWorkspace.shared.open(privacyPolicyURL)
#endif
            return
        }

#if os(macOS)
        if (message.body as! String != "open-preferences") {
            return
        }

        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { error in
            guard error == nil else {
                // Insert code to inform the user that something went wrong.
                return
            }

            DispatchQueue.main.async {
                NSApp.terminate(self)
            }
        }
#endif
    }

}
