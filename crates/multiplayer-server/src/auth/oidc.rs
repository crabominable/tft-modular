use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use reqwest::redirect::Policy;
use reqwest::{Client, Url};
use serde::Deserialize;
use tokio::sync::{Mutex, RwLock};

/// Configuration for OIDC public authentication service.
#[derive(Clone, Debug)]
pub struct OidcConfig {
    /// Fixed expected issuer URL (must be HTTPS).
    pub issuer: String,
    /// Fixed expected audience identifier.
    pub audience: String,
    /// OAuth client allowed to present access tokens for this audience.
    pub expected_client_id: String,
    /// Maximum allowed HTTP response body size in bytes.
    pub max_body_bytes: usize,
    /// Maximum allowed JWT token length in bytes.
    pub max_token_bytes: usize,
    /// HTTP request timeout for OIDC and JWKS endpoints.
    pub request_timeout: Duration,
    /// HTTP connect timeout.
    pub connect_timeout: Duration,
    /// Time-to-live for cached JWKS keys.
    pub jwks_ttl: Duration,
    /// Minimum cooldown between unknown-key refreshes and retries after a failed refresh.
    pub refresh_cooldown: Duration,
    /// Permitted clock skew in seconds for expiration validation.
    pub leeway_seconds: u64,
}

impl OidcConfig {
    pub const DEFAULT_MAX_BODY_BYTES: usize = 1024 * 1024; // 1 MB
    pub const DEFAULT_MAX_TOKEN_BYTES: usize = 8192; // 8 KB
    pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
    pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
    pub const DEFAULT_JWKS_TTL: Duration = Duration::from_secs(3600); // 1 hour
    pub const DEFAULT_REFRESH_COOLDOWN: Duration = Duration::from_secs(30); // 30 seconds
    pub const DEFAULT_LEEWAY_SECONDS: u64 = 60; // 60 seconds

    pub fn new(issuer: impl Into<String>, audience: impl Into<String>) -> Self {
        Self {
            issuer: issuer.into(),
            audience: audience.into(),
            expected_client_id: String::new(),
            max_body_bytes: Self::DEFAULT_MAX_BODY_BYTES,
            max_token_bytes: Self::DEFAULT_MAX_TOKEN_BYTES,
            request_timeout: Self::DEFAULT_REQUEST_TIMEOUT,
            connect_timeout: Self::DEFAULT_CONNECT_TIMEOUT,
            jwks_ttl: Self::DEFAULT_JWKS_TTL,
            refresh_cooldown: Self::DEFAULT_REFRESH_COOLDOWN,
            leeway_seconds: Self::DEFAULT_LEEWAY_SECONDS,
        }
    }

    pub fn with_expected_client_id(mut self, client_id: impl Into<String>) -> Self {
        self.expected_client_id = client_id.into();
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    pub fn with_max_body_bytes(mut self, max_bytes: usize) -> Self {
        self.max_body_bytes = max_bytes;
        self
    }

    pub fn with_max_token_bytes(mut self, max_bytes: usize) -> Self {
        self.max_token_bytes = max_bytes;
        self
    }

    pub fn with_jwks_ttl(mut self, ttl: Duration) -> Self {
        self.jwks_ttl = ttl;
        self
    }

    pub fn with_refresh_cooldown(mut self, cooldown: Duration) -> Self {
        self.refresh_cooldown = cooldown;
        self
    }

    pub fn with_leeway_seconds(mut self, leeway_seconds: u64) -> Self {
        self.leeway_seconds = leeway_seconds;
        self
    }
}

/// Represents an authenticated user identity extracted from a validated OIDC access token.
#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct AuthenticatedIdentity {
    pub issuer: String,
    pub subject: String,
}

impl AuthenticatedIdentity {
    pub fn new(issuer: impl Into<String>, subject: impl Into<String>) -> Self {
        Self {
            issuer: issuer.into(),
            subject: subject.into(),
        }
    }

    pub fn issuer(&self) -> &str {
        &self.issuer
    }

