use clap::{Parser, Subcommand};
use sf_replay::JournalStore;

#[derive(Parser)]
struct Cli {
    #[arg(long, default_value = "var/station_fighters.db")]
    db: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Play { play_id: String },
    Events { play_id: String },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let store = JournalStore::connect(&cli.db).await?;
    match cli.command {
        Command::Play { play_id } => {
            let report = store.replay_play(&play_id).await?;
            println!("{}", serde_json::to_string_pretty(&report)?);
        }
        Command::Events { play_id } => {
            let events = store.events_for_play(&play_id).await?;
            println!("{}", serde_json::to_string_pretty(&events)?);
        }
    }
    Ok(())
}
