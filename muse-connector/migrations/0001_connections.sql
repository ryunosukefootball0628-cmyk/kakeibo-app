-- 一般用のサーバー (src/general/) が使う D1 のテーブル

-- 利用者がアプリの「AI 連携」で作ったつながり。合言葉そのものは保存しない
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  -- 合言葉の SHA-256。受け取った合言葉がどのつながりのものかを調べるのに使う
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- 1 なら記録の追加・訂正もできる
  can_write INTEGER NOT NULL,
  -- Firebase のリフレッシュトークンを、合言葉から作った鍵で暗号化したもの
  sealed_refresh_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX connections_uid ON connections (uid);

-- 利用者ごとの、その日に AI から読み書きした件数。日が変わったら 0 から数え直す
CREATE TABLE daily_usage (
  uid TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  reads INTEGER NOT NULL,
  writes INTEGER NOT NULL
);
