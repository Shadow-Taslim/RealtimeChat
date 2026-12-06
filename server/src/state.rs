use crate::{
    auth::{password, rate_limit::AuthRateLimiter},
    config::AuthConfig,
    connection_manager::ConnectionManager,
    database::Database,
    error::AppError,
};

struct AuthState {
    config: AuthConfig,
    dummy_password_hash: String,
    rate_limiter: AuthRateLimiter,
}

/// Shared application state for authentication, persistence, and active connections.
pub struct AppState {
    database: Database,
    auth: AuthState,
    connections: ConnectionManager,
}

impl AppState {
    pub fn new(database: Database, auth_config: AuthConfig) -> Result<Self, AppError> {
        let rate_limiter = AuthRateLimiter::new(
            auth_config.rate_limit_max_requests(),
            auth_config.rate_limit_window(),
        );
        let auth = AuthState {
            config: auth_config,
            dummy_password_hash: password::dummy_hash()?,
            rate_limiter,
        };
        Ok(Self {
            database,
            auth,
            connections: ConnectionManager::new(),
        })
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub(crate) fn connections(&self) -> &ConnectionManager {
        &self.connections
    }

    /// Number of live sockets for operational checks and connection-lifecycle tests.
    pub async fn active_connection_count(&self, user_id: uuid::Uuid) -> usize {
        self.connections.connection_count(user_id).await
    }

    pub(crate) fn auth_config(&self) -> &AuthConfig {
        &self.auth.config
    }

    pub(crate) fn dummy_password_hash(&self) -> &str {
        &self.auth.dummy_password_hash
    }

    pub(crate) fn auth_rate_limiter(&self) -> &AuthRateLimiter {
        &self.auth.rate_limiter
    }
}
