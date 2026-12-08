# ImageCrate 検証の現状

過去の実施記録は [history/QA-LOG.md](history/QA-LOG.md)。

## 自動確認

| コマンド | 内容 | CI |
| --- | --- | --- |
| `npm test` | 単体テスト | あり |
| `npm run check` | manifest、権限、CSP、参照、Safariプロジェクトの同梱 | あり |
| `npm run test:browser` | 収集・保存・ZIPの受け渡し | あり |
| `npm run test:ux` | 画面と操作 | あり |
| `npm run test:security` | 権限・通信・資源の境界 | あり |
| `npm run test:compat` | Chrome for Testing 116（`CHROME_EXECUTABLE`で指定） | あり |

ブラウザテストは合成ページと一時プロファイルを使い、テスト用コピーだけにlocalhostの権限を付ける。`navigator.share` は置き換えている。件数はテストの出力を正とし、資料へ転記しない。

## 未確認

- 実機のiPhone / iPad、macOS Safari。WebPが選択肢に出ないことを含む。
- iOSシミュレーター（iOS 27.2、iPhone 18 Pro Max）では2026-12-08に、有効化、収集、配信元の許可、プレビュー、8件のZIP保存（「ファイル」へ保存、内容は元ファイルと一致）を確認した。iPadは未確認。
- OSの権限・フォルダ選択・共有ダイアログ、ツールバーのアイコンから付く一時アクセスの実操作。
- iOSでのZIPのメモリ挙動（150MiB付近）。
- スクリーンリーダー、タッチ対応PC、英語話者による読みやすさ。
- 初めて使う人の理解と操作。
- Chrome Web Store / App Storeの審査。

## 手で確かめるとき

合成ページ [fixtures/ux-check.html](fixtures/ux-check.html) を使う。手順の例は [history/UX-COMPLETION.md](history/UX-COMPLETION.md#本人試用の準備)。
