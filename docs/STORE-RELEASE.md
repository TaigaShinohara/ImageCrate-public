# ストア提出の手順

提出・支払い・規約同意・署名は本人が行う。このリポジトリからは送信しない。掲載文と申告内容の正本は `store/` に置き、この文書には写さない。要件は2026-12-08に公式資料で確認した。提出時に画面の表示も確かめること。

## 提出前（共通）

```sh
npm test
npm run check
npm ci
npm run test:browser
npm run test:ux
npm run test:security
```

- `main` のCIが成功していること。
- プライバシーポリシーURL: `https://github.com/TaigaShinohara/ImageCrate-public/blob/main/docs/PRIVACY_POLICY.md`（ログアウト状態で開けることを確かめる）
- 未確認事項は [QA.md](QA.md)。

## Chrome Web Store

1. [開発者登録](https://developer.chrome.com/docs/webstore/register)（登録料は1回 US$5）。公開には[2段階認証](https://developer.chrome.com/docs/webstore/program-policies/two-step-verification)が必要。
2. `npm run package` で `dist/imagecrate-<版>.zip` を作ってアップロードする。
3. 掲載文: `store/listing.ja.md`、`store/listing.en.md`。
4. 画像: `store/icon-128.png`、`store/screenshots/`（日本語）と `store/screenshots/en/`（英語ロケール）、任意で `store/promo-small-440x280.png`。[画像の要件](https://developer.chrome.com/docs/webstore/images)はスクリーンショット1280×800または640×400で最大5枚。
5. 単一の目的・権限の理由・リモートコード・データの利用・プライバシーポリシーURL: `store/dashboard.md`。端末内だけで扱うデータも[申告の対象](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)なので、「収集なし」にはしない。
6. 内容を確かめて審査へ送る。

権限は `activeTab`、`scripting`、`downloads`、`storage`、`alarms` と `optional_host_permissions`。必須の `host_permissions` はない（`npm run package` が含まれていれば失敗する）。

## App Store（Safari版）

下書きと残作業は [store/safari/](../store/safari/)。
