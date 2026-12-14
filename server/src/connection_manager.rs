use std::{collections::HashMap, sync::Arc};

use chat_shared::ServerEvent;
use tokio::sync::{mpsc, Notify, RwLock};
use uuid::Uuid;

/// Bounds queued events per socket so a slow client cannot consume unbounded memory.
pub(crate) const OUTBOUND_CAPACITY: usize = 256;

#[derive(Debug)]
pub(crate) enum OutboundFrame {
    Event(ServerEvent),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close,
}

#[derive(Clone)]
struct ActiveConnection {
    sender: mpsc::Sender<OutboundFrame>,
    close_signal: Arc<Notify>,
}

pub(crate) struct Registration {
    pub close_signal: Arc<Notify>,
    pub first_connection: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Disconnection {
    pub user_id: Uuid,
    pub connection_id: Uuid,
    pub last_for_user: bool,
}

/// Tracks sockets by authenticated user ID. Locks protect only short map operations;
/// database calls and socket writes never happen under these locks.
pub(crate) struct ConnectionManager {
    connections: RwLock<HashMap<Uuid, HashMap<Uuid, ActiveConnection>>>,
}

impl ConnectionManager {
    pub fn new() -> Self {
        Self {
            connections: RwLock::new(HashMap::new()),
        }
    }

    /// Atomically reports the first-connection transition that makes a user online.
    pub async fn register(
        &self,
        user_id: Uuid,
        connection_id: Uuid,
        sender: mpsc::Sender<OutboundFrame>,
    ) -> Registration {
        let close_signal = Arc::new(Notify::new());
        let mut connections = self.connections.write().await;
        let user_connections = connections.entry(user_id).or_default();
        let first_connection = user_connections.is_empty();
        user_connections.insert(
            connection_id,
            ActiveConnection {
                sender,
                close_signal: close_signal.clone(),
            },
        );
        Registration {
            close_signal,
            first_connection,
        }
    }

    /// Returns true only when the removed socket was the user's final active connection.
    pub async fn unregister(&self, user_id: Uuid, connection_id: Uuid) -> bool {
        let mut connections = self.connections.write().await;
        let Some(user_connections) = connections.get_mut(&user_id) else {
            return false;
        };
        if user_connections.remove(&connection_id).is_none() {
            return false;
        }
        if user_connections.is_empty() {
            connections.remove(&user_id);
            return true;
        }
        false
    }

    pub async fn is_online(&self, user_id: Uuid) -> bool {
        self.connections
            .read()
            .await
            .get(&user_id)
            .is_some_and(|connections| !connections.is_empty())
    }

    /// Clones the current recipient snapshot, releases the lock, then performs nonblocking sends.
    /// Closed or backlogged sockets are removed and signalled to shut down. Returned sockets
    /// still need typing cleanup and, for final devices, last-seen/presence cleanup.
    pub async fn broadcast(
        &self,
        recipient_ids: &[Uuid],
        event: ServerEvent,
    ) -> Vec<Disconnection> {
        let deliveries = {
            let connections = self.connections.read().await;
            recipient_ids
                .iter()
                .filter_map(|user_id| connections.get(user_id).map(|sockets| (*user_id, sockets)))
                .flat_map(|(user_id, sockets)| {
                    sockets.iter().map(move |(connection_id, connection)| {
                        (user_id, *connection_id, connection.clone())
                    })
                })
                .collect::<Vec<_>>()
        };

        let mut disconnected = Vec::new();
        for (user_id, connection_id, connection) in deliveries {
            if connection
                .sender
                .try_send(OutboundFrame::Event(event.clone()))
                .is_err()
            {
                disconnected.push((user_id, connection_id, connection.close_signal));
            }
        }

        let mut removals = Vec::new();
        for (user_id, connection_id, close_signal) in disconnected {
            let last_for_user = self.unregister(user_id, connection_id).await;
            removals.push(Disconnection {
                user_id,
                connection_id,
                last_for_user,
            });
            close_signal.notify_one();
        }
        removals
    }

