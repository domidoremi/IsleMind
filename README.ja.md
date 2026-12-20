<p align="center">
  <img src="assets/icon.png" width="120" height="120" alt="IsleMind アプリアイコン">
</p>

<h1 align="center">IsleMind</h1>

<p align="center">
  Android で AI と会話し、資料を検索して要約できます
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh.md">简体中文</a> · 日本語
</p>

## IsleMind とは

IsleMind は Android 用の AI アシスタントです。利用する AI サービスを追加し、モデルを選ぶと、チャットを始められます。

たとえば、チャットに議事録を添付して「やることを一覧にして、担当者と期限も教えて」と頼めます。

会話と設定は初期設定では端末に保存されます。オンラインモデルを使うと、質問と関連する内容が選んだサービスに送信されます。IsleMind はツールを使う前に権限を確認します。承認が必要な操作は、あなたが許可するまで実行しません。[ツールの仕組み](docs/architecture/architecture.md#16-agent-harness)

## 主な機能

- **モデルプロバイダー管理**－API Key、Base URL、プロトコル、モデル、機能スイッチを設定できます。モデル検出、一括インポート、利用可否の確認、使用量照会、ランタイム診断にも対応します。
- **幅広いプロトコル互換性**－OpenAI、Anthropic、Gemini、xAI、DeepSeek、Qwen、GLM、および OpenAI 互換・Anthropic 互換の中継エンドポイントを利用できます。
- **会話ワークスペース**－複数の会話、ストリーミング返信、推論状態、出典、添付ファイル、下書き、メッセージ操作、生成状態をまとめて管理します。
- **ナレッジと個人コンテキスト**－ナレッジ文書を取り込み、個人メモリと会話コンテキストを管理し、ローカルインデックスと embedding モデルで検索拡張を行います。
- **エージェントとタスク実行**－ステップ状態、キャンセルと復旧、ツール認可、実行証跡を扱います。構造化された作業成果物には、品質ゲート、コピー可能な引き継ぎ、継続プロンプトが含まれます。
- **ツールと連携**－MCP、Skills、内蔵ワークスペースツール、Web 検索、音声、Android 端末機能に対応します。ツールは設定と認可の規則に従って実行します。
- **テーマと言語**－ライト、ダーク、システム連動、カスタムアクセントを選べます。画面表示は簡体中文、English、日本語に対応します。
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

[最新の GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [更新内容の全文](docs/release/v1.1.329.md)

### 現在のソースの主な変更

- 手動の更新確認をいつでもキャンセルして再試行できます。チャンネル変更時は前の通知を消し、前回確認したチャンネルを表示します。
- 起動時の整理で準備済みの更新ファイルを残し、すぐ消せなかった中断分は次回起動時に削除します。

## 開発の準備

ツールのバージョンは [mise.toml](mise.toml) を参照してください。Android の実行には Android SDK、ADB、およびエミュレーターか接続済みの端末も必要です。

依存関係は `bun.lock` で固定されています。インストールには Bun を使ってください。

## ソースコードの取得

```powershell
git clone https://github.com/domidoremi/IsleMind.git
cd IsleMind
node scripts/prepare-animal-island-ui.js
bun install --frozen-lockfile
bun run doctor
```

アプリは連携するテーマワークスペースを使用します。開発上の詳細は[UI 連携](src/components/ui/isle/README.md)を参照してください。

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