    pub fn subject(&self) -> &str {
        &self.subject
    }
}

/// Typed authentication errors without sensitive credential or token data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OidcError {
    InvalidConfiguration,
    InvalidIssuerUrl,
    InsecureUrl,
    DiscoveryFailed,
    IssuerMismatch,
    InvalidJwksUri,
    JwksFetchFailed,
    InvalidJwks,
    Network,
    ResponseBodyTooLarge,
    TokenTooLarge,
    EmptyToken,
    InvalidTokenFormat,
    InvalidTokenHeader,
    InvalidTokenType,
    UnsupportedAlgorithm,
    MissingKeyId,
    KeyNotFound,
    InvalidSignature,
    TokenExpired,
    InvalidClaims,
    MissingSubject,
    MissingTokenId,
    KeyAlgorithmMismatch,
    HttpClientInitFailed,
}

impl fmt::Display for OidcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfiguration => {
                write!(f, "oidc issuer, audience, and client id must be configured")
            }
            Self::InvalidIssuerUrl => write!(f, "invalid issuer url"),
            Self::InsecureUrl => write!(f, "url must use https scheme"),
            Self::DiscoveryFailed => write!(f, "failed to load oidc discovery document"),
            Self::IssuerMismatch => write!(f, "discovery issuer does not match configured issuer"),
            Self::InvalidJwksUri => write!(f, "invalid or insecure jwks_uri in discovery document"),
            Self::JwksFetchFailed => write!(f, "failed to fetch jwks"),
            Self::InvalidJwks => write!(f, "invalid or empty jwks payload"),
            Self::Network => write!(f, "network error during oidc operation"),
            Self::ResponseBodyTooLarge => write!(f, "response body exceeded maximum allowed size"),
            Self::TokenTooLarge => write!(f, "token length exceeded maximum allowed size"),
            Self::EmptyToken => write!(f, "token is empty"),
            Self::InvalidTokenFormat => write!(f, "token format is invalid"),
            Self::InvalidTokenHeader => write!(f, "failed to decode token header"),
            Self::InvalidTokenType => write!(
                f,
                "invalid token type; RFC 9068 requires at+jwt or application/at+jwt"
            ),
            Self::UnsupportedAlgorithm => {
                write!(f, "unsupported algorithm; only RS256 and ES256 are allowed")
            }
            Self::MissingKeyId => write!(f, "token header missing key identifier (kid)"),
            Self::KeyNotFound => write!(f, "public key matching token kid not found in jwks"),
            Self::InvalidSignature => write!(f, "token signature verification failed"),
            Self::TokenExpired => write!(f, "token has expired"),
            Self::InvalidClaims => write!(f, "token claims validation failed"),
            Self::MissingSubject => write!(f, "token sub claim is missing or empty"),
            Self::MissingTokenId => write!(f, "token jti claim is missing or empty"),
            Self::KeyAlgorithmMismatch => {
                write!(f, "signing key algorithm does not match token algorithm")
            }
            Self::HttpClientInitFailed => write!(f, "failed to initialize http client"),
        }
    }
}

impl std::error::Error for OidcError {}

#[derive(Debug, Deserialize)]
struct DiscoveryDocument {
    issuer: String,
    jwks_uri: String,
}

#[derive(Debug, Deserialize)]
struct RawClaims {
    iss: String,
    sub: String,
    exp: u64,
    iat: u64,
    jti: String,
    client_id: String,
    #[serde(default)]
    nbf: Option<u64>,
    #[serde(default)]
    aud: Option<serde_json::Value>,
}

#[derive(Clone)]
struct CachedJwk {
    key: DecodingKey,
    algorithm: Algorithm,
}

struct JwksCacheState {
    keys: HashMap<String, CachedJwk>,
    fetched_at: Instant,
    last_refresh_attempt: Instant,
    last_refresh_error: Option<OidcError>,
}

/// OIDC validator providing RFC 9068 JWT access token verification.
#[derive(Clone)]
pub struct OidcValidator {
    config: OidcConfig,
    jwks_uri: Url,
    client: Client,
    cache: Arc<RwLock<JwksCacheState>>,
    network_mutex: Arc<Mutex<()>>,
}

