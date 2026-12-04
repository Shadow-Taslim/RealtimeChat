use leptos::mount::mount_to_body;
use leptos::prelude::*;

mod app;
mod components;

use app::ChatApp;

fn main() {
    console_error_panic_hook::set_once();
    mount_to_body(|| view! { <ChatApp /> });
}

