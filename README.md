# 家計簿アプリ

日々の収支を記録し、カテゴリ別・支払い方法別に集計するブラウザアプリです。クレジットカードは締め日・支払日から請求予定額を算出できます。

**👉 [アプリを開く](https://kakeibo-pocket.web.app/)**

Google アカウントでログインするだけで使えます。記録はクラウドに保存され、同じアカウントでログインしたスマホと PC の間で自動的に同期されます。スマホのブラウザで開き、「ホーム画面に追加」しておくとアプリのように使えます。

LINE などのアプリ内で開いた画面では Google のログインが使えないため、Safari や Chrome で開いてください。

## データの保存場所

入力したデータは Google の Firebase（Cloud Firestore）に、ログインしたアカウントごとに分けて保存されます。

- **他の利用者からは見えません。** ログインした本人以外は読み書きできないよう、データベースのルール（[firestore.rules](firestore.rules)）で制限しています
- **アプリの管理者は閲覧できる立場にあります。** 保存先のデータベースはこのアプリの管理者の Firebase プロジェクトです。気になる場合は、下の手順でご自身の Firebase プロジェクトを用意して動かすこともできます
- **電波がなくても入力できます。** 端末内に一時保存され、つながったときに自動で送信されます
- **ログアウトすると、端末内のコピーは削除されます。** クラウドの記録はそのまま残り、再ログインすると戻ります
- 「アカウント・データ」画面から、JSON への書き出し・取り込み、アカウントと全データの削除ができます
- **「AI 連携」でつないだときだけ、記録が AI に渡ります。** つないだ AI（Claude や Muse など）には、聞いた内容に応じて取引の日付・金額・カテゴリ・支払い方法・メモが送られます。つながなければ、AI には何も送られません

### 以前のアドレスを使っていた方へ

以前は `https://ryunosukefootball0628-cmyk.github.io/kakeibo-app/` で配信していました。このアドレスを開くと新しいアドレスへ移動します。

クラウド同期に対応する前は、記録をブラウザ内だけに保存していました。その記録が残っている端末で以前のアドレスを開くと、移動せずに「記録をファイルに保存」ボタンが表示されます。保存したファイルを、新しいアドレスでログインしてから「アカウント・データ」→「インポート」で取り込んでください。

## 主な機能

| 機能 | 内容 |
|---|---|
| 収支の記録 | 日付・金額・カテゴリ・支払い方法・メモを登録。月単位の一覧と絞り込み |
| 日別カレンダー | 月のカレンダーに日ごとの収入・支出を表示。日付を選ぶとその日の取引を確認・追加できる |
| カテゴリ別集計 | 構成比の円グラフと内訳表、直近6ヶ月の収支推移。カテゴリを押すと、その月の取引の内訳を確認できる |
| 支払い方法別集計 | 現金・口座・カードごとの内訳 |
| カード請求額 | 締め日・支払日の設定から、対象期間と請求予定額を3ヶ月先まで算出。締め日の近くの利用などが明細と違う月の請求になったら、内訳から利用ごとに支払月を移せる。引き落とし口座を選ぶと、支払日に口座の残高から引く |
| 口座残高 | 一度入力した残高に、その後の収入・支出とカードの引き落としを足し引きして今日の残高を表示。給料の見込みや定期支出も入れた来月末までの見込みと、残高が足りなくなりそうな日も確認できる |
| シフト・給与 | 勤務先と時給を登録してシフトを記録し、給料の見込み（深夜・残業手当、交通費を含む）を確認。振り込まれた額を収入として記録 |
| 定期支出・サブスク | 毎月／毎年の固定費を登録。発生月に確認して記録（二重登録を防ぐため自動登録はしません） |
| 使う機能 | シフト・給与や口座残高など、使わない機能をオフにしてメニューやダッシュボードから隠せる（記録は消えません） |
| AI 連携 | Claude（Duet を含む）や Muse などの AI から、自分の家計簿の記録を読んだり、取引を追加・訂正したりできる。読み取りだけにもでき、いつでも解除できる |
| 同期 | Google アカウントでログインし、端末間で記録を同期。オフラインでも入力可能 |
| アカウント・データ | ログアウト、JSON のエクスポート／インポート、初期化、アカウントの削除 |

カテゴリと支払い方法は自由に追加・編集できます。

## 開発

```bash
npm install
```

### Firebase の準備

自分の Firebase プロジェクトで動かす場合の手順です。無料の Spark プランで動きます。

1. [Firebase コンソール](https://console.firebase.google.com/)でプロジェクトを作成する（Google アナリティクスは不要）
2. **Authentication** → 「始める」→「ログイン方法」で **Google** を有効にする
3. **Authentication** →「設定」→「承認済みドメイン」に `<project>.firebaseapp.com` と `localhost` が入っていることを確認する（最初から入っている）
4. **Firestore Database** →「データベースを作成」で、Standard エディション・本番環境モード・ロケーション `asia-northeast1`（東京）を選ぶ
5. **Firestore Database** →「ルール」に [firestore.rules](firestore.rules) の内容を貼り付けて公開する
6. 「プロジェクトの設定」→「マイアプリ」でウェブアプリ（`</>`）を追加し、表示される `firebaseConfig` の値を控える
7. `.env.example` を `.env.local` という名前でコピーし、控えた値を書き込む

`firebaseConfig` の値はブラウザに配信される公開値で、秘密情報ではありません（アクセスの制限はルールが担います）。ただし API キーは、使える API と呼び出し元のドメインを絞っておいてください（下の「セキュリティのための設定」）。

`.firebaserc` の `default` も自分のプロジェクト ID に書き換えてください。

```bash
npm run dev
```

開発サーバーはこの PC からの接続だけを受け付けます。同じ Wi-Fi のスマホで画面を確かめるときだけ、次のコマンドで LAN にも公開してください（カフェや学校などの共用 Wi-Fi では使わないでください。同じネットワークの誰からでも開発サーバーを開けるようになります）。なお LAN のアドレスはログインの承認済みドメインに無いため、スマホからはログインできません。

```bash
npm run dev:lan
```

### エミュレーターで試す

Firebase のプロジェクトを作らなくても、ローカルのエミュレーターで動かせます。Java 11 以上が必要です。ログイン画面では、実在しない仮のアカウントを作って入れます（「Add new account」→「Auto-generate user information」→「Sign in with Google.com」）。この PC のブラウザで `http://localhost:5173` を開いてください（スマホからはデータベースのエミュレーターにつながりません）。

```bash
npm run emulators
```

```bash
npm run dev:emulator
```

### テスト

データベースのルール（本人以外が読み書きできないこと、保存できる形式）を、エミュレーター上で検証します。

```bash
npm run test:rules
```

AI エージェント用のサーバー（[muse-connector/](muse-connector/)。一般用と個人用）のテストは `npm run test:muse` で実行します。エミュレーターは使いません。サーバーが書き込む記録がルールに合う形かどうかと、一般用のサーバーがほかの人の記録に届かないことは、`npm run test:rules` で一緒に検証します。

### 公開

アプリは Firebase Hosting（`https://kakeibo-pocket.web.app/`）で配信します。Google ログインの中継ページと同じドメインに置かないと、スマホでログインに失敗するためです。以前のアドレス（`https://kakeibo-app-ea14f.firebaseapp.com/`）で開いた場合は、自動で今のアドレスへ移ります。

`main` ブランチに push すると GitHub Actions が自動でビルドし、Firebase Hosting へ公開します。最初に一度だけ、次の準備が必要です。

1. 配信するサイトを作る。プロジェクト ID から決まる既定のアドレスは末尾にランダムな文字が付くことがあるため、名前を選べるサイトを追加する
   1. Firebase コンソールの **Hosting** →「別のサイトを追加」で、好きなサイト名を入力する（`https://<サイト名>.web.app/` になる）
   2. **Authentication** →「設定」→「承認済みドメイン」に `<サイト名>.web.app` を追加する
   3. [Google Cloud コンソールの「認証情報」](https://console.cloud.google.com/apis/credentials)で「Web client (auto created by Google Service)」を開き、「承認済みのリダイレクト URI」に `https://<サイト名>.web.app/__/auth/handler` を追加して保存する
   4. [firebase.json](firebase.json) の 1 つ目の `site` をサイト名に書き換える。2 つ目（`kakeibo-app-ea14f`）は以前のアドレスからの転送用なので、自分のプロジェクトで動かす場合は削除する

2. Firebase CLI にログインする。CLI はこの PC に管理者としてのログイン情報を保存し、それを使って動くため、版を固定して実行する（[package.json](package.json) の scripts と `.github/workflows/deploy.yml` の `firebaseToolsVersion` も同じ版。版を上げるときは 3 か所をそろえる）

   ```bash
   npx -y firebase-tools@15.34.0 login
   ```

3. GitHub Actions からデプロイするためのサービスアカウントを作り、リポジトリの Secrets に登録する。途中で GitHub へのログインを求められます。「build script を実行するか」「PR のマージで自動デプロイするか」はどちらも `N` で構いません（このリポジトリのワークフローを使うため）。最後に作られる `.github/workflows/firebase-hosting-*.yml` は削除してください

   ```bash
   npx -y firebase-tools@15.34.0 init hosting:github
   ```

   登録される Secret の名前は `FIREBASE_SERVICE_ACCOUNT_<プロジェクト ID>` です。別のプロジェクトで動かす場合は `.github/workflows/deploy.yml` の Secret 名も合わせてください

4. リポジトリの Settings →「Secrets and variables」→「Actions」→「Variables」に、次の 4 つを登録する（未登録だとビルドが失敗します）

| 名前 | 値 |
|---|---|
| `FIREBASE_API_KEY` | `firebaseConfig.apiKey` |
| `FIREBASE_AUTH_DOMAIN` | 配信するサイトのドメイン（`<サイト名>.web.app`）。`firebaseConfig.authDomain` の値ではない |
| `FIREBASE_PROJECT_ID` | `firebaseConfig.projectId` |
| `FIREBASE_APP_ID` | `firebaseConfig.appId` |

データベースのルール（[firestore.rules](firestore.rules)）は自動では反映されません。変更したら次のコマンドで反映します。

```bash
npx -y firebase-tools@15.34.0 deploy --only firestore:rules
```

GitHub Pages（以前の配信先）には、移転案内のページ（[moved/index.html](moved/index.html)）を公開しています。

### セキュリティのための設定

コードの外（各サービスの管理画面）でしかできない設定です。公開したら一度行ってください。

1. **デプロイ用サービスアカウントの権限を絞る。** `firebase init hosting:github` が作るサービスアカウント（`github-action-<数字>@<プロジェクト ID>.iam.gserviceaccount.com`）には、デプロイに不要な権限も付きます。[Google Cloud コンソールの IAM](https://console.cloud.google.com/iam-admin/iam) でこのアカウントの鉛筆アイコンを押し、次のロールを削除します。Secrets の鍵が漏れても、全利用者のアカウント情報を見たりプログラムを動かしたりできないようにするためです。削除後に GitHub の Actions タブから Deploy を手動実行（Run workflow）し、成功することを確かめてください
   - Firebase Authentication 管理者（`roles/firebaseauth.admin`。全利用者のメールアドレスの閲覧・削除ができる）
   - Cloud Functions 開発者（`roles/cloudfunctions.developer`）
   - Cloud Run 閲覧者（`roles/run.viewer`）

   残すのは「Firebase Hosting 管理者」「Service Usage ユーザー」「API キー閲覧者」です
2. **API キーを絞る。** [Google Cloud コンソールの「認証情報」](https://console.cloud.google.com/apis/credentials)で `firebaseConfig.apiKey` と同じ値のキー（Browser key (auto created by Firebase)）を開き、次のように設定します。同じプロジェクトで他の API（Gemini API など）を有効にしたとき、公開されているこのキーで呼び出されないようにするためです。保存後、ログインと記録の保存ができることを確かめてください
   - アプリケーションの制限: 「ウェブサイト」を選び、`https://kakeibo-pocket.web.app/*`、`https://kakeibo-pocket.firebaseapp.com/*`、`https://kakeibo-app-ea14f.web.app/*`、`https://kakeibo-app-ea14f.firebaseapp.com/*`、`http://localhost:5173/*` を追加する
   - API の制限: 「キーを制限」を選び、Identity Toolkit API、Token Service API、Cloud Firestore API の 3 つにする
3. **Authentication のログイン方法は Google だけにする。** 匿名やメール／パスワードは有効にしない（ルールでも Google 以外のアカウントは拒否しています）
4. **Dependabot を有効にする。** リポジトリの Settings →「Advanced Security」（または「Code security」）で「Dependabot alerts」と「Dependabot security updates」を有効にすると、使っているパッケージに脆弱性が見つかったときに通知と修正の PR が届きます

### 悪用されたときの対処

誰でも Google アカウントでログインできるため、悪意のある利用者が自分のアカウントから大量に読み書きすると、Spark プランの 1 日の無料枠（読み取り 5 万回、書き込み 2 万回、削除 2 万回）を使い切ります。そうなると、その日は全員が記録を保存・表示できなくなり、アプリには「サーバーの利用上限に達しました」と表示されます。無料枠は太平洋時間の 0 時ごろ（日本時間の 16 時、冬は 17 時ごろ）に戻ります。次の手順で同じアカウントからの再発を防いでください。

1. **使用量を確かめる。** Firebase コンソールの **Firestore Database** →「使用量」で、読み取り・書き込み・削除の回数が急に増えていないかを見る
2. **該当するアカウントを探す。** **Authentication** →「ユーザー」で、作成日やログイン日が最近の、見覚えのないアカウントを探してユーザー UID を控える。**Firestore Database** →「データ」で `users` → その UID →「transactions」などを開き、不審な記録が大量にあることを確かめる（画面に表示した件数だけ読み取りの回数を使います）
3. **アカウントを無効にする。** **Authentication** →「ユーザー」で該当アカウントの「︙」→「アカウントを無効にする」を選ぶ。ログインし直せなくなり、ログイン中の端末も 1 時間以内（ログインの有効期限が切れたとき）に読み書きできなくなる。**アカウントは削除しないでください。** 削除すると、同じ Google アカウントでもう一度ログインして使えるようになります
4. **データを消す。** **Firestore Database** →「データ」で `users` → その UID の下の各コレクション（transactions など）を「コレクションを削除」で消し、最後に UID のドキュメントを削除する。保存容量の無料枠（1 GiB）を圧迫するので早めに消す。削除も 1 日 2 万件の無料枠に数えられるため、量が多いときは数日に分ける

別のアカウントで繰り返される場合は、Firebase App Check の導入を検討してください。今は採用していません。理由と、見直すときの条件は [docs/DESIGN.md](docs/DESIGN.md) の「セキュリティ方針」に書いています。

### AI 連携のサーバーを公開する（任意）

アプリの「AI 連携」画面から、利用者がそれぞれ自分の家計簿を Claude や Muse などの AI とつなげられるようにする、一般用の MCP サーバー（[muse-connector/src/general/](muse-connector/src/general/)）です。Cloudflare Workers と D1 の無料枠で動きます。公開しなければ、アプリに「AI 連携」は出ません。

このサーバーは、だれの記録でも読める管理者の鍵（サービスアカウント）を持ちません。つないだ本人の権限で Firestore を読み書きするので、ほかの人の記録にはデータベースのルールで届きません。詳しくは [docs/DESIGN.md](docs/DESIGN.md) の「AI 連携」に書いています。

1. 自分のプロジェクトで動かす場合は、[muse-connector/wrangler.general.jsonc](muse-connector/wrangler.general.jsonc) の `FIREBASE_PROJECT_ID` と `APP_ORIGINS`（アプリのアドレス）を書き換える
2. Cloudflare にログインし、サーバーを公開する。データベース（D1）も一緒に作られる。次からは `kakeibo-ai` という名前で同じデータベースが使われる

   ```bash
   npx -y wrangler@4.173.0 login
   npm run ai:deploy
   ```

3. データベースにテーブルを作る。[muse-connector/migrations/](muse-connector/migrations/) にファイルを足したときも、同じコマンドで反映する

   ```bash
   npm run ai:migrate
   ```

4. アプリと同じ API キー（`firebaseConfig.apiKey`）を登録する。入力を求められたら貼り付ける。登録するまで、サーバーはすべての要求を断る

   ```bash
   npm run ai:api-key
   ```

5. GitHub のリポジトリの Settings →「Secrets and variables」→「Actions」→「Variables」に、`AI_CONNECTOR_URL` という名前で、公開したときに表示されたアドレス（`https://kakeibo-ai.<サブドメイン>.workers.dev`。末尾の `/mcp` は付けない）を登録する。次にアプリを公開したときから、「AI 連携」が出る

サーバーのコードを直したときは、`npm run ai:deploy` で公開し直します（GitHub Actions からは公開されません）。

手元で試すときは、次の 3 つを別々のターミナルで動かします。エミュレーターだけを使い、本番にはつながりません。

```bash
npm run emulators
```

```bash
npm run ai:dev
```

```bash
npm run dev:emulator
```

- **すぐに止めたいとき**：Cloudflare のダッシュボードで Worker（`kakeibo-ai`）を無効にするか削除する。アプリはそのまま使える。`AI_CONNECTOR_URL` を消してアプリを公開し直すと、画面からも消える
- **利用者の合言葉が漏れたとき**：本人が「AI 連携」画面でそのつながりを解除する。解除した合言葉は、すぐに使えなくなる
- **使いすぎへの備え**：Firestore の無料枠は全員で分け合うので、AI から読み書きできる件数に 1 人 1 日の上限を付けている（[limits.js](muse-connector/src/general/limits.js)）

### 個人用のプロジェクトにも公開する

同じアプリを、自分のアカウントだけで使う別の Firebase プロジェクトにも公開できます。外部のサービスとつなぐときなど、ほかの利用者のデータと切り離しておきたい場合に使います。GitHub Actions からは公開されないので、アプリを直したら手元で公開し直してください。

1. 「Firebase の準備」の 1〜4 と 6 の手順で、個人用のプロジェクトを作る。続けて **Hosting** →「始める」を押し、既定のサイトを用意する（表示されるコマンドの実行は不要）。個人用はプロジェクトに最初からある `https://<プロジェクト ID>.firebaseapp.com/` で配信するため、「公開」の 1（サイトの追加）は不要
2. `.env.personal.example` を `.env.personal.local` という名前でコピーし、個人用のプロジェクトの `firebaseConfig` の値と、使う Google アカウントのメールアドレスを書く
3. 次のコマンドでビルドし、アプリとデータベースのルールを個人用のプロジェクトへ公開する。ルールには「書いたメールアドレスのアカウントだけ」という条件が足される（[scripts/personal-rules.mjs](scripts/personal-rules.mjs)）。本番と同じプロジェクト・サイト・API キーが書かれていると、公開せずに止まる

   ```bash
   npm run deploy:personal
   ```

4. 「セキュリティのための設定」の 2 と 3 を、個人用のプロジェクトでも行う。API キーのウェブサイトの制限は `https://<プロジェクト ID>.firebaseapp.com/*` と `https://<プロジェクト ID>.web.app/*` にする
5. 個人用のアプリに自分のアカウントでログインし、元のアプリで書き出した JSON を「アカウント・データ」→「インポート」で取り込む。「使う機能」の設定は JSON に含まれないので、選び直す

公開せずに、ビルドと設定ファイルの生成だけを確かめるときは `npm run build:personal` を使います（`.personal/` に作られ、Git には含まれません）。

### AI エージェント（Muse など）から個人用の記録を読み書きできるようにする

個人用のプロジェクトの記録を AI エージェントから使うための MCP サーバー（[muse-connector/](muse-connector/)）を、Cloudflare Workers で動かせます。はじめは記録を読むだけで、書き込み用の鍵を別に登録すると、取引の追加と訂正もできるようになります。削除はできません。このサーバーはルールの効かないサービスアカウントの鍵を使うので、つなぐのは個人用のプロジェクトだけにします。ほかの利用者の記録がある本番のプロジェクトには、上の「AI 連携のサーバー」を使います。

1. Cloudflare のアカウントを作り、ログインしてサーバーを公開する。最初の公開で `workers.dev` のサブドメインが決まる。表示されるアドレスの末尾に `/mcp` を付けたものが、サーバーのアドレスになる

   ```bash
   npx -y wrangler@4.173.0 login
   npm run muse:deploy
   ```

2. 合言葉（Bearer トークン）を作って登録する。合言葉は `muse-connector/.muse-token.local` に保存される（Git には含まれない）。登録するまで、サーバーはすべての要求を断る

   ```bash
   npm run muse:token
   ```

3. 個人用のプロジェクトを読むためのサービスアカウントを作る。[Google Cloud コンソールの「サービス アカウント」](https://console.cloud.google.com/iam-admin/serviceaccounts)で個人用のプロジェクトを選び、次の操作をする
   1. 「サービス アカウントを作成」で名前（例: `muse-reader`）を付ける。ロールは「Cloud Datastore 閲覧者」（`roles/datastore.viewer`）だけにする。サービスアカウントにはデータベースのルールが効かないので、書き込みや管理のロールは付けない
   2. 作ったアカウントの「キー」タブで、JSON 形式の鍵を新しく作ってダウンロードする

4. 鍵を登録する。登録の前に、次のことを確かめる。どれかが違うと登録しない（[scripts/muse-firestore.mjs](scripts/muse-firestore.mjs)）
   - 個人用のプロジェクトの鍵である
   - 記録を読める
   - 書き込めない

   登録したら、ダウンロードした鍵のファイルは削除する。鍵を登録するまでは、サーバーは試験用の架空のデータを返す

   ```bash
   npm run muse:firestore -- <ダウンロードした鍵のファイル>
   ```

5. AI エージェントに、サーバーのアドレスと合言葉を登録する
   - Muse の場合は、チャットでカスタムコネクターを作るよう頼む。例:「家計簿の MCP サーバーにつなぐカスタムコネクターを作ってください。URL は `https://…/mcp`、通信は Streamable HTTP、認証は Bearer トークンです。トークンはチャットに書かないので、安全な入力欄で聞いてください」
   - 合言葉はチャットに貼らず、専用の入力欄に入れる

#### 記録を追加・訂正できるようにする（任意）

書き込みには、読むための鍵とは別のサービスアカウントの鍵を使います。鍵を登録すると、つないだ AI エージェントに、選べるカテゴリと支払い方法を調べる・取引を追加する・取引を訂正するツールが増えます。同じ合言葉でつないだ AI エージェントは、どれも書き込めるようになります。

1. 書き込むためのサービスアカウントを作る。上の手順 3 と同じように、名前（例: `muse-writer`）を付け、ロールは「Cloud Datastore ユーザー」（`roles/datastore.user`）だけにして、JSON 形式の鍵をダウンロードする
2. 鍵を登録する。登録の前に、個人用のプロジェクトの鍵であること・読めること・書き込めることを確かめる（何も書き換えない）。登録したら、ダウンロードした鍵のファイルは削除する

   ```bash
   npm run muse:firestore-writer -- <ダウンロードした鍵のファイル>
   ```

3. AI エージェントに新しいツールが出てこないときは、コネクターをつなぎ直す

サービスアカウントにはデータベースのルールが効かないので、金額・日付・カテゴリなどはサーバーが確かめてから書き込みます。次のことは家計簿アプリで行います。

- 記録の削除と、収入と支出の入れ替え
- 給料と定期支出の記録（AI エージェントから追加した記録は、見込みと突き合わされない）
- 支払月を明細に合わせて変えたカードの記録の、日付と支払い方法の変更

読むだけに戻すときは、書き込み用の鍵を消します。

```bash
npx -y wrangler@4.173.0 secret delete FIREBASE_WRITER_SERVICE_ACCOUNT --config muse-connector/wrangler.jsonc
```

#### 漏れたとき・やめるとき

- **合言葉が漏れたとき**：書き込み用の鍵を登録していると、記録を書き換えられるおそれもある。`npm run muse:token` で作り直す。前の合言葉は使えなくなるので、AI エージェントにも新しい合言葉を登録し直す
- **鍵が漏れたとき**：サービスアカウントの「キー」タブでその鍵を削除する。新しく作った鍵を `npm run muse:firestore`（書き込み用は `npm run muse:firestore-writer`）で登録し直す
- **使うのをやめるとき**：Cloudflare のダッシュボードで Worker（`kakeibo-muse`）を削除し、サービスアカウントも削除する

手元で試すときは、`muse-connector/.dev.vars` に `MCP_TOKEN=<32 文字以上の合言葉>` を書いてから `npm run muse:dev` を実行します。アドレスは `http://localhost:8787/mcp` で、鍵を書かなければ架空のデータを返します。テストは `npm run test:muse` で実行します。

設計の詳細は [docs/DESIGN.md](docs/DESIGN.md) を参照してください。

## 技術構成

React 18 / TypeScript / Vite / Firebase（Authentication・Cloud Firestore）/ Recharts / React Router

静的サイトとして Firebase Hosting で配信し、データの保存とログインにも Firebase を使います。AI 連携のサーバーだけは Cloudflare Workers と D1 で動きます。Content Security Policy で通信先を Firebase の API と AI 連携のサーバーだけに限定しており、依存パッケージに不正なコードが混入しても他の宛先へデータを送れないようにしています。

## ライセンス

MIT License — [LICENSE](LICENSE) を参照してください。