impl OidcValidator {
    #[cfg(test)]
    pub(crate) fn inert_for_tests() -> Self {
        let now = Instant::now();
        Self {
            config: OidcConfig::new("https://issuer.invalid", "test-audience")
                .with_expected_client_id("test-client"),
            jwks_uri: Url::parse("https://issuer.invalid/jwks").expect("test JWKS URL is valid"),
            client: Client::new(),
            cache: Arc::new(RwLock::new(JwksCacheState {
                keys: HashMap::new(),
                fetched_at: now,
                last_refresh_attempt: now,
                last_refresh_error: None,
            })),
            network_mutex: Arc::new(Mutex::new(())),
        }
    }

    /// Initialize the OIDC validator during server startup.
    ///
    /// Steps performed:
    /// 1. Enforces HTTPS on configured issuer.
    /// 2. Discovers OIDC endpoints via `/.well-known/openid-configuration`.
    /// 3. Confirms that discovery `issuer` matches the configured `issuer` exactly.
    /// 4. Confirms that discovery `jwks_uri` is HTTPS.
    /// 5. Applies network limits (timeout, redirects, body size).
    /// 6. Pre-populates the JWKS cache with initial keys.
    pub async fn init(config: OidcConfig) -> Result<Self, OidcError> {
        if config.issuer.trim().is_empty()
            || config.issuer.trim() != config.issuer
            || config.audience.trim().is_empty()
            || config.audience.trim() != config.audience
            || config.expected_client_id.trim().is_empty()
            || config.expected_client_id.trim() != config.expected_client_id
            || config.max_body_bytes == 0
            || config.max_token_bytes == 0
            || config.request_timeout.is_zero()
            || config.connect_timeout.is_zero()
            || config.jwks_ttl.is_zero()
            || config.refresh_cooldown.is_zero()
        {
            return Err(OidcError::InvalidConfiguration);
        }
        let issuer_url = validate_https_url(&config.issuer)?;
        if issuer_url.query().is_some() || issuer_url.fragment().is_some() {
            return Err(OidcError::InvalidIssuerUrl);
        }
        let discovery_url = build_discovery_url(issuer_url.as_str())?;
        let client = build_http_client(&config)?;

        let discovery_response = client
            .get(discovery_url)
            .send()
            .await
            .map_err(|_| OidcError::Network)?;

        if !discovery_response.status().is_success() {
            return Err(OidcError::DiscoveryFailed);
        }

        let discovery_body =
            read_response_body_limited(discovery_response, config.max_body_bytes).await?;
        let discovery: DiscoveryDocument =
            serde_json::from_slice(&discovery_body).map_err(|_| OidcError::DiscoveryFailed)?;

        if discovery.issuer != config.issuer {
            return Err(OidcError::IssuerMismatch);
        }

        let jwks_url = validate_https_jwks_url(&discovery.jwks_uri)?;

        let jwks_response = client
            .get(jwks_url.clone())
            .send()
            .await
            .map_err(|_| OidcError::Network)?;

        if !jwks_response.status().is_success() {
            return Err(OidcError::JwksFetchFailed);
        }

        let jwks_body = read_response_body_limited(jwks_response, config.max_body_bytes).await?;
        let jwk_set: JwkSet =
            serde_json::from_slice(&jwks_body).map_err(|_| OidcError::InvalidJwks)?;
        let initial_keys = parse_jwk_keys(jwk_set)?;
        if initial_keys.is_empty() {
            return Err(OidcError::InvalidJwks);
        }

        let now = Instant::now();
        let cache_state = JwksCacheState {
            keys: initial_keys,
            fetched_at: now,
            last_refresh_attempt: now,
            last_refresh_error: None,
        };

        Ok(Self {
            config,
            jwks_uri: jwks_url,
            client,
            cache: Arc::new(RwLock::new(cache_state)),
            network_mutex: Arc::new(Mutex::new(())),
        })
    }

