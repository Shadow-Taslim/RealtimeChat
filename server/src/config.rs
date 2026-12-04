use std::{
    env, fmt,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    time::Duration,
};

use thiserror::Error;

const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: &str = "3000";
const DEFAULT_STATIC_DIR: &str = "client/dist";
const DEFAULT_MAX_CONNECTIONS: &str = "5";
const DEFAULT_ACQUIRE_TIMEOUT_SECS: &str = "5";
const DEFAULT_TOKEN_TTL_SECS: &str = "900";
const DEFAULT_RATE_LIMIT_MAX_REQUESTS: &str = "10";
const DEFAULT_RATE_LIMIT_WINDOW_SECS: &str = "60";

#[derive(Debug, Clone)]
pub struct Config {
    pub socket_addr: SocketAddr,
    pub database_url: String,
    pub database_max_connections: u32,
    pub database_acquire_timeout: Duration,
    pub static_dir: PathBuf,
    pub auth: AuthConfig,
}

#[derive(Clone)]
pub struct AuthConfig {
    jwt_secret: String,
    token_ttl: Duration,
    rate_limit_max_requests: u32,
    rate_limit_window: Duration,
}

impl AuthConfig {
    pub fn new(
        jwt_secret: String,
        token_ttl: Duration,
        rate_limit_max_requests: u32,
        rate_limit_window: Duration,
    ) -> Self {
        Self {
            jwt_secret,
            token_ttl,
            rate_limit_max_requests,
            rate_limit_window,
        }
    }

    pub fn jwt_secret(&self) -> &str {
        &self.jwt_secret
    }

    pub fn token_ttl(&self) -> Duration {
        self.token_ttl
    }

    pub fn rate_limit_max_requests(&self) -> u32 {
        self.rate_limit_max_requests
    }

    pub fn rate_limit_window(&self) -> Duration {
        self.rate_limit_window
    }
}

impl fmt::Debug for AuthConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AuthConfig")
            .field("jwt_secret", &"[REDACTED]")
            .field("token_ttl", &self.token_ttl)
            .field("rate_limit_max_requests", &self.rate_limit_max_requests)
            .field("rate_limit_window", &self.rate_limit_window)
            .finish()
    }
}

