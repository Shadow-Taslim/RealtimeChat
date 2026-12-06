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

    pub async fn register(
        &self,
        user_id: Uuid,
        connection_id: Uuid,
        sender: mpsc::Sender<OutboundFrame>,
    ) -> Arc<Notify> {
        let close_signal = Arc::new(Notify::new());
        self.connections
            .write()
            .await
            .entry(user_id)
            .or_default()
            .insert(
                connection_id,
                ActiveConnection {
                    sender,
                    close_signal: close_signal.clone(),
                },
            );
        close_signal
    }

    pub async fn unregister(&self, user_id: Uuid, connection_id: Uuid) {
        let mut connections = self.connections.write().await;
        if let Some(user_connections) = connections.get_mut(&user_id) {
            user_connections.remove(&connection_id);
            if user_connections.is_empty() {
                connections.remove(&user_id);
            }
        }
    }

    /// Clones the current recipient snapshot, releases the lock, then performs nonblocking sends.
    /// Closed or backlogged sockets are removed and signalled to shut down.
    pub async fn broadcast(&self, recipient_ids: &[Uuid], event: ServerEvent) {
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

        for (user_id, connection_id, close_signal) in disconnected {
            self.unregister(user_id, connection_id).await;
            close_signal.notify_one();
        }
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
    use chat_shared::ServerEvent;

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
        manager.register(alice, alice_connection, alice_tx).await;
        manager.register(bob, bob_connection, bob_tx).await;

        manager
            .broadcast(
                &[alice],
                ServerEvent::Pong {
                    nonce: Some("targeted".to_string()),
                },
            )
            .await;

        assert!(matches!(
            alice_rx.recv().await,
            Some(OutboundFrame::Event(ServerEvent::Pong { .. }))
        ));
        assert!(bob_rx.try_recv().is_err());

        drop(alice_rx);
        manager
            .broadcast(&[alice], ServerEvent::Pong { nonce: None })
            .await;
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
        manager.unregister(user_id, connection_id).await;
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(OutboundFrame::Close).expect("fill test queue");
        manager.register(user_id, connection_id, tx).await;
        manager
            .broadcast(&[user_id], ServerEvent::Pong { nonce: None })
            .await;
        assert_eq!(manager.connection_count(user_id).await, 0);
    }
}