    pub fn config(&self) -> &OidcConfig {
        &self.config
    }

    pub fn jwks_uri(&self) -> &Url {
        &self.jwks_uri
    }

    /// Retrieve a decoding key from cache or fetch from JWKS endpoint if missing/expired.
    ///
    /// Guarantees:
    /// - Fast path uses reader lock.
    /// - Concurrent cache refreshes and network calls are serialized via `network_mutex`.
    /// - Unknown `kid` refreshes and retries after a failed stale-cache refresh are rate-limited.
    async fn get_decoding_key(
        &self,
        kid: &str,
        algorithm: Algorithm,
    ) -> Result<DecodingKey, OidcError> {
        let now = Instant::now();

        // 1. Fast path: check current cache under read lock
        {
            let cache = self.cache.read().await;
            let cache_is_fresh =
                now.saturating_duration_since(cache.fetched_at) < self.config.jwks_ttl;
            if cache_is_fresh {
                if let Some(key) = cache.keys.get(kid) {
                    return decoding_key_for_algorithm(key, algorithm);
                }
            }
        }

        // 2. Slow path: Acquire network mutex to serialize JWKS refreshes
        let _guard = self.network_mutex.lock().await;

        let now = Instant::now();

        // 3. Double-check under read lock after obtaining network lock
        let should_fetch = {
            let cache = self.cache.read().await;
            let cache_is_fresh =
                now.saturating_duration_since(cache.fetched_at) < self.config.jwks_ttl;
            if cache_is_fresh {
                if let Some(key) = cache.keys.get(kid) {
                    return decoding_key_for_algorithm(key, algorithm);
                }
                // Key is unknown and cache is fresh: apply refresh cooldown
                let elapsed_since_last_attempt =
                    now.saturating_duration_since(cache.last_refresh_attempt);
                if elapsed_since_last_attempt < self.config.refresh_cooldown {
                    return Err(OidcError::KeyNotFound);
                }
                true
            } else {
                // Never accept expired keys; after a failed refresh, fail quickly during cooldown.
                if let Some(error) = cache.last_refresh_error.as_ref() {
                    let elapsed_since_last_attempt =
                        now.saturating_duration_since(cache.last_refresh_attempt);
                    if elapsed_since_last_attempt < self.config.refresh_cooldown {
                        return Err(error.clone());
                    }
                }
                true
            }
        };

        if !should_fetch {
            return Err(OidcError::KeyNotFound);
        }

        // 4. Update last_refresh_attempt before network call to prevent hammering on network failure
        {
            let mut cache = self.cache.write().await;
            cache.last_refresh_attempt = Instant::now();
        }

        // 5. Fetch fresh JWKS and remember failures so expired-cache requests back off.
        let new_keys = match self.fetch_jwks_internal().await {
            Ok(new_keys) => new_keys,
            Err(error) => {
                self.cache.write().await.last_refresh_error = Some(error.clone());
                return Err(error);
            }
        };

        // 6. Update cache under write lock
        let mut cache = self.cache.write().await;
        let fetched_at = Instant::now();
        cache.fetched_at = fetched_at;
        cache.last_refresh_attempt = fetched_at;
        cache.last_refresh_error = None;
        cache.keys = new_keys;

        let key = cache.keys.get(kid).ok_or(OidcError::KeyNotFound)?;
        decoding_key_for_algorithm(key, algorithm)
    }

    async fn fetch_jwks_internal(&self) -> Result<HashMap<String, CachedJwk>, OidcError> {
        let response = self
            .client
            .get(self.jwks_uri.clone())
            .send()
            .await
            .map_err(|_| OidcError::Network)?;

        if !response.status().is_success() {
            return Err(OidcError::JwksFetchFailed);
        }

        let body = read_response_body_limited(response, self.config.max_body_bytes).await?;
        let jwk_set: JwkSet = serde_json::from_slice(&body).map_err(|_| OidcError::InvalidJwks)?;
        let keys = parse_jwk_keys(jwk_set)?;
        if keys.is_empty() {
            return Err(OidcError::InvalidJwks);
        }
        Ok(keys)
    }

