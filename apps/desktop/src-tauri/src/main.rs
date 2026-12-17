//! The QuantTerminal Pro desktop application.

// No console window next to the app on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() -> std::process::ExitCode {
    match quantterminal_desktop::run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("QuantTerminal Pro could not start: {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
