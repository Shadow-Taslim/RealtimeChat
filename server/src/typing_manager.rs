use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use tokio::{sync::RwLock, time::Instant};
use uuid::Uuid;

pub(crate) const TYPING_TTL: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct TypingKey {
    conversation_id: Uuid,
    user_id: Uuid,
    connection_id: Uuid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TypingStop {
    pub conversation_id: Uuid,
    pub user_id: Uuid,
}

/// Short-lived per-device typing leases. No database state or durable messages are created.
pub(crate) struct TypingManager {
    leases: RwLock<HashMap<TypingKey, Instant>>,
}

impl TypingManager {
    pub fn new() -> Self {
        Self {
            leases: RwLock::new(HashMap::new()),
        }
    }

    /// Starts or refreshes one device's lease and returns its new monotonic deadline.
    pub async fn start(
        &self,
        conversation_id: Uuid,
        user_id: Uuid,
        connection_id: Uuid,
        now: Instant,
    ) -> Instant {
        let expires_at = now + TYPING_TTL;
        self.leases.write().await.insert(
            TypingKey {
                conversation_id,
                user_id,
                connection_id,
            },
            expires_at,
        );
        expires_at
    }

    /// Stops one device and reports a user-level stop only when no device remains typing.
    pub async fn stop(
        &self,
        conversation_id: Uuid,
        user_id: Uuid,
        connection_id: Uuid,
        now: Instant,
    ) -> Vec<TypingStop> {
        let mut leases = self.leases.write().await;
        let mut removed = Vec::new();
        let key = TypingKey {
            conversation_id,
            user_id,
            connection_id,
        };
        if leases.remove(&key).is_some() {
            removed.push(key);
        }
        remove_expired(&mut leases, now, &mut removed);
        stopped_users(&leases, removed)
    }

    /// Clears every lease owned by a departing socket, including stale connections.
    pub async fn remove_connection(&self, connection_id: Uuid, now: Instant) -> Vec<TypingStop> {
        let mut leases = self.leases.write().await;
        let mut removed = Vec::new();
        leases.retain(|key, _| {
            if key.connection_id == connection_id {
                removed.push(*key);
                false
            } else {
                true
            }
        });
        remove_expired(&mut leases, now, &mut removed);
        stopped_users(&leases, removed)
    }

    pub async fn expire(&self, now: Instant) -> Vec<TypingStop> {
        let mut leases = self.leases.write().await;
        let mut removed = Vec::new();
        remove_expired(&mut leases, now, &mut removed);
        stopped_users(&leases, removed)
    }

    #[cfg(test)]
    async fn lease_count(&self) -> usize {
        self.leases.read().await.len()
    }
}

fn remove_expired(
    leases: &mut HashMap<TypingKey, Instant>,
    now: Instant,
    removed: &mut Vec<TypingKey>,
) {
    leases.retain(|key, expires_at| {
        if *expires_at <= now {
            removed.push(*key);
            false
        } else {
            true
        }
    });
}

fn stopped_users(leases: &HashMap<TypingKey, Instant>, removed: Vec<TypingKey>) -> Vec<TypingStop> {
    let pairs = removed
        .into_iter()
        .map(|key| (key.conversation_id, key.user_id))
        .collect::<HashSet<_>>();
    let mut stops = pairs
        .into_iter()
        .filter(|(conversation_id, user_id)| {
            !leases
                .keys()
                .any(|key| key.conversation_id == *conversation_id && key.user_id == *user_id)
        })
        .map(|(conversation_id, user_id)| TypingStop {
            conversation_id,
            user_id,
        })
        .collect::<Vec<_>>();
    stops.sort_by_key(|stop| (stop.conversation_id, stop.user_id));
    stops
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refresh_extends_expiry_without_creating_another_lease() {
        let manager = TypingManager::new();
        let conversation_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let connection_id = Uuid::new_v4();
        let now = Instant::now();

        let first_expiry = manager
            .start(conversation_id, user_id, connection_id, now)
            .await;
        let refreshed_expiry = manager
            .start(
                conversation_id,
                user_id,
                connection_id,
                now + Duration::from_secs(3),
            )
            .await;
        assert_eq!(refreshed_expiry, first_expiry + Duration::from_secs(3));
        assert_eq!(manager.lease_count().await, 1);
        assert!(manager
            .expire(first_expiry + Duration::from_millis(1))
            .await
            .is_empty());
        assert_eq!(
            manager.expire(refreshed_expiry).await,
            vec![TypingStop {
                conversation_id,
                user_id,
            }]
        );
        assert_eq!(manager.lease_count().await, 0);
    }

    #[tokio::test]
    async fn one_device_stopping_does_not_stop_another_devices_indicator() {
        let manager = TypingManager::new();
        let conversation_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let now = Instant::now();
        manager.start(conversation_id, user_id, first, now).await;
        manager.start(conversation_id, user_id, second, now).await;

        assert!(manager
            .stop(conversation_id, user_id, first, now)
            .await
            .is_empty());
        assert_eq!(manager.lease_count().await, 1);
        assert_eq!(
            manager.stop(conversation_id, user_id, second, now).await,
            vec![TypingStop {
                conversation_id,
                user_id,
            }]
        );
    }

    #[tokio::test]
    async fn expiry_waits_for_the_final_devices_lease() {
        let manager = TypingManager::new();
        let conversation_id = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let now = Instant::now();
        manager.start(conversation_id, user_id, first, now).await;
        let second_expiry = manager
            .start(
                conversation_id,
                user_id,
                second,
                now + Duration::from_secs(2),
            )
            .await;

        assert!(manager
            .expire(now + TYPING_TTL + Duration::from_millis(1))
            .await
            .is_empty());
        assert_eq!(
            manager.expire(second_expiry).await,
            vec![TypingStop {
                conversation_id,
                user_id,
            }]
        );
    }

    #[tokio::test]
    async fn disconnect_clears_only_that_connections_typing_state() {
        let manager = TypingManager::new();
        let conversation_id = Uuid::new_v4();
        let other_conversation = Uuid::new_v4();
        let user_id = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let now = Instant::now();
        manager.start(conversation_id, user_id, first, now).await;
        manager.start(other_conversation, user_id, first, now).await;
        manager.start(conversation_id, user_id, second, now).await;

        let stops = manager.remove_connection(first, now).await;
        assert_eq!(
            stops,
            vec![TypingStop {
                conversation_id: other_conversation,
                user_id,
            }]
        );
        assert_eq!(manager.lease_count().await, 1);
        assert_eq!(
            manager.remove_connection(second, now).await,
            vec![TypingStop {
                conversation_id,
                user_id,
            }]
        );
        assert_eq!(manager.lease_count().await, 0);
    }
}
