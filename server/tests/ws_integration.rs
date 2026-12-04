mod common;

use chat_server::build_router;
use chat_shared::{ClientMessage, MessageKind, ServerMessage};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

async fn spawn_test_server() -> String {
    let app = build_router(common::app_state(), None);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve test app");
    });
    format!("ws://{addr}/ws")
}

async fn send_client(
    tx: &mut futures_util::stream::SplitSink<
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        WsMessage,
    >,
    msg: ClientMessage,
) {
    let json = serde_json::to_string(&msg).expect("serialize client msg");
    tx.send(WsMessage::Text(json.into()))
        .await
        .expect("send ws frame");
}

async fn recv_server(
    rx: &mut futures_util::stream::SplitStream<
        tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    >,
) -> ServerMessage {
    while let Some(frame) = rx.next().await {
        let msg = frame.expect("ws frame ok");
        if let WsMessage::Text(text) = msg {
            return serde_json::from_str(text.as_str()).expect("deserialize server msg");
        }
    }
    panic!("websocket closed unexpectedly");
}

#[tokio::test]
async fn real_time_broadcast_and_room_isolation() {
    let url = spawn_test_server().await;

    let (ws_alice, _) = connect_async(&url).await.expect("alice connect");
    let (mut alice_tx, mut alice_rx) = ws_alice.split();

    let (ws_bob, _) = connect_async(&url).await.expect("bob connect");
    let (mut bob_tx, mut bob_rx) = ws_bob.split();

    let (ws_carol, _) = connect_async(&url).await.expect("carol connect");
    let (mut carol_tx, mut carol_rx) = ws_carol.split();

    // Alice joins #general
    send_client(
        &mut alice_tx,
        ClientMessage::Join {
            username: "Alice".into(),
            room: "general".into(),
        },
    )
    .await;

    match recv_server(&mut alice_rx).await {
        ServerMessage::Joined {
            username,
            room,
            users,
            ..
        } => {
            assert_eq!(username, "Alice");
            assert_eq!(room, "general");
            assert_eq!(users, vec!["Alice".to_string()]);
        }
        other => panic!("expected Joined, got {other:?}"),
    }

    // Bob joins #general
    send_client(
        &mut bob_tx,
        ClientMessage::Join {
            username: "Bob".into(),
            room: "general".into(),
        },
    )
    .await;

    match recv_server(&mut bob_rx).await {
        ServerMessage::Joined { users, .. } => {
            assert_eq!(users, vec!["Alice".to_string(), "Bob".to_string()]);
        }
        other => panic!("expected Joined for Bob, got {other:?}"),
    }

    // Carol joins #rust (different room)
    send_client(
        &mut carol_tx,
        ClientMessage::Join {
            username: "Carol".into(),
            room: "rust".into(),
        },
    )
    .await;

    match recv_server(&mut carol_rx).await {
        ServerMessage::Joined { room, users, .. } => {
            assert_eq!(room, "rust");
            assert_eq!(users, vec!["Carol".to_string()]);
        }
        other => panic!("expected Joined for Carol, got {other:?}"),
    }

    // Alice sends a message in #general
    send_client(
        &mut alice_tx,
        ClientMessage::SendMessage {
            content: "Hello Bob from Leptos!".into(),
        },
    )
    .await;

    // Bob should receive Alice's message (after Bob's join/roomstate frames)
    let mut bob_saw_alice_msg = false;
    for _ in 0..5 {
        if let ServerMessage::Message { message } = recv_server(&mut bob_rx).await {
            if message.kind == MessageKind::User && message.sender == "Alice" {
                assert_eq!(message.content, "Hello Bob from Leptos!");
                bob_saw_alice_msg = true;
                break;
            }
        }
    }
    assert!(bob_saw_alice_msg, "Bob should receive Alice's message");

    // Alice switches to #rust and sees Carol + Carol's join history
    send_client(
        &mut alice_tx,
        ClientMessage::SwitchRoom {
            room: "rust".into(),
        },
    )
    .await;

    let mut alice_switched = false;
    for _ in 0..10 {
        if let ServerMessage::Joined {
            room,
            users,
            history,
            ..
        } = recv_server(&mut alice_rx).await
        {
            assert_eq!(room, "rust");
            assert_eq!(users, vec!["Alice".to_string(), "Carol".to_string()]);
            assert!(
                history
                    .iter()
                    .any(|m| m.content.contains("Carol joined #rust")),
                "expected Carol's join event in #rust history"
            );
            alice_switched = true;
            break;
        }
    }
    assert!(alice_switched, "Alice should receive Joined for #rust");
}

#[tokio::test]
async fn empty_message_returns_validation_error() {
    let url = spawn_test_server().await;
    let (ws, _) = connect_async(&url).await.expect("connect");
    let (mut tx, mut rx) = ws.split();

    send_client(
        &mut tx,
        ClientMessage::Join {
            username: "Tester".into(),
            room: "general".into(),
        },
    )
    .await;
    let _ = recv_server(&mut rx).await; // Joined

    send_client(
        &mut tx,
        ClientMessage::SendMessage {
            content: "   ".into(),
        },
    )
    .await;

    let mut validation_error = None;
    for _ in 0..5 {
        if let ServerMessage::Error { message } = recv_server(&mut rx).await {
            validation_error = Some(message);
            break;
        }
    }

    let message = validation_error.expect("validation error after unrelated room broadcasts");
    assert!(message.contains("empty"));
}