    /// Validate an RFC 9068 JWT access token.
    ///
    /// Requirements enforced:
    /// - Token size within configured limits.
    /// - Header `typ` MUST be `at+jwt` or `application/at+jwt` (rejects ID tokens).
    /// - Header `alg` MUST be `RS256` or `ES256` (rejects symmetric algorithms like HS* and none).
    /// - Header `kid` MUST be present and found in JWKS.
    /// - Signature is cryptographically verified using public key from JWKS.
    /// - RFC 9068 required claims are present and valid, including an allowed `client_id`,
    ///   `iat`, and `jti`.
    /// - Returns typed `AuthenticatedIdentity` (issuer + sub).
    /// - Does NOT log or leak the bearer token on error.
    pub async fn validate_token(
        &self,
        raw_token: &str,
    ) -> Result<AuthenticatedIdentity, OidcError> {
        let token = raw_token.trim();
        if token.is_empty() {
            return Err(OidcError::EmptyToken);
        }
        if token.len() > self.config.max_token_bytes {
            return Err(OidcError::TokenTooLarge);
        }

        let header =
            jsonwebtoken::decode_header(token).map_err(|_| OidcError::InvalidTokenHeader)?;

        let typ = header.typ.as_deref().ok_or(OidcError::InvalidTokenType)?;
        if !typ.eq_ignore_ascii_case("at+jwt") && !typ.eq_ignore_ascii_case("application/at+jwt") {
            return Err(OidcError::InvalidTokenType);
        }

        match header.alg {
            Algorithm::RS256 | Algorithm::ES256 => {}
            _ => return Err(OidcError::UnsupportedAlgorithm),
        }

        let kid = header.kid.as_deref().ok_or(OidcError::MissingKeyId)?;
        if kid.trim().is_empty() || kid.len() > 256 {
            return Err(OidcError::MissingKeyId);
        }

        let decoding_key = self.get_decoding_key(kid, header.alg).await?;

        let mut validation = Validation::new(header.alg);
        validation.set_issuer(&[&self.config.issuer]);
        validation.set_audience(&[&self.config.audience]);
        validation.set_required_spec_claims(&[
            "exp",
            "iss",
            "aud",
            "sub",
            "client_id",
            "iat",
            "jti",
        ]);
        validation.validate_exp = true;
        validation.validate_nbf = true;
        validation.leeway = self.config.leeway_seconds;

        let token_data = jsonwebtoken::decode::<RawClaims>(token, &decoding_key, &validation)
            .map_err(|err| match err.kind() {
                jsonwebtoken::errors::ErrorKind::ExpiredSignature => OidcError::TokenExpired,
                jsonwebtoken::errors::ErrorKind::InvalidSignature => OidcError::InvalidSignature,
                _ => OidcError::InvalidClaims,
            })?;

        let sub = token_data.claims.sub.trim();
        if sub.is_empty() {
            return Err(OidcError::MissingSubject);
        }

        if token_data.claims.iss != self.config.issuer {
            return Err(OidcError::InvalidClaims);
        }

        if token_data.claims.client_id != self.config.expected_client_id {
            return Err(OidcError::InvalidClaims);
        }
        if token_data.claims.jti.trim().is_empty() {
            return Err(OidcError::MissingTokenId);
        }

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| OidcError::InvalidClaims)?
            .as_secs();
        if token_data.claims.iat > now.saturating_add(self.config.leeway_seconds)
            || token_data.claims.iat > token_data.claims.exp
            || token_data.claims.nbf.is_some_and(|not_before| {
                now.saturating_add(self.config.leeway_seconds) < not_before
            })
        {
            return Err(OidcError::InvalidClaims);
        }

        let aud_matches = match &token_data.claims.aud {
            Some(serde_json::Value::String(s)) => s == &self.config.audience,
            Some(serde_json::Value::Array(arr)) => arr
                .iter()
                .any(|v| v.as_str() == Some(&self.config.audience)),
            _ => false,
        };
        if !aud_matches {
            return Err(OidcError::InvalidClaims);
        }

