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

## iOSでの確認

2026-12-23、iPhone 16（iOS 27.4）のSafariでローカルのPNG画像8枚を収集。未許可の配信元で許可ダイアログを約30秒開いた後に「1日だけ許可」し、再試行なしで全8枚のプレビューを確認した。全選択から共有シートで「このiPhone内」にZIPを保存し、「ファイル」で8件に展開した。保存後の「結果の詳細」の開閉と、次の画像を選択したときの保存ボタンの再表示も確認した。実機でのバイト照合は未実施。

iOSシミュレーター（iOS 27.2、iPhone 18 Pro Max）では2026-12-08に、有効化、収集、配信元の許可、プレビュー、8件のZIP保存（「ファイル」へ保存、内容は元ファイルと一致）を確認した。

## Safariでの確認

2026-12-29、iOS 27.2シミュレーターのSafariで、合成ページの収集・許可・ZIP保存を確認した。同日の修正後に、許可ボタンが保存バーに隠れないこと、使えないダウンロード先が出ないこと、日本語表示を再確認した。macOS Safariは、この環境では未署名拡張の許可に利用者パスワードが必要で、拡張を読み込めなかった。

同日夜、iPhoneシミュレーターで保存バーを低くしたあと、未選択時は保存先と保存ボタンだけが見え、画像の見える範囲が広がったことを再確認した。画像を選ぶと、短い案内「ZIPを渡すまで、このタブを開いたままにしてください。」が出る。共有シートを閉じたあとは、形式と保存先を「結果の詳細」にまとめた。

同日、iPad 27.2シミュレーターで拡張のオン、サイト許可、プレビュー許可、5枚の表示、2枚選択、保存設定、共有シートの表示と取り消しを確認した。「ファイル」への保存完了はしていない。VoiceOverはオンにしてカーソルが動くところまで見たが、読み上げ内容は聞いていない。

このMacでは Chrome for Testing 116.0.5845.96 を使い、`npm run test:compat` を実行した。

macOS Safariは、未署名拡張の許可画面で利用者「lume」のパスワードが求められた。パスワードは入力していない。`defaults` では AllowUnsignedExtensions が 1 でも、Safariの画面ではチェックが外れたままだった。

## 未確認

- Chromeの権限・フォルダ選択・共有ダイアログ、ツールバーのアイコンから付く一時アクセスの実操作。
- macOS Safariでの拡張機能の実操作。iPhoneでのWebP選択肢の有無。
- iOSでのZIPのメモリ挙動（150MiB付近）。
- VoiceOverの読み上げ内容、タッチ対応PC、日本語話者による実機の読みやすさ。
- 初めて使う人の理解と操作。
- Chrome Web Store / App Storeの審査。
- 実機のiPhone / iPad。

## 手で確かめるとき

合成ページ [fixtures/ux-check.html](fixtures/ux-check.html) を使う。手順の例は [history/UX-COMPLETION.md](history/UX-COMPLETION.md#本人試用の準備)。
