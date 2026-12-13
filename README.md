# コード練習プレイヤー

MIDIファイルを再生しながら練習できるブラウザ用プレイヤーです。
コードや歌詞が埋め込まれたMIDIファイル（ヤマハのXF形式など）なら、コードと歌詞も表示します。
インストール不要で、macOSのバージョンに関係なく Safari / Chrome / Edge / Firefox で動きます。

**公開ページ：https://asteroidapp-hub.github.io/chord-practice-player/**

## できること

- **コード表示**：今のコードを大きく、次のコードと「あと何拍」を表示
- **コード譜**：曲全体のコードを小節ごとに一覧表示（A・B・サビなどのセクション記号つき）
- **歌詞表示**：ふりがな付きで、歌う位置に合わせて色が変わる
- **テンポ変更**：30%〜150%（音程は変わりません）
- **キー変更**：±12半音。コード譜とキー表示も合わせて書き換わります
- **区間リピート**：コード譜で小節をドラッグ、または A・B ボタンで範囲を決めて繰り返し
- **パート**：パートごとのミュート（M）・ソロ（S）・音量
- **MIDI機器への出力**：電子ピアノなどをUSBでつないで鳴らす（Chrome / Edge のみ）

## 使い方

### 手元のMacで使う

1. `起動.command` をダブルクリックします（初回は右クリック →「開く」）。
2. ブラウザが開いたら、MIDIファイルを画面にドラッグするか「ファイルを開く」で選びます。

`index.html` を直接ダブルクリックしても動きません（ブラウザの制限のため、上の方法で開いてください）。

### キーボード操作

| キー | 操作 |
| --- | --- |
| スペース | 再生／一時停止 |
| ← / → | 前の小節／次の小節 |
| ↑ / ↓ | テンポを5%速く／遅く |
| A / B | 今の小節を区間の開始／終了にする |
| L | 区間リピートのオン／オフ |
| Home | 先頭へ |

コード譜の小節をクリックするとその小節へ移動、Shift+クリックで区間の終わりを指定できます。
テンポとキーの数値をダブルクリックすると元に戻ります。

## GitHub Pages で公開する

このフォルダをそのまま GitHub のリポジトリに置き、Settings → Pages で公開できます。
曲のMIDIファイル（`.mid`）は `.gitignore` で除外しているので、誤って公開されることはありません。
利用者は自分のMIDIファイルを選んで使い、ファイルはブラウザの外に送信されません。

## 使用しているもの

- 音源ライブラリ：[spessasynth_lib](https://github.com/spessasus/spessasynth_lib)（Apache-2.0、`vendor/SPESSASYNTH_LICENSE.txt`）
- 音源：[GeneralUser GS](https://schristiancollins.com/generaluser.php) by S. Christian Collins（`soundfont/GeneralUser-GS_LICENSE.txt`）

ライブラリを更新するときは `tools/update-vendor.sh` を実行します（Node.js が必要）。

## 制作

[Studio アステロイド](https://studio-asteroid.com/)

このアプリはヤマハ株式会社とは関係ありません。