        Ok(AuthenticatedIdentity {
            issuer: token_data.claims.iss,
            subject: sub.to_string(),
        })
    }

    /// Extract bearer token from Authorization header value and validate.
    pub async fn validate_bearer_header(
        &self,
        header_value: &str,
    ) -> Result<AuthenticatedIdentity, OidcError> {
        let token = extract_bearer_token(header_value)?;
        self.validate_token(token).await
    }
}

/// Helper to parse a bearer token from an Authorization header value.
pub fn extract_bearer_token(header_value: &str) -> Result<&str, OidcError> {
    let trimmed = header_value.trim();
    let Some(separator) = trimmed.find(char::is_whitespace) else {
        return Err(OidcError::InvalidTokenFormat);
    };
    let scheme = &trimmed[..separator];
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return Err(OidcError::InvalidTokenFormat);
    }
    let token = trimmed[separator..].trim();

    if token.is_empty() {
        return Err(OidcError::EmptyToken);
    }
    if token.chars().any(char::is_whitespace) {
        return Err(OidcError::InvalidTokenFormat);
    }
    Ok(token)
}

fn validate_https_url(raw: &str) -> Result<Url, OidcError> {
    let parsed = Url::parse(raw).map_err(|_| OidcError::InvalidIssuerUrl)?;
    if parsed.scheme() != "https" {
        return Err(OidcError::InsecureUrl);
    }
    if parsed.host_str().unwrap_or("").trim().is_empty() {
        return Err(OidcError::InvalidIssuerUrl);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(OidcError::InvalidIssuerUrl);
    }
    Ok(parsed)
}

fn validate_https_jwks_url(raw: &str) -> Result<Url, OidcError> {
    let parsed = Url::parse(raw).map_err(|_| OidcError::InvalidJwksUri)?;
    if parsed.scheme() != "https" {
        return Err(OidcError::InsecureUrl);
    }
    if parsed.host_str().unwrap_or("").trim().is_empty() {
        return Err(OidcError::InvalidJwksUri);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err(OidcError::InvalidJwksUri);
    }
    Ok(parsed)
}

fn build_discovery_url(issuer: &str) -> Result<Url, OidcError> {
    let base = validate_https_url(issuer)?;
    let trimmed = base.as_str().trim_end_matches('/');
    let raw = format!("{}/.well-known/openid-configuration", trimmed);
    validate_https_url(&raw)
}

fn build_http_client(config: &OidcConfig) -> Result<Client, OidcError> {
    let redirect_policy = Policy::custom(|attempt| {
        if attempt.previous().len() >= 3 {
            attempt.error("too many redirects")
        } else if attempt.url().scheme() != "https" {
            attempt.error("redirect to non-https URL is forbidden")
        } else {
            attempt.follow()
        }
    });

    Client::builder()
        .use_rustls_tls()
        .timeout(config.request_timeout)
        .connect_timeout(config.connect_timeout)
        .redirect(redirect_policy)
        .build()
        .map_err(|_| OidcError::HttpClientInitFailed)
}

