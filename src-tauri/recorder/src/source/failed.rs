//! A source that could not start: its first call fails with the reason, so
//! the session ends the stream like any other source failure
//! (`SOURCE_FAILED`; for *Them* also `notice SYSTEM_AUDIO_UNAVAILABLE`) and
//! goes on with the others.

use notey_recorder_protocol::Stream;

use super::{AudioSource, Frames, SourceError};

/// Fails once with the error it was made with, then has ended.
#[derive(Debug)]
pub struct FailedSource {
    stream: Stream,
    error: Option<SourceError>,
}

impl FailedSource {
    pub fn new(stream: Stream, error: SourceError) -> Self {
        Self {
            stream,
            error: Some(error),
        }
    }
}

impl AudioSource for FailedSource {
    fn stream(&self) -> Stream {
        self.stream
    }

    fn next_frames(&mut self) -> Result<Option<Frames>, SourceError> {
        match self.error.take() {
            Some(error) => Err(error),
            None => Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use super::*;

    #[test]
    fn it_fails_once_with_its_reason_then_ends() {
        let mut source = FailedSource::new(
            Stream::Them,
            SourceError::Unavailable(io::Error::other("no tap")),
        );
        assert_eq!(source.stream(), Stream::Them);
        let err = source.next_frames().expect_err("fails first");
        assert!(err.to_string().contains("no tap"), "{err}");
        assert!(source.next_frames().expect("then ends").is_none());
    }
}
