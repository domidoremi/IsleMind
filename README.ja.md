<p align="center">
  <img src="assets/icon.png" width="120" height="120" alt="IsleMind アプリアイコン">
</p>

<h1 align="center">IsleMind</h1>

<p align="center">
  ローカルファーストで、実行を制御できる Android 端末側 Agent プラットフォーム
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh.md">简体中文</a> · 日本語
</p>

## IsleMind とは

IsleMind は、モデルプロバイダー、会話、ナレッジとメモリ、エージェントタスク、ツール連携を一つにまとめた端末側 Agent プラットフォームです。Android を主要プラットフォームとし、ローカルデータの所有権、明確なネットワーク境界、復旧可能な実行を重視しています。設定したサービスと公開モデルカタログの自動更新は、以下の範囲でネットワークを使用します。

### Agent の実行ループ

**LLM の判断 → Harness の調整と制約 → 端末側で実行 → 実行結果 → LLM の再判断。**

LLM は次の操作を提案し、Harness がコンテキスト・ツール範囲、引数、権限、予算、確認待ち、キャンセル、復旧を管理します。Tasks とプラットフォームアダプターが許可された操作を実行して結果を返します。無制限の Shell、権限回避、不確かな副作用の自動再実行は提供しません。端末側での制御は LLM 推論の完全オフライン化を意味しません。設定したプロバイダーやネットワークツールは通信を行います。[アーキテクチャと実行境界](docs/architecture/architecture.md#16-agent-harness)も参照してください。

## 主な機能

- **モデルプロバイダー管理**－API Key、Base URL、プロトコル、モデル、機能スイッチを設定できます。モデル検出、一括インポート、利用可否の確認、使用量照会、ランタイム診断にも対応します。
- **幅広いプロトコル互換性**－OpenAI、Anthropic、Gemini、xAI、DeepSeek、Qwen、GLM、および OpenAI 互換・Anthropic 互換の中継エンドポイントを利用できます。
- **会話ワークスペース**－複数の会話、ストリーミング返信、推論状態、出典、添付ファイル、下書き、メッセージ操作、生成状態をまとめて管理します。
- **ナレッジと個人コンテキスト**－ナレッジ文書を取り込み、個人メモリと会話コンテキストを管理し、ローカルインデックスと embedding モデルで検索拡張を行います。
- **エージェントとタスク実行**－ステップ状態、キャンセルと復旧、ツール認可、実行証跡を扱います。構造化された作業成果物には、品質ゲート、コピー可能な引き継ぎ、継続プロンプトが含まれます。
- **ツールと連携**－MCP、Skills、内蔵ワークスペースツール、Web 検索、音声、Android 端末機能に対応します。ツールは設定と認可の規則に従って実行します。
- **テーマと言語**－ミニマル、モネ、Material 3、リキッドグラス、Animal Island UI の各テーマで、ライト、ダーク、システム連動、カスタムアクセントを選べます。画面表示は簡体中文、English、日本語に対応します。
- **Android 体験**－セーフエリアとキーボードへの対応、バックグラウンド状態通知、アプリ内更新確認、ランタイム診断、復旧用の導線を備えています。

## データとネットワークの境界

会話、設定、ナレッジインデックス、個人コンテキスト、プロバイダー設定は、既定で端末内に保存されます。Android のプロバイダー認証情報は Expo SecureStore に保存します。Web 版は AsyncStorage を通じてブラウザーのローカルストレージに保存し、ストレージアダプターによる追加の暗号化は行いません。ポータブル JSON エクスポートには、保存済みのプロバイダー API Key を含めません。

次の操作ではネットワークに接続します。

- AI 推論、モデル検出、embedding、文字起こし、音声サービス
- ローカルモデル用リソースのダウンロード
- GitHub バージョンチェック
- models.dev の公開モデルカタログの自動更新
- ユーザーが有効にしたネットワークツール、MCP サーバー、外部サービス連携

models.dev のカタログは、アプリがフォアグラウンドかつオンラインのときに自動更新します。キャッシュの有効期間は 24 時間で、失敗後の再試行は最短でも 1 時間後です。リクエストは 20 秒でタイムアウトし、API Key や会話内容は送信しません。カタログは参考情報であり、モデルの自動有効化やプロバイダーへの接続テストは行いません。

## リリース

| 項目 | 値 |
|---|---|
| 現在のソースバージョン | `1.1.121` |
| ソースの Android バージョンコード | `246` |
| APK 候補バージョン | `1.1.2` |
| APK 候補の Android バージョンコード | `127` |
| APK 候補チャンネル | プレビュー版 |

ソースのバージョンは APK 候補より先行する場合があります。公式サイトと更新カタログは現在 1.1.2 のプレビュー候補を記録しています。カタログには公開済みファイルと公開日が未登録のため、ダウンロードできるファイルは [1.1.2 の Release ページ](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.2) の実際の添付ファイルをご確認ください。

### 現在のソースの主な変更

- 文書の初回保存やコピーの保存直後、エディターが保存先の文書へ切り替わるまでに入力した内容を復元できない問題を修正しました。
- 実行時診断で別々の会話のエラーが同じ修復タスクにまとめられ、再試行時に誤った会話を開く問題を修正しました。
- Agent 起動画面やコンテンツ報告画面がフォーカスを失った後、古い離脱確認が下書きを消去したりナビゲーションを実行したりする問題を修正しました。
- 設定画面がフォーカスを失った後、古い変更破棄の確認が下書きを消去したりナビゲーションを実行したりする問題を修正しました。
- 保存済み Agent の管理画面がフォーカスを失った後も、保留中のエクスポートや削除の確認が有効なままになる問題を修正しました。
- シーン画面を再利用した際、新しい会話の取り込み要求が無視されたり、以前の会話の結果が表示されたりする問題を修正しました。未保存の下書きを別の会話からの取り込みで置き換える前に確認するようになりました。
- シーン画面がフォーカスを失った後も、保留中の削除確認が有効なままになる問題を修正しました。
- 設定画面がフォーカスを失った後も、MCP サーバーの削除やナレッジ・メモリの削除と全件消去に対する保留中の確認が有効なままになる問題を修正しました。
- 設定画面がフォーカスを失った後も、ローカルモデルのダウンロード・削除・状態リセットに対する保留中の確認が有効なままになる問題を修正しました。
- 設定画面がフォーカスを失った後も、メモリのレビュー確認に対する保留中の確認が有効なままになる問題を修正しました。
- 設定画面がフォーカスを失った後も、スキルの置換インポート・削除・ワークフロー状態変更・テンプレートインストールの保留中の確認が有効なままになる問題を修正しました。
- 設定画面がフォーカスを失った後も、保留中のクリップボードやファイルからのスキルインポートが続行される問題を修正しました。
- 設定画面がフォーカスを失った後も、保留中の接続削除や実行時ログ消去の確認が有効なままになる問題を修正しました。
- システム設定画面がフォーカスを失った後も、設定のリセット、データ消去、非公開 Tavern のエクスポートに対する保留中の確認が有効なままになる問題を修正しました。

[ソース更新内容の全文](docs/release/v1.1.121.md) · [最新の GitHub リリース（1.1.46）](https://github.com/domidoremi/IsleMind/releases/tag/v1.1.46)

### APK バリアント

- `no-model`－既定のビルドです。ローカル embedding モデルを含まず、全文検索は利用できます。
- `with-model-small`－標準の小型 RAG embedding モデルを含み、対象端末でのネイティブ検証が必要です。
- 多言語 embedding は **EXPERIMENTAL / OPT-IN（実験的・明示的な有効化が必要）** で、既定候補の適格性検証を妨げません。
- アーキテクチャ別 APK と `universal-64` は、Release に対応する APK と `.sha256` が実際に添付されている場合のみダウンロードできます。

## 開発環境

- [Bun 1.4.2](https://bun.sh/)（依存関係の導入とスクリプト実行）
- Node.js（一部のプロジェクトスクリプト用）
- JDK 25
- Android SDK
- Android Platform Tools / ADB
- Android エミュレーター、または USB デバッグを有効にした端末

`bun.lock` が正式な依存関係ロックファイルです。別のパッケージマネージャーで依存関係を更新しないでください。

## ソースコードの取得

```powershell
git clone https://github.com/domidoremi/IsleMind.git
cd IsleMind
node scripts/prepare-animal-island-ui.js
bun install --frozen-lockfile
bun run doctor
```

RN テーマ fork は IsleMind と同じ親ディレクトリに配置します。`bun install` がリンクと型宣言のビルドを行います。汎用テーマ修正は fork 側で行い、IsleMind に再移植しません。[UI 連携](src/components/ui/isle/README.md)に責務と CI/EAS の設定を記載しています。

準備スクリプトは対応する保存済み UI コミットを既定値として固定します。`ANIMAL_ISLAND_UI_REF` で上書きする場合は、互換性のある完全なコミット SHA を指定し、変動するブランチは使わないでください。HEAD とソースのクリーン状態を確認し、既存の作業をリセットしません。GitHub で上書きする場合は EAS にも同じ値を別途設定してください。未設定なら両方ともソース内の固定値を使用します。最終ソースの検証条件は[リリース前提条件](docs/release/google-play.md#配套构建输入与并发边界)を参照してください。

## Android で実行

Metro を起動します。

```powershell
bun run start --localhost
```

Android 端末を接続してアプリを起動します。

```powershell
adb devices
adb reverse tcp:8081 tcp:8081
bun run android --device <device-name> --no-bundler
```

## リポジトリ構成

```text
app/              Expo Router の画面とルート入口
src/core/         共有される純粋な型、プロトコル、基礎契約
src/modules/      ビジネスモジュールと公開 API
src/platform/     ストレージ、ネットワーク、ネイティブ環境のアダプター
src/bootstrap/    依存関係の配線とランタイムの合成ルート
src/presentation/ 表示層コントローラーとユースケースの橋渡し
src/components/   React Native の UI コンポーネント
scripts/          テスト、監査、診断、ローカル配布用スクリプト
plugins/          リポジトリ内の Expo・Android ネイティブプラグイン
docs/             アーキテクチャ、公開 API、技術判断
```

[ドキュメント索引](docs/README.md)から、アーキテクチャ、モジュール公開 API、検証要件、技術判断を参照できます。

## よく使う検証コマンド

```powershell
bun run type-check
bun run test:architecture-boundary
bun run test:architecture-contract
bun run test:walking-skeleton
bun run test:task-runtime
bun run test:provider-intelligence
bun run test:product-mobile-layout
```

## アセットとクレジット

- Isle UI は [animal-island-ui](https://github.com/guokaigdg/animal-island-ui) を React Native 向けに適応した実装です。上流ライセンスは CC BY-NC 4.0 です。
- ローカルモデルカタログ：[assets/models/catalog.json](assets/models/catalog.json)
- モデルの出典とクレジット：[assets/models/NOTICE.md](assets/models/NOTICE.md)
- ブランドソース：`assets/brand/source/`
- ランタイム用ブランドアセット：`assets/brand/generated/`
