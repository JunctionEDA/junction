//! The programs of the stand-in Junction (../self_test.py): one program under the names an update looks at.  Real
//! programs and not scripts, because the engine host sees which programs of an installation are open by where their
//! executables are.
//!
//!   Junction, junction.exe   runs app.py, the app's part of an update, for as long as that takes
//!   kicad-cli                answers every call at once, as the trial start of a new version expects
//!   any other (pcbnew)       stays open until it is stopped

use std::process::{exit, Command};

fn main() {
    let me = std::env::current_exe().unwrap();
    let folder = me.parent().unwrap();
    match me.file_stem().unwrap().to_str().unwrap().to_lowercase().as_str() {
        "junction" => {
            let app = ["../share/junction", "../Resources"].iter().map(|d| folder.join(d).join("app.py"));
            let app = app.into_iter().find(|p| p.exists()).expect("app.py is missing");
            let python = std::fs::read_to_string(app.with_file_name("python.txt")).unwrap();
            let status = Command::new(python).arg(app).env("STAND_IN_PID", std::process::id().to_string()).status();
            exit(status.unwrap().code().unwrap_or(1))
        }
        "kicad-cli" => println!("10.99.0"),
        _ => loop {
            std::thread::sleep(std::time::Duration::from_secs(60))
        },
    }
}