    pub async fn connection_count(&self, user_id: Uuid) -> usize {
        self.connections
            .read()
            .await
            .get(&user_id)
            .map_or(0, HashMap::len)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use chat_shared::ServerEvent;
    use tokio::sync::Barrier;

    use super::*;

    #[tokio::test]
    async fn delivery_is_scoped_to_target_users_and_disconnects_stale_sockets() {
        let manager = ConnectionManager::new();
        let alice = Uuid::new_v4();
        let bob = Uuid::new_v4();
        let alice_connection = Uuid::new_v4();
        let bob_connection = Uuid::new_v4();
        let (alice_tx, mut alice_rx) = mpsc::channel(1);
        let (bob_tx, mut bob_rx) = mpsc::channel(1);
        assert!(
            manager
                .register(alice, alice_connection, alice_tx)
                .await
                .first_connection
        );
        assert!(
            manager
                .register(bob, bob_connection, bob_tx)
                .await
                .first_connection
        );

        assert!(manager
            .broadcast(
                &[alice],
                ServerEvent::Pong {
                    nonce: Some("targeted".to_string()),
                },
            )
            .await
            .is_empty());

        assert!(matches!(
            alice_rx.recv().await,
            Some(OutboundFrame::Event(ServerEvent::Pong { .. }))
        ));
        assert!(bob_rx.try_recv().is_err());

        drop(alice_rx);
        let disconnections = manager
            .broadcast(&[alice], ServerEvent::Pong { nonce: None })
            .await;
        assert_eq!(
            disconnections,
            vec![Disconnection {
                user_id: alice,
                connection_id: alice_connection,
                last_for_user: true,
            }]
        );
        assert_eq!(manager.connection_count(alice).await, 0);
        assert_eq!(manager.connection_count(bob).await, 1);
    }

    #[tokio::test]
    async fn backlogged_connections_are_evicted_without_waiting() {
        let manager = ConnectionManager::new();
        let user_id = Uuid::new_v4();
        let connection_id = Uuid::new_v4();
        let (tx, mut rx) = mpsc::channel(1);
        manager.register(user_id, connection_id, tx).await;
        manager
            .broadcast(&[user_id], ServerEvent::Pong { nonce: None })
            .await;
        assert!(rx.try_recv().is_ok());

        // Fill the one-slot test channel through a replacement registration.
        assert!(manager.unregister(user_id, connection_id).await);
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(OutboundFrame::Close).expect("fill test queue");
        manager.register(user_id, connection_id, tx).await;
        let disconnections = manager
            .broadcast(&[user_id], ServerEvent::Pong { nonce: None })
            .await;
        assert_eq!(
            disconnections,
            vec![Disconnection {
                user_id,
                connection_id,
                last_for_user: true,
            }]
        );
        assert_eq!(manager.connection_count(user_id).await, 0);
    }

    #[tokio::test]
    async fn one_device_disconnect_does_not_end_a_multi_device_session() {
        let manager = ConnectionManager::new();
        let user_id = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let (first_tx, _first_rx) = mpsc::channel(1);
        let (second_tx, _second_rx) = mpsc::channel(1);

        assert!(
            manager
                .register(user_id, first, first_tx)
                .await
                .first_connection
        );
        assert!(
            !manager
                .register(user_id, second, second_tx)
                .await
                .first_connection
        );
        assert!(!manager.unregister(user_id, first).await);
        assert!(manager.is_online(user_id).await);
        assert!(manager.unregister(user_id, second).await);
        assert!(!manager.is_online(user_id).await);
        assert!(!manager.unregister(user_id, second).await);
    }

    #[tokio::test]
    async fn concurrent_devices_have_single_online_and_offline_transitions() {
        const DEVICE_COUNT: usize = 16;

        let manager = Arc::new(ConnectionManager::new());
        let user_id = Uuid::new_v4();
        let barrier = Arc::new(Barrier::new(DEVICE_COUNT));
        let connection_ids = (0..DEVICE_COUNT)
            .map(|_| Uuid::new_v4())
            .collect::<Vec<_>>();
        let mut receivers = Vec::new();
        let mut registrations = Vec::new();
        for connection_id in connection_ids.iter().copied() {
            let manager = manager.clone();
            let barrier = barrier.clone();
            let (tx, rx) = mpsc::channel(1);
            receivers.push(rx);
            registrations.push(tokio::spawn(async move {
                barrier.wait().await;
                manager
                    .register(user_id, connection_id, tx)
                    .await
                    .first_connection
            }));
        }
        let mut online_transitions = 0;
        for registration in registrations {
            online_transitions += usize::from(registration.await.expect("registration task"));
        }
        assert_eq!(online_transitions, 1);
        assert_eq!(manager.connection_count(user_id).await, DEVICE_COUNT);
        drop(receivers);

        let barrier = Arc::new(Barrier::new(DEVICE_COUNT));
        let mut unregistrations = Vec::new();
        for connection_id in connection_ids {
            let manager = manager.clone();
            let barrier = barrier.clone();
            unregistrations.push(tokio::spawn(async move {
                barrier.wait().await;
                manager.unregister(user_id, connection_id).await
            }));
        }
        let mut offline_transitions = 0;
        for unregistration in unregistrations {
            offline_transitions += usize::from(unregistration.await.expect("unregistration task"));
        }
        assert_eq!(offline_transitions, 1);
        assert!(!manager.is_online(user_id).await);
    }
}
