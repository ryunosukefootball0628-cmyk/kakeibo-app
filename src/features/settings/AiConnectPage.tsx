import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createAiConnection,
  listAiConnections,
  MCP_URL,
  removeAiConnection,
  type AiConnection,
} from '../../aiConnector';
import { useUser } from '../../auth/session';
import { describeError } from '../../db/syncStatus';

type Service = 'claude' | 'muse' | 'other';

const SERVICES: { id: Service; label: string }[] = [
  { id: 'claude', label: 'Claude（Duet でも使えます）' },
  { id: 'muse', label: 'Muse' },
  { id: 'other', label: 'そのほかの AI' },
];

const DEFAULT_NAMES: Record<Service, string> = { claude: 'Claude', muse: 'Muse', other: '' };

const MUSE_REQUEST = `家計簿の MCP サーバーにつなぐカスタムコネクターを作ってください。URL は ${MCP_URL} 、通信は Streamable HTTP、認証は Bearer トークンです。トークンはチャットに書かないので、安全な入力欄で聞いてください。`;

const dateTimeFormat = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const formatDateTime = (iso: string) => dateTimeFormat.format(new Date(iso));

/** コピーして使う値。スマホでも全体が見えるよう折り返す。ボタンでコピーできないときは、全体を選んだ状態にする */
function CopyField({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState('');
  const field = useRef<HTMLElement>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setMessage('コピーしました');
    } catch {
      if (field.current) window.getSelection()?.selectAllChildren(field.current);
      setMessage('選んだ文字をコピーしてください');
    }
  };

  return (
    <div className="copy-field">
      <div className="muted">{label}</div>
      <code ref={field}>{value}</code>
      <div className="row">
        <button type="button" onClick={copy} aria-label={`${label}をコピー`}>
          コピー
        </button>
        <span className="muted" role="status">
          {message}
        </span>
      </div>
    </div>
  );
}

/**
 * Claude への登録の手順。iPhone の Claude アプリでは、カスタムコネクタの追加画面にアドレスと名前の欄しか無く、
 * 合言葉を登録できない (2026-12 に確認)。追加はブラウザの claude.ai でしてもらう
 */
function ClaudeSetupSteps({ token }: { token: string }) {
  return (
    <>
      <p>
        1. <strong>ブラウザで claude.ai を開き</strong>、ふだん Claude（Duet）で使っているアカウントでログインします。iPhone の
        Claude アプリには合言葉を入れる欄が無いので、アプリからは登録できません。
      </p>
      <p>2. 「カスタマイズ」→「コネクタ」でカスタムコネクタを追加し、サーバーのアドレスを貼り付けて進みます。</p>
      <CopyField label="サーバーのアドレス" value={MCP_URL} />
      <p>
        3. サインイン方法（認証）で「API key」を選んで合言葉を貼り付け、「Send as」は「Authorization: Bearer」にして追加します。
        <strong>チャットの文には書かないでください。</strong>
      </p>
      <CopyField label="合言葉" value={token} />
      <p>
        4. 「今月の支出を教えて」のように聞いて、家計簿の記録が返ってくればつながっています。登録したあとは、スマホの Claude
        アプリや Duet からも使えます。
      </p>
      <details className="pay-details">
        <summary>つながらないとき</summary>
        <ul className="plain-notes">
          <li>
            「サインインサービスに登録できませんでした」と出たときは、合言葉が登録されていません。Claude
            でそのコネクタを削除し、ブラウザの claude.ai で追加し直してください。追加したあとに、合言葉だけを足すことはできません。
          </li>
          <li>「API key」が見つからないときは、パソコンのブラウザでお試しください。</li>
          <li>Claude の無料プランで追加できるカスタムコネクタは 1 つまでです。ほかのものを追加してあると、家計簿は追加できません。</li>
        </ul>
      </details>
    </>
  );
}

function SetupSteps({ service, token }: { service: Service; token: string }) {
  if (service === 'claude') return <ClaudeSetupSteps token={token} />;
  if (service === 'muse') {
    return (
      <>
        <p>1. 次の文を Muse のチャットに送り、コネクターを作ってもらいます。</p>
        <CopyField label="Muse に送る文" value={MUSE_REQUEST} />
        <p>
          2. Muse が専用の入力欄を出したら、合言葉を貼り付けます。<strong>チャットの文には書かないでください。</strong>
        </p>
        <CopyField label="合言葉" value={token} />
        <p>3. 「今月の支出を教えて」のように聞いて、家計簿の記録が返ってくればつながっています。</p>
      </>
    );
  }
  return (
    <>
      <p>1. お使いの AI の設定で、MCP サーバー（Streamable HTTP）を追加し、サーバーのアドレスを貼り付けます。</p>
      <CopyField label="サーバーのアドレス" value={MCP_URL} />
      <p>
        2. 認証は Bearer トークンにし、合言葉を貼り付けます。
        <strong>チャットの文には書かないでください。</strong>
      </p>
      <CopyField label="合言葉" value={token} />
      <p>3. 「今月の支出を教えて」のように聞いて、家計簿の記録が返ってくればつながっています。</p>
    </>
  );
}