async fn read_response_body_limited(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, OidcError> {
    if let Some(content_length) = response.content_length() {
        if content_length > max_bytes as u64 {
            return Err(OidcError::ResponseBodyTooLarge);
        }
    }

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| OidcError::Network)? {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(OidcError::ResponseBodyTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn parse_jwk_keys(jwk_set: JwkSet) -> Result<HashMap<String, CachedJwk>, OidcError> {
    let mut map = HashMap::new();
    for jwk in jwk_set.keys {
        if let Some(kid) = jwk.common.key_id.as_deref() {
            if kid.trim().is_empty() || kid.len() > 256 {
                continue;
            }
            let metadata = serde_json::to_value(&jwk).map_err(|_| OidcError::InvalidJwks)?;
            if metadata
                .get("use")
                .is_some_and(|key_use| key_use.as_str() != Some("sig"))
            {
                continue;
            }
            if metadata.get("key_ops").is_some_and(|operations| {
                !operations.as_array().is_some_and(|operations| {
                    operations
                        .iter()
                        .any(|operation| operation.as_str() == Some("verify"))
                })
            }) {
                continue;
            }

            let key_type = metadata.get("kty").and_then(serde_json::Value::as_str);
            let curve = metadata.get("crv").and_then(serde_json::Value::as_str);
            let declared_algorithm = match metadata.get("alg") {
                None => None,
                Some(serde_json::Value::String(value)) if value == "RS256" => {
                    Some(Algorithm::RS256)
                }
                Some(serde_json::Value::String(value)) if value == "ES256" => {
                    Some(Algorithm::ES256)
                }
                Some(_) => continue,
            };
            let algorithm = match (declared_algorithm, key_type, curve) {
                (Some(Algorithm::RS256), Some("RSA"), _) | (None, Some("RSA"), _) => {
                    Algorithm::RS256
                }
                (Some(Algorithm::ES256), Some("EC"), Some("P-256"))
                | (None, Some("EC"), Some("P-256")) => Algorithm::ES256,
                _ => continue,
            };

            if let Ok(key) = DecodingKey::from_jwk(&jwk) {
                if map
                    .insert(kid.to_owned(), CachedJwk { key, algorithm })
                    .is_some()
                {
                    return Err(OidcError::InvalidJwks);
                }
            }
        }
    }
    Ok(map)
}

fn decoding_key_for_algorithm(
    key: &CachedJwk,
    algorithm: Algorithm,
) -> Result<DecodingKey, OidcError> {
    if key.algorithm != algorithm {
        return Err(OidcError::KeyAlgorithmMismatch);
    }
    Ok(key.key.clone())
}

#[cfg(test)]
mod tests {
    use super::{OidcError, OidcValidator};
    use jsonwebtoken::Algorithm;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    struct FailingJwksServer {
        address: std::net::SocketAddr,
        requests: Arc<AtomicUsize>,
        stopped: Arc<AtomicBool>,
        worker: Option<JoinHandle<()>>,
    }

    impl FailingJwksServer {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind local JWKS server");
            listener
                .set_nonblocking(true)
                .expect("set JWKS server nonblocking");
            let address = listener.local_addr().expect("read local JWKS address");
            let requests = Arc::new(AtomicUsize::new(0));
            let stopped = Arc::new(AtomicBool::new(false));
            let server_requests = Arc::clone(&requests);
            let server_stopped = Arc::clone(&stopped);
            let worker = std::thread::spawn(move || {
                while !server_stopped.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            server_requests.fetch_add(1, Ordering::Relaxed);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
                            let mut request = [0_u8; 1024];
                            let _ = stream.read(&mut request);
                            let _ = stream.write_all(
                                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            );
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                address,
                requests,
                stopped,
                worker: Some(worker),
            }
        }

        fn request_count(&self) -> usize {
            self.requests.load(Ordering::Relaxed)
        }
    }

    impl Drop for FailingJwksServer {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::Release);
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    #[tokio::test]
    async fn expired_jwks_cache_does_not_retry_failed_refresh_during_cooldown() {
        let server = FailingJwksServer::start();
        let mut validator = OidcValidator::inert_for_tests();
        validator.jwks_uri = reqwest::Url::parse(&format!("http://{}/jwks", server.address))
            .expect("local JWKS URL");
        validator.config.jwks_ttl = Duration::from_secs(1);
        validator.config.refresh_cooldown = Duration::from_secs(60);
        {
            let mut cache = validator.cache.write().await;
            cache.fetched_at = Instant::now() - Duration::from_secs(2);
            cache.last_refresh_attempt = cache.fetched_at;
        }

        let first = validator
            .get_decoding_key("rotated-key", Algorithm::RS256)
            .await;
        assert!(matches!(first, Err(OidcError::JwksFetchFailed)));

        let second = validator
            .get_decoding_key("rotated-key", Algorithm::RS256)
            .await;
        assert!(second.is_err());
        assert_eq!(server.request_count(), 1);
    }
}
