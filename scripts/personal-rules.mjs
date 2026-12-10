// 個人用の Firebase プロジェクトへ反映するデータベースのルールを作る。
// firestore.rules の本人確認 (isOwner) に「決めた 1 つの Google アカウントだけ」の条件を足す。
// 本番のルールはそのまま使い、個人用に公開するとき (scripts/prepare-personal.mjs) にだけ足す。
// tests/firestore.personal-rules.test.mjs でも同じ関数で作ったルールを検証する。

/** isOwner の最後の条件。ここに個人用の条件をつなげる */
const ANCHOR = "&& request.auth.token.firebase.sign_in_provider == 'google.com';";

/**
 * メールアドレスはルールの文字列にそのまま埋め込むため、引用符や空白などの記号を含むものは
 * 受け付けない (ルールの条件を書き換えられないようにする)
 */
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export function isValidEmail(email) {
  return typeof email === 'string' && EMAIL.test(email);
}

/**
 * Google のメールアドレスは大文字・小文字を区別しないので、小文字にそろえて比べる。
 * 確認済みでないメールアドレスは、同じ文字列でも本人のものとは限らないので拒否する。
 */
export function ownerOnlyRules(rules, email) {
  if (!isValidEmail(email)) {
    throw new Error(`メールアドレスの形式が正しくありません: ${email}`);
  }
  const count = rules.split(ANCHOR).length - 1;
  if (count !== 1) {
    throw new Error(
      `firestore.rules に「${ANCHOR}」が ${count} か所あります (isOwner の 1 か所の想定)。` +
        'isOwner を書き換えたときは scripts/personal-rules.mjs も合わせてください',
    );
  }
  const condition = [
    "&& request.auth.token.firebase.sign_in_provider == 'google.com'",
    '        // 個人用: 決めたアカウントだけが使える (scripts/personal-rules.mjs が追加)',
    '        && request.auth.token.email_verified == true',
    `        && request.auth.token.email.lower() == '${email.toLowerCase()}';`,
  ].join('\n');
  // 置き換え後の文字列の $ が特別扱いされないよう、関数で渡す
  return rules.replace(ANCHOR, () => condition);
}