export default function AiConnectPage() {
  const user = useUser();
  const [connections, setConnections] = useState<AiConnection[] | null>(null);
  const [service, setService] = useState<Service>('claude');
  const [name, setName] = useState(DEFAULT_NAMES.claude);
  const [canWrite, setCanWrite] = useState(true);
  const [created, setCreated] = useState<{ service: Service; token: string; id: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setConnections(await listAiConnections(user));
    } catch (e) {
      setError(describeError(e));
    }
  }, [user]);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (task: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      await task();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const chooseService = (next: Service) => {
    setService(next);
    setName(DEFAULT_NAMES[next]);
  };

  const handleCreate = () =>
    run(async () => {
      const { token, connection } = await createAiConnection(user, { name: name.trim(), canWrite });
      setCreated({ service, token, id: connection.id });
      setConnections((current) => [...(current ?? []), connection]);
    });

  const handleRemove = (connection: AiConnection) => {
    if (!window.confirm(`「${connection.name}」のつながりを解除しますか? この合言葉では、家計簿を使えなくなります。`)) {
      return;
    }
    return run(async () => {
      await removeAiConnection(user, connection.id);
      if (created?.id === connection.id) setCreated(null);
      await load();
    });
  };

  return (
    <>
      <h1>AI 連携</h1>
      <p className="muted">
        Claude や Muse などの AI から、この家計簿を使えるようにします。「先月の食費はいくら?」と聞いたり、「ランチ 800
        円を現金で記録して」と頼んだりできます。
      </p>

      {error && (
        <div className="card" role="alert">
          <span className="expense">{error}</span>
        </div>
      )}

      {created ? (
        <div className="card">
          <h2>AI に登録する</h2>
          <p className="notice">
            合言葉が表示されるのは今だけです。登録が終わるまで、この画面を閉じないでください。合言葉を知っている人は
            {connections?.find((c) => c.id === created.id)?.canWrite ? 'あなたの記録を読み書き' : 'あなたの記録を読むことが'}
            できるので、ほかの人に教えないでください。
          </p>
          <SetupSteps service={created.service} token={created.token} />
          <button className="primary" onClick={() => setCreated(null)}>
            登録が終わったので閉じる
          </button>
        </div>
      ) : (
        <>
          <div className="card">
            <h2>つなぐ前に</h2>
            <ul className="plain-notes">
              <li>
                つないだ AI には、聞いた内容に応じて、取引の日付・金額・カテゴリ・支払い方法・メモが送られます。送られた記録の扱いは、その
                AI の会社の決まりに従います。
              </li>
              <li>AI ができるのは、記録を読むことと、取引の追加・訂正だけです。削除はできません。</li>
              <li>AI は間違えることがあります。追加・訂正を頼んだあとは、取引一覧で確かめてください。</li>
              <li>AI から読み書きできる件数には、1 日の上限があります。達しても、アプリはふだんどおり使えます。</li>
              <li>つながりは、いつでもこの画面で解除できます。この端末でログアウトしても、つながりは残ります。</li>
            </ul>
          </div>

          <form
            className="card"
            onSubmit={(e) => {
              e.preventDefault();
              handleCreate();
            }}
          >
            <h2>新しくつなぐ</h2>
            <div className="form-grid">
              <label className="field">
                つなぐ AI
                <select value={service} onChange={(e) => chooseService(e.target.value as Service)}>
                  {SERVICES.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                一覧に表示する名前
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={50} required />
              </label>
            </div>
            <fieldset className="choice-group">
              <legend>AI ができること</legend>
              <label className="choice">
                <input type="radio" name="access" checked={canWrite} onChange={() => setCanWrite(true)} />
                <span>読み取りと、取引の追加・訂正</span>
              </label>
              <label className="choice">
                <input type="radio" name="access" checked={!canWrite} onChange={() => setCanWrite(false)} />
                <span>読み取りだけ</span>
              </label>
            </fieldset>
            {service === 'claude' && (
              <div className="notice" style={{ margin: '1rem 0 0' }}>
                <ul className="plain-notes">
                  <li>
                    登録は、<strong>ブラウザで開いた claude.ai</strong> で行います。iPhone の Claude
                    アプリからは登録できません。合言葉を貼り付けられるよう、この画面も登録に使う端末で開いてください。
                  </li>
                  <li>
                    会社などの Team・Enterprise
                    プランには登録しないでください。合言葉がメンバーで共有され、ほかの人もあなたの記録を使えるようになります。
                  </li>
                </ul>
              </div>
            )}
            <button className="primary" type="submit" disabled={busy || !name.trim()} style={{ marginTop: '1rem' }}>
              {busy ? '準備中…' : '合言葉を作る'}
            </button>
          </form>
        </>
      )}

      <div className="card">
        <h2>つないでいる AI</h2>
        {connections === null ? (
          <p className="muted">{error ? '読み込めませんでした。' : '読み込み中…'}</p>
        ) : connections.length === 0 ? (
          <p className="muted">まだありません。</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名前</th>
                  <th>できること</th>
                  <th>作った日時</th>
                  <th>最後に使った日時</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {connections.map((connection) => (
                  <tr key={connection.id}>
                    <td>{connection.name}</td>
                    <td>{connection.canWrite ? '読み取り・追加・訂正' : '読み取りだけ'}</td>
                    <td>{formatDateTime(connection.createdAt)}</td>
                    <td>{connection.lastUsedAt ? formatDateTime(connection.lastUsedAt) : 'まだ使っていません'}</td>
                    <td>
                      <button className="danger small" onClick={() => handleRemove(connection)} disabled={busy}>
                        解除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!created && connections?.some((connection) => !connection.lastUsedAt) && (
          <p className="muted">
            「まだ使っていません」のままなら、AI への登録が終わっていないかもしれません。合言葉はもう一度表示できないので、解除してから、新しくつなぎ直してください。
          </p>
        )}
      </div>
    </>
  );
}
