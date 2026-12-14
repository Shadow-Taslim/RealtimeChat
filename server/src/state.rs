use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use tokio::time::{interval, Instant, MissedTickBehavior};

use crate::{
    auth::{password, rate_limit::AuthRateLimiter},
    config::AuthConfig,
    connection_manager::ConnectionManager,
    database::Database,
    error::AppError,
    services,
    typing_manager::TypingManager,
};

struct AuthState {
    config: AuthConfig,
    dummy_password_hash: String,
    rate_limiter: AuthRateLimiter,
}

/// Shared application state for authentication, persistence, and transient realtime state.
pub struct AppState {
    database: Database,
    auth: AuthState,
    connections: ConnectionManager,
    typing: TypingManager,
    typing_worker_started: AtomicBool,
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
            typing: TypingManager::new(),
            typing_worker_started: AtomicBool::new(false),
        })
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub(crate) fn connections(&self) -> &ConnectionManager {
        &self.connections
    }

    pub(crate) fn typing(&self) -> &TypingManager {
        &self.typing
    }

    /// Runs at most one sweeper per state. A weak reference lets dropped applications shut down.
    pub(crate) fn start_typing_expiry_worker(self: &Arc<Self>) {
        if self
            .typing_worker_started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let weak_state = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut sweep = interval(Duration::from_millis(500));
            sweep.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                sweep.tick().await;
                let Some(state) = weak_state.upgrade() else {
                    break;
                };
                services::expire_typing(&state, Instant::now()).await;
            }
        });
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
