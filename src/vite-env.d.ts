/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_AUTH_DOMAIN?: string;
  readonly VITE_FIREBASE_PROJECT_ID?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
  readonly VITE_FIREBASE_EMULATORS?: string;
  /** AI 連携のサーバーのアドレス。無ければ AI 連携を出さない (src/aiConnector.ts) */
  readonly VITE_AI_CONNECTOR_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
