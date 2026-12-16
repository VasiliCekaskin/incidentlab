/// <reference types="vite/client" />

/** Set at build time from the GitHub repository and its variables (see deploy.yml). All optional. */
interface ImportMetaEnv {
  readonly VITE_REPO_URL?: string
  readonly VITE_OWNER_NAME?: string
  readonly VITE_OWNER_URL?: string
  readonly VITE_IMPRINT_URL?: string
  readonly VITE_PRIVACY_URL?: string
}
