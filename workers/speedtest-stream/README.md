# speedtest-stream Worker

Wi-Fi診断ページが回線を飽和させるためのダミーデータを配信する Worker。
アプリサーバーから配信すると1回で最大340MB程度の送信帯域を使うため、ここに分けている。

1ストリームあたり 12.5MB/s にペーシングし、1レスポンスの上限は128MiB。
診断ページは3ストリームを9秒開く。

## 設定

環境変数:

- `SPEEDTEST_SECRET` — トークン検証用の共有シークレット（secret として登録する）
- `ALLOWED_ORIGINS` — 読み取りを許可する Origin。カンマ区切り。
  例: `https://your-app.example.com`

アプリサーバー側には次の2つを設定する。未設定の場合は診断ページが
従来通りアプリサーバーの `/api/speedtest/stream` を使う。

- `SPEEDTEST_WORKER_URL` — この Worker のURL
- `SPEEDTEST_WORKER_SECRET` — `SPEEDTEST_SECRET` と同じ値

## トークン

アプリサーバーの `GET /api/speedtest/stream-token` が60秒有効なトークンを発行し、
ブラウザは `?token=...` を付けてこの Worker からダウンロードする。
形式は `base64url(payload).base64url(hmac-sha256(payload))` で、
payload は `{"exp":<unix秒>,"nonce":"..."}`。

トークンがない、期限切れ、改竄されたものは403。
Origin ヘッダがある場合は `ALLOWED_ORIGINS` に含まれるものだけ許可する。

## デプロイ

`worker.js` を単体でデプロイする。ビルドは不要。
