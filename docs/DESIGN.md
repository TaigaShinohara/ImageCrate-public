# ImageCrate 現行仕様

現行の動作だけをまとめる。経緯と過去の判断は [history/DESIGN-LOG.md](history/DESIGN-LOG.md)。仕様が変わったらこの文書を書き換え、経緯は history へ追記する。

## 目的

今開いているページの画像を見比べ、必要なものだけを選んで端末へ保存し、結果を確認して終える。巡回・録画・広告挿入・アカウント・開発者サーバーはない。

## 構成

Manifest V3、Chrome 116以上。ビルドなしで `extension/` を読み込む。Safari版（iOS 17.0以降、macOS 13.3以降）は `safari/ImageCrate/` のXcodeプロジェクトが同じファイルを参照する。実行時の外部ライブラリはない。

## 収集と一覧

- `img`、`picture`/`srcset`、遅延読み込み属性、`poster`、SVGの`image`、原寸画像へのリンク、CSS背景、open shadow DOM、同一オリジンframeを対象にする。今DOMにあるものだけで、自動スクロールはしない。
- 区切り（500候補・12000要素・処理量）を超えたら「続きの候補」で前の一覧へ追記する。
- 寸法が未確認の画像は、寸法条件を指定しても残す。
- 「広告除外」は既定オフ。オンにすると、短辺200px未満、縦横比3:1以上、多くのGIF、広告らしいURLなどを隠す。縦長の漫画や高解像度の画像は残す。
- 初回ガイドは3ページ（[ONBOARDING.md](ONBOARDING.md)）。ガイドは絞り込みや保存設定を変えない。

## 表示言語

ブラウザの表示言語が日本語なら日本語、それ以外は英語。日本語が正本で、英語は `extension/messages-en.js`。

## サイトアクセス

インストール時にサイト権限は付かない。詳しくは [SECURITY-HARDENING.md](SECURITY-HARDENING.md#配信元の許可と通信)。

## 保存

| 保存先 | 使える環境 | 追加の配信元許可 | 作業タブ |
| --- | --- | --- | --- |
| ブラウザのダウンロード先（`ImageCrate/<名前>/`） | Chrome | 元の形式なら不要。変換するなら必要 | 元の形式は閉じてよい |
| 選んだフォルダ | フォルダ選択APIがある環境 | 必要 | 開いたまま |
| ZIPファイル | Chrome、Safari | 必要 | 開いたまま |

- iPhone・iPad・Android、またはダウンロードAPIがない環境（Safari）の初期値はZIP。
- 形式は元の形式 / JPEG / PNG / WebP。WebPを書き出せないブラウザでは選択肢を出さない。
- 同名ファイルは上書きしない。成功分は選択を外し、失敗分は残す。結果不明の保存は自動で再試行せず「停止」で打ち切れる。
- ZIPはメモリ上で作る。iPhone・iPad・Androidは1ファイル150MiB（単独の大きな画像を除く）、デスクトップは512MiBで区切り、残りは中断分の再試行で次のZIPにする。
- ZIPは受け渡せた時点で完了にする。共有シートは成功の応答だけを完了とする。共有できない環境のダウンロードは「保存できた」の確認で完了にする。
- 保存設定は「設定を適用」で確定する。次回用の保存先の記憶は設定でオフにできる。

## 上限・対応形式・データ

- 処理の上限と対応画像: [SECURITY-HARDENING.md](SECURITY-HARDENING.md)
- 保持する情報: [PRIVACY.md](PRIVACY.md)
- 見た目の方針: [ART_DIRECTION.md](ART_DIRECTION.md)、[UI_CATALOG.md](UI_CATALOG.md)
