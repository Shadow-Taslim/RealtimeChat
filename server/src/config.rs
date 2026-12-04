use std::{
    env,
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

#[derive(Debug, Clone)]
pub struct Config {
    pub socket_addr: SocketAddr,
    pub database_url: String,
    pub database_max_connections: u32,
    pub database_acquire_timeout: Duration,
    pub static_dir: PathBuf,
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

        Ok(Self {
            socket_addr: SocketAddr::new(host, port),
            database_url,
            database_max_connections,
            database_acquire_timeout: Duration::from_secs(acquire_timeout_secs),
            static_dir,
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
    fn loads_defaults_with_required_database_url() {
        let config = config_from(&[("DATABASE_URL", "postgres://localhost/rustchat")])
            .expect("valid configuration");

        assert_eq!(config.socket_addr, "127.0.0.1:3000".parse().unwrap());
        assert_eq!(config.database_max_connections, 5);
        assert_eq!(config.database_acquire_timeout, Duration::from_secs(5));
        assert_eq!(config.static_dir, PathBuf::from("client/dist"));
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
}
