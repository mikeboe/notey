/**
 * Every user-visible text of meeting transcription, in one place so a test can check the wording
 * (F1: "transcription"/"transcribe", never "recording"). No imports: a leaf module.
 *
 * The one exception to the wording rule is the name of a macOS setting the user has to find,
 * `MACOS_SYSTEM_AUDIO_SETTING`, quoted exactly as System Settings shows it.
 */

/** Verbatim name of the macOS privacy setting for system audio (not Notey's wording). */
export const MACOS_SYSTEM_AUDIO_SETTING = "Screen & System Audio Recording";

export const TRANSCRIPTION_TEXT = {
  // entry points (title row button, command palette)
  transcribe: "Transcribe",
  start: "Start transcription",
  stop: "Stop transcription",
  stopShort: "Stop",

  // transcription bar while running
  phase: {
    starting: "Starting transcription…",
    downloading: "Downloading model",
    transcribing: "Transcribing",
    finishing: "Finishing…",
  },
  levels: "Audio levels",
  me: "Me",
  them: "Them",
  /** Accessible name of the elapsed time and the values of the level meters (not shown). */
  elapsed: "Elapsed",
  levelSpeech: "speech",
  levelSilent: "silent",
  notice: {
    MIC_DENIED: "Microphone access is off: allow Notey under System Settings → Privacy & Security → Microphone",
    SYSTEM_AUDIO_SILENT: `No system audio received — if others are speaking, allow Notey under ${MACOS_SYSTEM_AUDIO_SETTING}`,
    /** The system-audio source failed (start or mid-session); Me goes on. Nothing is kept for later. */
    SYSTEM_AUDIO_UNAVAILABLE: `System audio can't be transcribed — only your microphone is used. If others are speaking, allow Notey under ${MACOS_SYSTEM_AUDIO_SETTING}`,
    DOWNLOAD_FAILED: "The model download failed — audio is kept",
    ENGINE_FAILED: "The transcription engine failed — audio is kept; stop now and finish the transcription later",
    AUTO_STOPPED: "Stopping: no one spoke for 15 minutes",
    SLEEP_STOPPED: "Stopping: the Mac went to sleep",
    INTERRUPTED: "The transcription process ended unexpectedly",
    WRITE_FAILED: "The transcript could not be written — Notey keeps trying, and the audio is kept",
    CAPTURE_FAILED: "Audio capture of one source stopped — transcription goes on with the other; the audio is kept to finish later",
  },
  /** CAPTURE_FAILED when the session captures one source only. */
  captureFailedOneSource: "Audio capture stopped — the audio so far is kept to finish later",
  retryDownload: "Retry download",
  dismiss: "Dismiss",

  // transcription bar after a session
  ended: {
    done: "Transcription finished",
    doneAutoStopped: "Transcription finished — stopped after 15 minutes of silence",
    doneSleepStopped: "Transcription finished — stopped when the Mac went to sleep",
    recovered: "Transcription finished (recovered)",
    failed: "Transcription ended before it could finish — audio kept",
    interrupted: "Transcription was interrupted — audio kept",
    micDenied: "Transcription could not start: allow Notey under System Settings → Privacy & Security → Microphone",
    notStarted: "Transcription could not start",
    /** Appended to `notStarted` when nothing but another try helps (SPAWN_FAILED, START_FAILED, …). */
    tryAgain: "try again; details are in transcription.log",
    transcriptsTracked:
      "Transcription could not start: this vault already has a transcripts folder with files in Git — rename or move that folder, then start the transcription again",
    runningElsewhere: "A transcription is running in another window",
  },
  /** Restoring a history version of the running transcript (Git history view). */
  readOnlyWhileRunning: "The transcript is read-only while transcription runs",
  finish: "Finish transcription",
  discard: "Discard",
  finishFailed: "Could not finish the transcription",
  finishBusy: "Another transcription is running — finish this one when it has ended",
  discardFailed: "Could not discard the audio",

  // discard confirmation
  confirmDiscardTitle: "Discard the kept audio?",
  confirmDiscard: "The audio of this transcription is deleted for good. The transcript stays as it is.",
  confirmDiscardOk: "Discard audio",

  // quitting Notey during a session (⌘Q, closing the last window)
  confirmQuitTitle: "Transcription in progress",
  confirmQuit: "Stop & finish ends the transcription and writes the rest of the transcript, then Notey quits. Cancel keeps Notey and the transcription running.",
  confirmQuitOk: "Stop & finish",
  /** Start or Finish transcription while Notey quits after Stop & finish (error QUITTING). */
  quitting: "Notey is quitting",

  // Settings → Transcription
  settings: {
    section: "Transcription",
    modelTitle: "Model",
    modelDescription: "Used from the next transcription on. Models run on this Mac; a model is downloaded once, here or when a transcription first needs it.",
    modelLabel: "Transcription model",
    checkingDownloads: "Checking downloads…",
    stateUnknown: "Size and download state unknown",
    downloaded: "Downloaded",
    downloadedSuffix: "downloaded",
    downloadsLater: "Downloads when a transcription starts",
    downloadsLaterSuffix: "downloads when a transcription starts",
    modelHint: "Cohere Transcribe 2 is the most accurate. Nano is smaller and faster, for Macs where the text falls behind.",
    // model management (downloads list)
    modelsTitle: "Downloaded models",
    modelsDescription: "Download a model ahead of time, or delete one to free disk space. Downloads go on when Settings is closed.",
    notDownloaded: "Not downloaded",
    downloading: "Downloading",
    downloadingForSession: "Downloading for the running transcription",
    downloadPreparing: "Preparing the download…",
    downloadFailed: "Download failed",
    inUse: "in use by the running transcription",
    download: "Download",
    cancel: "Cancel",
    delete: "Delete",
    retry: "Retry",
    /** Accessible names: `<prefix> <model name>`. */
    downloadOf: "Download",
    cancelDownloadOf: "Cancel download of",
    deleteOf: "Delete",
    retryDownloadOf: "Retry download of",
    progressOf: "Download progress of",
    /** Units of the progress text: `105 of 528 MB · 19 %`. */
    progressOfWord: "of",
    modelError: {
      DOWNLOAD_FAILED: "The download failed. Check the internet connection, then try again.",
      IO_FAILED: "The model could not be saved. Check that the disk has free space, then try again.",
      UNKNOWN_MODEL: "This model is not available in this version of Notey.",
      other: "The download stopped unexpectedly. Try again; details are in transcription.log.",
    },
    downloadNotStarted: "Could not start the download",
    downloadNotStartedHint: "Try again; details are in transcription.log.",
    /** Delete confirmation: `<title prefix> <model name>?`, then `<body start> (<size>) <body end>`. */
    confirmDeleteTitle: "Delete",
    confirmDeleteBodyStart: "The model",
    confirmDeleteBodyEnd: "is removed from this Mac. It is downloaded again the next time you transcribe with it.",
    confirmDeleteOk: "Delete",
    confirmDeleteCancel: "Cancel",
    deleteFailed: "Could not delete the model",
    deleteError: {
      MODEL_IN_USE: "it is in use by the running transcription",
      MODEL_BUSY: "it is being downloaded",
      other: "details are in transcription.log",
    },
    audioTitle: "Audio",
    echoCancellation: "Echo cancellation",
    echoCancellationHint: "Keeps the other participants' voices coming from your speakers out of your own lines. Not needed with headphones.",
  },

  // launch-time recovery offer (a toast, one of the few; see TranscriptionRecovery.tsx)
  recoveryTitle: "An interrupted transcription was found",
  recoveryUntranscribed: "not transcribed yet",
  discardOnlyTitle: "Leftover transcription audio was found",
  discardOnly: "It cannot be finished; only discarding is possible",
} as const;
