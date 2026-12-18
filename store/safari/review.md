# App Review向けの下書き

## App Review Information のメモ

APP PURPOSE
ImageCrate is a Safari web extension that lists the images on the page the user opened and saves the ones they select, as a ZIP file or one by one. It is for people who save several images from one page and want to choose them by thumbnail instead of saving each by hand.

ACCESS INSTRUCTIONS
1. Install the app and enable ImageCrate in Safari's extension settings.
2. Open any page with images, then open ImageCrate from the extension menu.
3. If thumbnails are not shown yet, use the button above the list and allow access to the image host in Safari's prompt.
4. Select images, keep the destination "Pack into a ZIP file", press Save, and choose a location in the share sheet. If the sheet does not open by itself, press "Save / share ZIP".
No account or sign-in is required. The privacy policy opens from the app's main screen.
The extension lists only images already present on the page the user opened. It does not crawl sites or extract video or audio.

EXTERNAL SERVICES
None. There is no developer server, analytics, advertising or in-app purchase. Images are requested from the site that hosts them.

REGIONAL DIFFERENCES
The app works the same in every region. The interface is in Japanese and English.

REGULATED INDUSTRY DOCUMENTATION
Not applicable. The app saves images and has no health, finance, gambling, insurance or legal features.

## 提出前の確認

ボタンの英語表記は、提出前に実機の画面と一致させる。

## App Privacy

回答案は「データを収集しない（Data Not Collected）」。Appleの[定義](https://developer.apple.com/app-store/app-privacy-details/)では、収集とはデータを端末外へ送り、開発者や第三者がアクセスできることで、端末内だけの処理は含まない。画像の取得は配信元への要求で、開発者は受け取らない。Chrome Web Storeの申告（`../dashboard.md`）とは基準が違うため、回答が異なる。最終回答は本人が確認する。

## 審査上の注意

- [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) 5.2.2 / 5.2.3: 第三者サイトのメディアを許可なく保存する機能と見なされると却下され得る。掲載文で特定サイトからの保存を宣伝しない。スクリーンショットは自作の素材だけで撮る。
- 4.4 / 4.4.2: ホストアプリには有効化の案内があること、掲載文で機能拡張であることを示すこと、サイトアクセスの要求を最小限にすること。
