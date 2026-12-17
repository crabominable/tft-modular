export type PublicMultiplayerConfig = {
  apiBaseUrl: string;
  issuer: string;
  clientId: string;
  audience?: string;
  resultPublicKeyHex: string;
  scopes: string[];
};

export type PublicConfigStatus =
  | { configured: true; config: PublicMultiplayerConfig }
  | { configured: false; reason: string };

const AUTH_STORAGE_KEY = "abu.public-auth.session.v1";
const PKCE_STATE_KEY = "abu.public-auth.pkce.v1";
const DISCOVERY_CACHE_MS = 60 * 60 * 1000;

type DiscoveryDocument = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
};

type StoredAuth = {
  accessToken: string;
  expiresAt: number;
};

type StoredPkce = {
  state: string;
  verifier: string;
  redirectUri: string;
};

function requiredHttpsUrl(value: string, field: string, allowPath: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(field + " precisa ser uma URL válida.");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(field + " precisa usar HTTPS e não pode incluir credenciais, query ou fragmento.");
  }
  if (!allowPath && url.pathname !== "/" && url.pathname !== "") {
    throw new Error(field + " deve apontar para a origem, sem caminho.");
  }
  url.pathname = allowPath ? url.pathname.replace(/\/+$/, "") : "";
  return url.toString().replace(/\/$/, "");
}

