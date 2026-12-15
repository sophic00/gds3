export interface TokenCacheEntry {
  accessToken: string;
  expiresAt: number;
}

const EXPIRY_MARGIN_MS = 60_000;
const MAX_ATTEMPTS = 3;

const tokenCache = new Map<string, TokenCacheEntry>();
const inFlight = new Map<string, Promise<string>>();

export class TokenRefreshError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "TokenRefreshError";
  }
}

export interface TokenProviderOptions {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GoogleTokenProvider {
  private readonly cacheKey: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: TokenProviderOptions) {
    this.cacheKey = `${opts.tokenUrl}|${opts.clientId}|${opts.refreshToken}`;
    this.now = opts.now ?? (() => Date.now());
    this.sleep = opts.sleep ?? defaultSleep;
  }

  invalidate(): void {
    tokenCache.delete(this.cacheKey);
  }

  async getAccessToken(): Promise<string> {
    const cached = tokenCache.get(this.cacheKey);
    if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > this.now()) {
      return cached.accessToken;
    }

    const pending = inFlight.get(this.cacheKey);
    if (pending) {
      return pending;
    }

    const promise = this.refreshWithRetry().finally(() => {
      inFlight.delete(this.cacheKey);
    });
    inFlight.set(this.cacheKey, promise);
    return promise;
  }

  private async refreshWithRetry(): Promise<string> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const body = new URLSearchParams({
          client_id: this.opts.clientId,
          client_secret: this.opts.clientSecret,
          refresh_token: this.opts.refreshToken,
          grant_type: "refresh_token",
        });
        const resp = await fetch(this.opts.tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
        });

        if (!resp.ok) {
          const text = await resp.text().catch(() => "");
          const retryable = resp.status === 429 || resp.status >= 500;
          throw new TokenRefreshError(
            resp.status,
            `Google OAuth token refresh failed (${resp.status}): ${text.slice(0, 200)}`,
            retryable,
          );
        }

        const data = (await resp.json()) as {
          access_token?: unknown;
          expires_in?: unknown;
        };
        if (typeof data.access_token !== "string" || data.access_token.length === 0) {
          throw new TokenRefreshError(502, "Google OAuth response missing access_token", false);
        }
        const expiresInSec =
          typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
            ? data.expires_in
            : 3600;
        const entry: TokenCacheEntry = {
          accessToken: data.access_token,
          expiresAt: this.now() + expiresInSec * 1000,
        };
        tokenCache.set(this.cacheKey, entry);
        return entry.accessToken;
      } catch (err) {
        lastError = err;
        const retryable =
          err instanceof TokenRefreshError ? err.retryable : true;
        if (!retryable || attempt === MAX_ATTEMPTS) {
          throw err;
        }
        await this.sleep(150 * Math.pow(2, attempt - 1));
      }
    }
    throw lastError;
  }
}

export function clearTokenCacheForTests(): void {
  tokenCache.clear();
  inFlight.clear();
}
