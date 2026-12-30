mod action;
mod args;
mod check_config;
mod doctor;
mod external_tools;
mod git;
mod init;
mod mcp;
mod process;
mod release_pin;
mod review;
mod rule_sources;

use action::run_action;
use check_config::run_check_config;
use clap::{Parser, Subcommand};
use doctor::run_doctor;
use init::run_init;
use mcp::run_mcp;
use release_pin::run_pin_release;
use review::run_review;
use std::process::ExitCode;

#[derive(Debug, Parser)]
#[command(
    name = "centinela",
    version = env!("CARGO_PKG_VERSION"),
    disable_version_flag = true,
    about = "Zero-checkout GitHub Action and BYOK AI code reviewer"
)]
struct Cli {
    /// Print version and exit
    #[arg(short = 'v', long = "version")]
    version: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Print version and exit
    Version,
    /// Scaffold .github/centinela.json and workflow
    #[command(disable_help_flag = true)]
    Init {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Review local git changes (deterministic and `--ai`)
    #[command(disable_help_flag = true)]
    Review {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Diagnose config, provider credentials, binaries, and workflow
    #[command(disable_help_flag = true)]
    Doctor {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Validate a Centinela config file locally
    #[command(name = "check-config", disable_help_flag = true)]
    CheckConfig {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Run GitHub Actions triage, AI review, issue triage, conversation, lifecycle, and learning
    #[command(disable_help_flag = true)]
    Action {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Run local MCP (Model Context Protocol) JSON-RPC server over stdio
    Mcp,
    /// Pin SHA-256 release digests into action.yml and render the Homebrew formula
    #[command(name = "pin-release", hide = true, disable_help_flag = true)]
    PinRelease {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    if cli.version {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    match cli.command {
        None => {
            let _ = Cli::try_parse_from(["centinela", "--help"]).err().map(|e| e.print());
            ExitCode::SUCCESS
        }
        Some(Commands::Version) => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Some(Commands::Init { args }) => run_init(&args),
        Some(Commands::Review { args }) => run_review(&args),
        Some(Commands::Doctor { args }) => run_doctor(&args),
        Some(Commands::CheckConfig { args }) => run_check_config(&args),
        Some(Commands::Action { args }) => run_action(&args),
        Some(Commands::Mcp) => run_mcp(),
        Some(Commands::PinRelease { args }) => run_pin_release(&args),
    }
}
