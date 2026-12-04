use std::{
    collections::HashMap,
    net::IpAddr,
    time::{Duration, Instant},
};

use tokio::sync::Mutex;

use crate::error::AppError;

struct Window {
    started_at: Instant,
    requests: u32,
}

pub struct AuthRateLimiter {
    windows: Mutex<HashMap<IpAddr, Window>>,
    max_requests: u32,
    window_duration: Duration,
}

impl AuthRateLimiter {
    pub fn new(max_requests: u32, window_duration: Duration) -> Self {
        Self {
            windows: Mutex::new(HashMap::new()),
            max_requests,
            window_duration,
        }
    }

    pub async fn check(&self, address: IpAddr) -> Result<(), AppError> {
        let now = Instant::now();
        let mut windows = self.windows.lock().await;
        windows.retain(|_, window| now.duration_since(window.started_at) < self.window_duration);

        let window = windows.entry(address).or_insert_with(|| Window {
            started_at: now,
            requests: 0,
        });

        if window.requests >= self.max_requests {
            let elapsed = now.duration_since(window.started_at);
            let retry_after = self
                .window_duration
                .saturating_sub(elapsed)
                .as_secs()
                .max(1);
            return Err(AppError::RateLimited { retry_after });
        }

        window.requests += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::net::{IpAddr, Ipv4Addr};

    use super::*;

    #[tokio::test]
    async fn limits_each_address_independently() {
        let limiter = AuthRateLimiter::new(2, Duration::from_secs(60));
        let first = IpAddr::V4(Ipv4Addr::LOCALHOST);
        let second = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2));

        assert!(limiter.check(first).await.is_ok());
        assert!(limiter.check(first).await.is_ok());
        assert!(matches!(
            limiter.check(first).await,
            Err(AppError::RateLimited { .. })
        ));
        assert!(limiter.check(second).await.is_ok());
    }
}