export function publicMultiplayerConfigFromEnv(): PublicConfigStatus {
  const env = import.meta.env;
  const matchmakingEnabled = typeof env.VITE_ABU_PUBLIC_MATCHMAKING_ENABLED === "string"
    && env.VITE_ABU_PUBLIC_MATCHMAKING_ENABLED.trim().toLowerCase() === "true";
  if (!matchmakingEnabled) {
    return {
      configured: false,
      reason: "Partidas públicas continuam em staging até o ambiente liberar o matchmaking.",
    };
  }
  const apiBaseUrl = env.VITE_ABU_PUBLIC_API_URL?.trim();
  const issuer = env.VITE_ABU_OIDC_ISSUER?.trim();
  const clientId = env.VITE_ABU_OIDC_CLIENT_ID?.trim();
  if (!apiBaseUrl || !issuer || !clientId) {
    return {
      configured: false,
      reason: "Login e partidas públicas aguardam a configuração do servidor ABU.",
    };
  }
  try {
    const configuredScopes = env.VITE_ABU_OIDC_SCOPES;
    const scopesSource = (typeof configuredScopes === "string" ? configuredScopes.trim() : "") || "openid profile";
    const scopes = scopesSource
      .split(/\s+/)
      .filter((scope): scope is string => typeof scope === "string" && scope.length > 0);
    const configuredResultKey = typeof env.VITE_ABU_RESULT_PUBLIC_KEY === "string"
      ? env.VITE_ABU_RESULT_PUBLIC_KEY.trim().toLowerCase()
      : "";
    if (!/^[0-9a-f]{64}$/.test(configuredResultKey)) {
      throw new Error("VITE_ABU_RESULT_PUBLIC_KEY deve conter 32 bytes em hexadecimal.");
    }
    if (!scopes.includes("openid")) scopes.unshift("openid");
    return {
      configured: true,
      config: {
        apiBaseUrl: requiredHttpsUrl(apiBaseUrl, "VITE_ABU_PUBLIC_API_URL", false),
        issuer: requiredHttpsUrl(issuer, "VITE_ABU_OIDC_ISSUER", true),
        clientId,
        audience: env.VITE_ABU_OIDC_AUDIENCE?.trim() || undefined,
        resultPublicKeyHex: configuredResultKey,
        scopes: [...new Set(scopes)],
      },
    };
  } catch (error) {
    return {
      configured: false,
      reason: error instanceof Error ? error.message : "A configuração online é inválida.",
    };
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function randomUrlSafe(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function redirectUri(): string {
  return window.location.origin + window.location.pathname;
}

export class PublicAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicAuthError";
  }
}

/** Browser OIDC Authorization Code + PKCE client; no client secret is stored here. */
export class PublicAuthClient {
  private discoveryCache: { value: DiscoveryDocument; expiresAt: number } | null = null;
  private readonly config: PublicMultiplayerConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: PublicMultiplayerConfig,
    fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  isAuthenticated(): boolean {
    return this.readSession() !== null;
  }

  async beginLogin(): Promise<never> {
    const discovery = await this.discovery();
    const state = randomUrlSafe();
    const verifier = randomUrlSafe();
    const challenge = encodeBase64Url(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
    );
    const callback = redirectUri();
    this.storePkce({ state, verifier, redirectUri: callback });
    const authorization = new URL(discovery.authorization_endpoint);
    if (authorization.protocol !== "https:") {
      throw new PublicAuthError("O provedor OIDC informou um endpoint sem HTTPS.");
    }
    authorization.searchParams.set("response_type", "code");
    authorization.searchParams.set("client_id", this.config.clientId);
    authorization.searchParams.set("redirect_uri", callback);
    authorization.searchParams.set("scope", this.config.scopes.join(" "));
    authorization.searchParams.set("state", state);
    authorization.searchParams.set("code_challenge", challenge);
    authorization.searchParams.set("code_challenge_method", "S256");
    if (this.config.audience) authorization.searchParams.set("audience", this.config.audience);
    window.location.assign(authorization.toString());
    return new Promise<never>(() => undefined);
  }

  /** Completes the PKCE callback once; returns false when the URL is not a callback. */
  async completeRedirect(): Promise<boolean> {
    const callback = new URL(window.location.href);
    const code = callback.searchParams.get("code");
    const returnedState = callback.searchParams.get("state");
    const providerError = callback.searchParams.get("error");
    if (!code && !providerError) return false;
    const pkce = this.readPkce();
    this.clearPkce();
    try {
      if (providerError) {
        const safeDescription = callback.searchParams.get("error_description");
        throw new PublicAuthError(safeDescription || "O provedor de login cancelou a autenticação.");
      }
      if (!code || !returnedState || !pkce || returnedState !== pkce.state) {
        throw new PublicAuthError("A resposta do login não corresponde à sessão PKCE iniciada.");
      }
      const discovery = await this.discovery();
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: this.config.clientId,
        code,
        redirect_uri: pkce.redirectUri,
        code_verifier: pkce.verifier,
      });
      const response = await this.fetchImpl(discovery.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        credentials: "omit",
        cache: "no-store",
      });
      if (!response.ok) throw new PublicAuthError("O provedor OIDC não concluiu a troca do código.");
      const payload: unknown = await response.json();
      if (typeof payload !== "object" || payload === null) throw new PublicAuthError("A resposta OIDC está incompleta.");
      const token = Reflect.get(payload, "access_token");
      const tokenType = Reflect.get(payload, "token_type");
      const expiresIn = Reflect.get(payload, "expires_in");
      if (
        typeof token !== "string"
        || token.length === 0
        || token.length > 8192
        || typeof tokenType !== "string"
        || tokenType.toLowerCase() !== "bearer"
        || typeof expiresIn !== "number"
        || !Number.isFinite(expiresIn)
        || expiresIn <= 0
        || expiresIn > 24 * 60 * 60
      ) {
        throw new PublicAuthError("O provedor OIDC retornou um token de acesso inválido.");
      }
      this.storeSession({
        accessToken: token,
        expiresAt: Date.now() + Math.max(0, expiresIn - 30) * 1000,
      });
      return true;
    } finally {
      callback.searchParams.delete("code");
      callback.searchParams.delete("state");
      callback.searchParams.delete("error");
      callback.searchParams.delete("error_description");
      window.history.replaceState(window.history.state, "", callback.toString());
    }
  }

  async accessToken(): Promise<string> {
    const session = this.readSession();
    if (!session) throw new PublicAuthError("Entre novamente para continuar.");
    return session.accessToken;
  }

  logout(): void {
    try {
      sessionStorage.removeItem(AUTH_STORAGE_KEY);
      sessionStorage.removeItem(PKCE_STATE_KEY);
    } catch {
      // The memory-only token disappears when the document reloads.
    }
  }

  private async discovery(): Promise<DiscoveryDocument> {
    if (this.discoveryCache && this.discoveryCache.expiresAt > Date.now()) {
      return this.discoveryCache.value;
    }
    const discoveryUrl = this.config.issuer + "/.well-known/openid-configuration";
    let response: Response;
    try {
      response = await this.fetchImpl(discoveryUrl, {
        headers: { accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
      });
    } catch {
      throw new PublicAuthError("Não foi possível acessar a descoberta OIDC.");
    }
    if (!response.ok) throw new PublicAuthError("O endpoint de descoberta OIDC não respondeu.");
    const value: unknown = await response.json();
    if (typeof value !== "object" || value === null) throw new PublicAuthError("A descoberta OIDC é inválida.");
    const returnedIssuer = Reflect.get(value, "issuer");
    const authorizationEndpoint = Reflect.get(value, "authorization_endpoint");
    const tokenEndpoint = Reflect.get(value, "token_endpoint");
    if (returnedIssuer !== this.config.issuer || typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string") {
      throw new PublicAuthError("A descoberta OIDC não corresponde ao issuer configurado.");
    }
    for (const endpoint of [authorizationEndpoint, tokenEndpoint]) {
      if (new URL(endpoint).protocol !== "https:") throw new PublicAuthError("Endpoints OIDC precisam usar HTTPS.");
    }
    const document = {
      issuer: returnedIssuer as string,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
    };
    this.discoveryCache = { value: document, expiresAt: Date.now() + DISCOVERY_CACHE_MS };
    return document;
  }

  private storeSession(session: StoredAuth): void {
    try {
      sessionStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    } catch {
      throw new PublicAuthError("O navegador não permitiu guardar a sessão de login desta aba.");
    }
  }

  private readSession(): StoredAuth | null {
    try {
      const raw = sessionStorage.getItem(AUTH_STORAGE_KEY);
      if (!raw) return null;
      const value: unknown = JSON.parse(raw);
      if (
        typeof value !== "object"
        || value === null
        || typeof Reflect.get(value, "accessToken") !== "string"
        || typeof Reflect.get(value, "expiresAt") !== "number"
        || Reflect.get(value, "expiresAt") <= Date.now()
      ) {
        sessionStorage.removeItem(AUTH_STORAGE_KEY);
        return null;
      }
      return value as StoredAuth;
    } catch {
      return null;
    }
  }

  private storePkce(value: StoredPkce): void {
    try {
      sessionStorage.setItem(PKCE_STATE_KEY, JSON.stringify(value));
    } catch {
      throw new PublicAuthError("O navegador não permitiu iniciar a sessão PKCE nesta aba.");
    }
  }

  private readPkce(): StoredPkce | null {
    try {
      const value: unknown = JSON.parse(sessionStorage.getItem(PKCE_STATE_KEY) ?? "null");
      if (typeof value !== "object" || value === null) return null;
      const state = Reflect.get(value, "state");
      const verifier = Reflect.get(value, "verifier");
      const redirectUri = Reflect.get(value, "redirectUri");
      return typeof state === "string" && typeof verifier === "string" && typeof redirectUri === "string"
        ? { state, verifier, redirectUri }
        : null;
    } catch {
      return null;
    }
  }

  private clearPkce(): void {
    try { sessionStorage.removeItem(PKCE_STATE_KEY); } catch { /* no token is retained here */ }
  }
}
