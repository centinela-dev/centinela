//! The event Rust emits is the one `packages/contracts` builds and validates from the same input.

use centinela_core::run_event::build_run_event;
use serde_json::Value;

#[test]
fn build_run_event_matches_the_contracts_fixture() {
    let raw = include_str!("../../../../packages/contracts/test/fixtures/run-event.json");
    let fixture: Value = serde_json::from_str(raw).unwrap();
    assert_eq!(build_run_event(&fixture["input"]).unwrap(), fixture["event"]);
}
