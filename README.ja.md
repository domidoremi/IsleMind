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

- **会話とファイル**－会話を分けて管理し、ファイルの添付、下書きの保存、作業の続きから再開ができます。
- **情報を探す**－取り込んだ文書や個人メモリを検索し、回答の参照元を確認できます。
- **AI サービスを選ぶ**－サービスを接続し、モデルを選んで、利用できるか確認できます。
- **ツールで作業する**－Web 検索、音声、端末機能を使えます。重要な操作には確認が必要です。
- **自分好みに設定**－ライト、ダーク、システム連動のテーマと、3 つの表示言語から選べます。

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

[最新の GitHub Release](https://github.com/domidoremi/IsleMind/releases/latest) · [ソースの更新内容](docs/release/v1.1.360.md)

### 現在のソースの主な変更

- Content URI の読み取りがキャンセルまたは失敗した場合、未読の応答本文を解放します。
- サイズ上限を超えた利用状況の応答は、本文を読む前にキャンセルします。
- 遅延、失敗、またはサイズ超過の models.dev 応答では、未読の本文を解放します。
- Tavily のクロールが失敗またはキャンセルされた場合、未読の応答本文を解放します。
- MCP の一覧取得が失敗しても、キャンセルした並列リクエストを無期限に待ちません。

## ドキュメント

アーキテクチャ、公開 API、技術資料は[ドキュメント索引](docs/README.md)を参照してください。

## アセットとクレジット

- Isle UI は [animal-island-ui](https://github.com/guokaigdg/animal-island-ui) を React Native 向けに適応した実装です。上流ライセンスは CC BY-NC 4.0 です。
- ローカルモデルカタログ：[assets/models/catalog.json](assets/models/catalog.json)
- モデルの出典とクレジット：[assets/models/NOTICE.md](assets/models/NOTICE.md)
- ブランドソース：`assets/brand/source/`
- ランタイム用ブランドアセット：`assets/brand/generated/`
