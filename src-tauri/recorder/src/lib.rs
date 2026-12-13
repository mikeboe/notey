//! Notey's meeting transcription sidecar: audio capture, chunking and
//! transcription, driven by Notey over the JSON-lines protocol.

pub use notey_recorder_protocol as protocol;

pub mod autostop;
pub mod chunker;
pub mod engine;
pub mod models;
pub mod native_engine;
pub mod session;
pub mod sidecar;
pub mod source;
pub mod spool;
pub mod vad;
pub mod writer;
