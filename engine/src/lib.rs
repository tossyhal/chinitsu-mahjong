//! Server-side, deterministic rules for the initial subset of Chinitsu Mahjong.
//!
//! This crate handles secret game state and must not be distributed to clients.

pub mod hand;
pub mod match_play;
pub mod round;
pub mod tiles;