impl Config {
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::from_lookup(|key| env::var(key).ok())
    }

    fn from_lookup<F>(mut lookup: F) -> Result<Self, ConfigError>
    where
        F: FnMut(&str) -> Option<String>,
    {
        let host_value = lookup("CHAT_HOST").unwrap_or_else(|| DEFAULT_HOST.to_owned());
        let host = host_value
            .parse::<IpAddr>()
            .map_err(|_| ConfigError::InvalidHost(host_value))?;

        let port_value = lookup("CHAT_PORT").unwrap_or_else(|| DEFAULT_PORT.to_owned());
        let port = port_value
            .parse::<u16>()
            .map_err(|_| ConfigError::InvalidPort(port_value))?;

        let database_url = lookup("DATABASE_URL")
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .ok_or(ConfigError::MissingDatabaseUrl)?;

        let max_connections_value =
            lookup("DB_MAX_CONNECTIONS").unwrap_or_else(|| DEFAULT_MAX_CONNECTIONS.to_owned());
        let database_max_connections = max_connections_value
            .parse::<u32>()
            .ok()
            .filter(|value| *value > 0)
            .ok_or(ConfigError::InvalidMaxConnections(max_connections_value))?;

        let acquire_timeout_value = lookup("DB_ACQUIRE_TIMEOUT_SECS")
            .unwrap_or_else(|| DEFAULT_ACQUIRE_TIMEOUT_SECS.to_owned());
        let acquire_timeout_secs = acquire_timeout_value
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .ok_or(ConfigError::InvalidAcquireTimeout(acquire_timeout_value))?;

        let static_dir = lookup("STATIC_DIR")
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_STATIC_DIR));

        let jwt_secret = lookup("JWT_SECRET")
            .filter(|value| !value.trim().is_empty())
            .ok_or(ConfigError::MissingJwtSecret)?;
        if jwt_secret.len() < 32 {
            return Err(ConfigError::InsecureJwtSecret);
        }

        let token_ttl_value =
            lookup("AUTH_TOKEN_TTL_SECS").unwrap_or_else(|| DEFAULT_TOKEN_TTL_SECS.to_owned());
        let token_ttl_secs = token_ttl_value
            .parse::<u64>()
            .ok()
            .filter(|value| (60..=86_400).contains(value))
            .ok_or(ConfigError::InvalidTokenTtl(token_ttl_value))?;

        let rate_limit_max_value = lookup("AUTH_RATE_LIMIT_MAX_REQUESTS")
            .unwrap_or_else(|| DEFAULT_RATE_LIMIT_MAX_REQUESTS.to_owned());
        let rate_limit_max_requests = rate_limit_max_value
            .parse::<u32>()
            .ok()
            .filter(|value| *value > 0)
            .ok_or(ConfigError::InvalidRateLimitMax(rate_limit_max_value))?;

        let rate_limit_window_value = lookup("AUTH_RATE_LIMIT_WINDOW_SECS")
            .unwrap_or_else(|| DEFAULT_RATE_LIMIT_WINDOW_SECS.to_owned());
        let rate_limit_window_secs = rate_limit_window_value
            .parse::<u64>()
            .ok()
            .filter(|value| (1..=3_600).contains(value))
            .ok_or(ConfigError::InvalidRateLimitWindow(
                rate_limit_window_value,
            ))?;

        Ok(Self {
            socket_addr: SocketAddr::new(host, port),
            database_url,
            database_max_connections,
            database_acquire_timeout: Duration::from_secs(acquire_timeout_secs),
            static_dir,
            auth: AuthConfig::new(
                jwt_secret,
                Duration::from_secs(token_ttl_secs),
                rate_limit_max_requests,
                Duration::from_secs(rate_limit_window_secs),
            ),
        })
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ConfigError {
    #[error("DATABASE_URL is required; copy .env.example to .env and configure PostgreSQL")]
    MissingDatabaseUrl,
    #[error("CHAT_HOST must be a valid IP address, got '{0}'")]
    InvalidHost(String),
    #[error("CHAT_PORT must be an integer from 0 to 65535, got '{0}'")]
    InvalidPort(String),
    #[error("DB_MAX_CONNECTIONS must be a positive integer, got '{0}'")]
    InvalidMaxConnections(String),
    #[error("DB_ACQUIRE_TIMEOUT_SECS must be a positive integer, got '{0}'")]
    InvalidAcquireTimeout(String),
    #[error("JWT_SECRET is required; use a random value of at least 32 bytes")]
    MissingJwtSecret,
    #[error("JWT_SECRET must contain at least 32 bytes")]
    InsecureJwtSecret,
    #[error("AUTH_TOKEN_TTL_SECS must be between 60 and 86400 seconds, got '{0}'")]
    InvalidTokenTtl(String),
    #[error("AUTH_RATE_LIMIT_MAX_REQUESTS must be a positive integer, got '{0}'")]
    InvalidRateLimitMax(String),
    #[error("AUTH_RATE_LIMIT_WINDOW_SECS must be between 1 and 3600 seconds, got '{0}'")]
    InvalidRateLimitWindow(String),
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn config_from(entries: &[(&str, &str)]) -> Result<Config, ConfigError> {
        let values: HashMap<String, String> = entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect();
        Config::from_lookup(|key| values.get(key).cloned())
    }

    #[test]
    fn loads_defaults_with_required_secrets() {
        let jwt_secret = "a".repeat(32);
        let config = config_from(&[
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("JWT_SECRET", &jwt_secret),
        ])
        .expect("valid configuration");

        assert_eq!(config.socket_addr, "127.0.0.1:3000".parse().unwrap());
        assert_eq!(config.database_max_connections, 5);
        assert_eq!(config.database_acquire_timeout, Duration::from_secs(5));
        assert_eq!(config.static_dir, PathBuf::from("client/dist"));
        assert_eq!(config.auth.token_ttl(), Duration::from_secs(900));
        assert_eq!(config.auth.rate_limit_max_requests(), 10);
        assert_eq!(config.auth.rate_limit_window(), Duration::from_secs(60));
        assert!(!format!("{:?}", config.auth).contains(&jwt_secret));
    }

    #[test]
    fn rejects_missing_or_blank_database_url() {
        assert_eq!(
            config_from(&[]).unwrap_err(),
            ConfigError::MissingDatabaseUrl
        );
        assert_eq!(
            config_from(&[("DATABASE_URL", "  ")]).unwrap_err(),
            ConfigError::MissingDatabaseUrl
        );
    }

    #[test]
    fn reports_invalid_network_and_pool_values() {
        let entries = [
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("CHAT_HOST", "not-an-ip"),
        ];
        assert!(matches!(
            config_from(&entries),
            Err(ConfigError::InvalidHost(_))
        ));

        let entries = [
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("CHAT_PORT", "invalid"),
        ];
        assert!(matches!(
            config_from(&entries),
            Err(ConfigError::InvalidPort(_))
        ));

        let entries = [
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("DB_MAX_CONNECTIONS", "0"),
        ];
        assert!(matches!(
            config_from(&entries),
            Err(ConfigError::InvalidMaxConnections(_))
        ));
    }

    #[test]
    fn rejects_missing_or_insecure_authentication_configuration() {
        let entries = [("DATABASE_URL", "postgres://localhost/rustchat")];
        assert_eq!(
            config_from(&entries).unwrap_err(),
            ConfigError::MissingJwtSecret
        );

        let entries = [
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("JWT_SECRET", "too-short"),
        ];
        assert_eq!(
            config_from(&entries).unwrap_err(),
            ConfigError::InsecureJwtSecret
        );

        let jwt_secret = "b".repeat(32);
        let entries = [
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("JWT_SECRET", &jwt_secret),
            ("AUTH_TOKEN_TTL_SECS", "0"),
        ];
        assert!(matches!(
            config_from(&entries),
            Err(ConfigError::InvalidTokenTtl(_))
        ));

        let entries = [
            ("DATABASE_URL", "postgres://localhost/rustchat"),
            ("JWT_SECRET", &jwt_secret),
            ("AUTH_RATE_LIMIT_MAX_REQUESTS", "0"),
        ];
        assert!(matches!(
            config_from(&entries),
            Err(ConfigError::InvalidRateLimitMax(_))
        ));
    }
}
