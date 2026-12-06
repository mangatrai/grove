/// <reference types="vite/client" />

/** frontend/package.json version, injected by `define` in vite.config.ts. */
declare const __APP_VERSION__: string;

interface ImportMetaEnv {
  readonly VITE_DEV_SIGNIN_EMAIL?: string;
  readonly VITE_DEV_SIGNIN_PASSWORD?: string;
  readonly VITE_PROXY_API?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
