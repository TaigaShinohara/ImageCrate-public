# App Store（Safari版）の下書き

下書きであり、提出も実機確認もしていない（2026-12-08にiOSシミュレーターのSafariで有効化からZIP保存まで確認した）。要件は2026-12-08に公式資料で確認した。

| ファイル | 内容 |
| --- | --- |
| `listing.ja.md` / `listing.en.md` | 名称・サブタイトル・プロモーション文・説明・キーワード |
| `review.md` | App Reviewへのメモ、App Privacy、審査上の注意 |
| `screenshots/ja/iphone-6.9/` | iOSシミュレーター（iPhone 18 Pro Max、1320×2868）の実際のSafari画面3枚。画像は合成のサンプル |

## 提出前に本人が行うこと

1. Apple Developer Programの登録、署名Teamの設定。bundle ID（現在 `com.imagecrate.app` / `com.imagecrate.app.Extension`）が使えるか確認し、使えなければ変更する。
2. [アップロードに必要なXcode/SDK](https://developer.apple.com/news/upcoming-requirements/)を確認してArchiveする（iOSは2026-04-28以降 Xcode 26 / iOS 26 SDK以上）。
3. 実機のiPhone・iPadとMacで、有効化・収集・プレビュー・ZIPの保存と共有を確認する。
4. [スクリーンショット](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/)を提出画面で確認する（各1〜10枚、透過不可）。iPhone 6.9インチの日本語3枚はある。6.3インチ（1179×2556 か 1206×2622）を求められた場合と、英語、iPad・Macは撮る必要がある。サイズはiPadは13インチの 2064×2752 か 2048×2732、Macは 1280×800 / 1440×900 / 2560×1600 / 2880×1800。提出画面が別のサイズを求めたら従う。`store/screenshots/` はChrome版の画面なので使わない。
5. プライバシーポリシーURL（`docs/PRIVACY_POLICY.md` のGitHub上のURL）とサポートURL（`https://github.com/TaigaShinohara/ImageCrate-public/issues` など、連絡先に届くページ）を入力する。
6. 年齢区分、価格、配信地域、[輸出コンプライアンス](https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption)を本人が回答する。輸出コンプライアンスは2026-12-19に本人が「独自の暗号化なし（免除）」と回答し、`ITSAppUsesNonExemptEncryption` を `NO` に設定した。暗号機能を足したら見直す。
