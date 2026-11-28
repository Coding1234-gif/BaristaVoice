import 'dart:async';

import 'package:flutter/foundation.dart' show kIsWeb, debugPrint;
import 'package:permission_handler/permission_handler.dart';
import 'package:speech_to_text/speech_to_text.dart' as stt;

/// Thin wrapper around `speech_to_text` (native STT on iOS/Android, Web
/// Speech API on web) so the rest of the app depends on a small interface
/// instead of the plugin directly.
///
/// ## Callback ownership (read this before touching the listeners)
///
/// `SpeechToText.initialize()` registers its status/error callbacks ONLY on
/// the first successful call — every later call returns early and silently
/// ignores the callbacks it is given (speech_to_text.dart, `initialize`).
/// The plugin is also a process-wide singleton (`SpeechToText()` factory),
/// while this service outlives `KioskController` (it is a plain `Provider`,
/// the controller is rebuilt whenever the café or menu changes). Handing the
/// controller's closures straight to the plugin therefore left every
/// controller after the first one without status/error events — and the old,
/// disposed one receiving them instead.
///
/// So the plugin is wired up ONCE, to this service's own forwarding methods
/// ([_onPluginStatus], [_onPluginError]), and this service decides who hears
/// what:
///
/// * **Owner** — the one object (the live `KioskController`) that most
///   recently called [initialize]. Only the owner's handlers are ever
///   invoked. [detach] (called from the controller's `dispose`) removes them
///   and ends any session the owner left running.
/// * **Session** — one [startListening] call. Every event is attributed to
///   the session that is current at the time; once a session ends (terminal
///   status, error, [stop], [cancel], [detach], watchdog, or a newer
///   session) nothing from it reaches anyone again. A terminal status that
///   arrives before the new session's own `listening` status is a leftover
///   from the previous recognizer and is dropped.
/// * **Watchdog** — a session that never produces a terminal event (a
///   platform that fails to report `notListening`/`done`) is ended by a
///   timer and reported to the owner as `done`, so the UI can always
///   recover.
class SpeechService {
  SpeechService({
    stt.SpeechToText? speech,
    Future<bool> Function()? requestPermission,
    Future<bool> Function()? isPermissionPermanentlyDeniedCheck,
  })  : _speech = speech ?? stt.SpeechToText(),
        _requestPermission = requestPermission ?? _defaultRequestPermission,
        _isPermanentlyDeniedCheck =
            isPermissionPermanentlyDeniedCheck ?? _defaultIsPermanentlyDenied;

  final stt.SpeechToText _speech;
  final Future<bool> Function() _requestPermission;
  final Future<bool> Function() _isPermanentlyDeniedCheck;

  bool _isInitialized = false;

  // --- Ownership -----------------------------------------------------------
  Object? _owner;
  void Function(String status)? _onStatus;
  void Function(String error)? _onError;

  // --- Current session -----------------------------------------------------
  int _sessionId = 0;
  bool _sessionActive = false;
  bool _sessionSawListening = false;
  Timer? _watchdog;

  /// How long past `listenFor` a session may stay silent before the watchdog
  /// declares it over. The plugin's own timers normally stop it at
  /// `listenFor`; this only fires if the platform never reports back.
  static const Duration watchdogGrace = Duration(seconds: 4);

  static Future<bool> _defaultRequestPermission() async {
    if (kIsWeb) return true;
    final status = await Permission.speech.request();
    return status.isGranted;
  }

  static Future<bool> _defaultIsPermanentlyDenied() async {
    if (kIsWeb) return false;
    return Permission.speech.isPermanentlyDenied;
  }

  /// Requests mic/speech permission BEFORE handing off to speech_to_text's
  /// own `initialize()`, rather than letting that call trigger the OS
  /// permission prompt itself. Without this, the very first "Start Order" ->
  /// tap-mic on a fresh install races the permission dialog: initialize()
  /// (and the listen() right after it) can return false/fail while the
  /// prompt is still on screen, so the customer has to tap the mic again
  /// once they've actually granted it — the "had to try 2-3 times" symptom.
  /// `Permission.speech` is the one to request here, not
  /// `Permission.microphone` — the permission_handler docs are explicit that
  /// on iOS this requests actual speech-recognition access (not just mic
  /// access), which is what `speech_to_text` needs there; on Android it's
  /// equivalent to requesting the microphone permission. No-op on web: the
  /// browser handles its own permission prompt synchronously inside the Web
  /// Speech API call, and permission_handler doesn't support web anyway.
  Future<bool> _ensurePermission() => _requestPermission();

  /// True only when the customer has already said "don't allow" once before
  /// — re-requesting won't show the OS prompt again in that case, so the UI
  /// needs a different message pointing them at Settings instead of just
  /// "tap the mic to try again".
  Future<bool> get isPermissionPermanentlyDenied => _isPermanentlyDeniedCheck();

  /// Makes [owner] the one object that hears this service's status and error
  /// events, then (first call only) initialises the plugin. Safe to call on
  /// every mic tap and from a newer owner than the one that initialised the
  /// plugin: the handlers are always re-bound, the plugin is only
  /// initialised once.
  ///
  /// Taking over from a different owner ends whatever session that owner had
  /// running.
  Future<bool> initialize({
    required Object owner,
    required void Function(String status) onStatus,
    required void Function(String error) onError,
  }) async {
    if (!identical(_owner, owner)) {
      _endSession(cancelPlugin: true);
    }
    _owner = owner;
    _onStatus = onStatus;
    _onError = onError;

    if (_isInitialized) return true;

    final permitted = await _ensurePermission();
    if (!permitted) return false;

    // The plugin keeps only the FIRST callbacks it is ever given, so these
    // must be the service's own forwarders and never an owner's closures.
    _isInitialized = await _speech.initialize(
      onStatus: _onPluginStatus,
      onError: (error) => _onPluginError(error.errorMsg),
    );
    return _isInitialized;
  }

  bool get isAvailable => _isInitialized;
  bool get isListening => _speech.isListening;

  /// True while a listening session started by [startListening] has not yet
  /// ended (as far as this service is concerned).
  bool get hasActiveSession => _sessionActive;

  // How long the recognizer waits in silence before treating the utterance
  // as finished. Implemented entirely in the `speech_to_text` package's
  // shared Dart layer (speech_to_text.dart's _setupListenAndPause/
  // _stopOnPauseOrListen) — NOT per-platform — so it applies identically on
  // web: a timer resets on every distinct interim result and calls stop()
  // once it elapses with no new one.
  //
  // Native platforms recognize locally (or with a fast, low-latency cloud
  // round-trip) and emit interim results in a steady stream as the user
  // speaks, so a short pause reliably means "the customer paused" rather
  // than "the recognizer is still working." The web backend (Chrome's Web
  // Speech API) is materially slower and chunkier — interim results can be
  // seconds apart even while the customer is actively mid-sentence — so the
  // same short pause fires on ordinary recognition latency, not a real
  // pause, and cuts the order off almost immediately (confirmed via
  // [speech] debug logs: `pauseFor` elapsing ~1.3s after only an initial
  // empty interim result, well before the customer finished speaking).
  static const Duration _nativePauseFor = Duration(milliseconds: 1300);
  static const Duration _webPauseFor = Duration(milliseconds: 3500);

  // speech_to_text starts the `pauseFor` countdown the moment listening
  // begins, not when the customer starts talking — so with the 1.3s native
  // pause, anyone who took longer than ~1.3s to start speaking (or a
  // recognizer slow to emit its first partial, e.g. the Android emulator's)
  // was cut off with "I didn't catch anything" before saying a word
  // (confirmed 2026-09-24 via `dumpsys audio`: every recognizer session
  // lasted 1.0-1.3s while Google Assistant on the same emulator worked).
  // So allow a long silence before the first words, then tighten to the
  // normal end-of-utterance pause via `changePauseFor` once speech arrives.
  static const Duration _initialPauseFor = Duration(seconds: 6);

  /// Starts a new listening session for [owner] and returns true once the
  /// plugin accepted it. Any session still running is ended first, so at
  /// most one is ever live and a previous session's late events can't be
  /// mistaken for the new one's.
  ///
  /// Returns false (and starts nothing) if [owner] isn't the current owner —
  /// i.e. a controller that has since been replaced. Throws whatever the
  /// plugin throws if `listen` itself fails; the session is ended first so
  /// no state is left behind.
  Future<bool> startListening({
    required Object owner,
    required void Function(String text, bool isFinal) onResult,
    Duration listenFor = const Duration(seconds: 12),
    Duration? pauseFor,
  }) async {
    if (!identical(_owner, owner) || !_isInitialized) return false;

    // A leftover session (e.g. a mic tap during `speaking` that raced a
    // recognizer still winding down) must be fully closed before a new one
    // exists, or its trailing events would be attributed to this one.
    if (_sessionActive) _endSession(cancelPlugin: true);

    final speakingPauseFor = pauseFor ?? (kIsWeb ? _webPauseFor : _nativePauseFor);
    final initialPauseFor =
        speakingPauseFor > _initialPauseFor ? speakingPauseFor : _initialPauseFor;

    final id = ++_sessionId;
    _sessionActive = true;
    _sessionSawListening = false;
    _watchdog?.cancel();
    _watchdog = Timer(listenFor + watchdogGrace, () => _onWatchdog(id));

    var heardSpeech = false;
    try {
      await _speech.listen(
        onResult: (result) {
          // Results from a session that has ended (stopped, cancelled,
          // replaced, owner gone) are discarded here — never forwarded.
          if (!_isCurrent(id)) return;
          if (!heardSpeech && result.recognizedWords.trim().isNotEmpty) {
            heardSpeech = true;
            if (_speech.isListening) _speech.changePauseFor(speakingPauseFor);
          }
          onResult(result.recognizedWords, result.finalResult);
        },
        listenOptions: stt.SpeechListenOptions(
          partialResults: true,
          cancelOnError: true,
          // `dictation`, not `confirmation`: a café order is a full sentence
          // ("a large oat milk latte with an extra shot"), not a short
          // yes/no/maybe. `confirmation` biases the recognizer's endpointing
          // toward short utterances, which was cutting orders off or
          // mis-hearing them mid-sentence.
          listenMode: stt.ListenMode.dictation,
          listenFor: listenFor,
          pauseFor: initialPauseFor,
        ),
      );
    } catch (_) {
      if (_isCurrent(id)) _endSession(cancelPlugin: true);
      rethrow;
    }
    return _isCurrent(id);
  }

  /// Stops listening for [owner]'s session and drops anything the recognizer
  /// still emits for it (including the final result `stop` normally
  /// triggers). No-op if [owner] isn't the current owner.
  Future<void> stop(Object owner) async {
    if (!identical(_owner, owner)) return;
    _endSession(cancelPlugin: false);
    await _safely(_speech.stop);
  }

  /// Like [stop] but tells the recognizer to discard the audio.
  Future<void> cancel(Object owner) async {
    if (!identical(_owner, owner)) return;
    _endSession(cancelPlugin: false);
    await _safely(_speech.cancel);
  }

  /// Releases [owner]'s claim: its handlers are removed and any session it
  /// left running is cancelled (the mic must not stay open for a controller
  /// that no longer exists). No-op if a newer owner has already taken over.
  void detach(Object owner) {
    if (!identical(_owner, owner)) return;
    _endSession(cancelPlugin: true);
    _owner = null;
    _onStatus = null;
    _onError = null;
  }

  // --- Plugin → owner routing ---------------------------------------------

  bool _isCurrent(int id) => _sessionActive && _sessionId == id;

  void _onPluginStatus(String status) {
    if (!_sessionActive) return; // between sessions: nothing is listening

    if (status == stt.SpeechToText.listeningStatus) {
      _sessionSawListening = true;
      _onStatus?.call(status);
      return;
    }

    // A terminal status before this session's own `listening` can only be
    // the previous recognizer winding down.
    if (!_sessionSawListening) {
      debugPrint('[speech] ignoring stale "$status" from a previous session');
      return;
    }

    final handler = _onStatus;
    // `notListening`/`done` end the session: close it first so the handler
    // (which commonly calls stop()/starts new work) can't re-enter a live one.
    if (status == stt.SpeechToText.notListeningStatus ||
        status == stt.SpeechToText.doneStatus) {
      _endSession(cancelPlugin: false);
    }
    handler?.call(status);
  }

  void _onPluginError(String error) {
    if (!_sessionActive) return; // e.g. the trailing "aborted" after stop()
    final handler = _onError;
    // Whatever the error, the session is over from the owner's point of view
    // (the controller returns to idle) — release the recognizer so the mic
    // doesn't stay open behind an idle UI, and drop later events.
    _endSession(cancelPlugin: true);
    handler?.call(error);
  }

  void _onWatchdog(int id) {
    if (!_isCurrent(id)) return;
    debugPrint('[speech] watchdog: session $id produced no terminal event');
    final handler = _onStatus;
    _endSession(cancelPlugin: true);
    handler?.call(stt.SpeechToText.doneStatus);
  }

  void _endSession({required bool cancelPlugin}) {
    _watchdog?.cancel();
    _watchdog = null;
    final wasActive = _sessionActive;
    _sessionActive = false;
    _sessionSawListening = false;
    if (wasActive && cancelPlugin) {
      unawaited(_safely(_speech.cancel));
    }
  }

  Future<void> _safely(Future<void> Function() action) async {
    try {
      await action();
    } catch (e) {
      debugPrint('[speech] plugin call failed: $e');
    }
  }
}


/// What kind of speech-recognition error the platform reported. Android
/// reports `error_*` strings, the web (Web Speech API) reports its own
/// `not-allowed` / `no-speech` / ... codes, and both arrive here as the raw
/// string. Telling them apart matters because the right thing to say differs:
/// "say that again" is useless advice when the microphone is blocked.
enum SpeechFailure { noMatch, aborted, permission, audio, network, busy, language, other }

SpeechFailure classifySpeechError(String error) {
  final e = error.toLowerCase();
  if (e.contains('no_match') || e.contains('no-speech') || e.contains('speech_timeout') || e.contains('no_speech')) {
    return SpeechFailure.noMatch;
  }
  if (e.contains('abort')) return SpeechFailure.aborted;
  if (e.contains('permission') || e.contains('not-allowed') || e.contains('not_allowed') || e.contains('service-not-allowed')) {
    return SpeechFailure.permission;
  }
  if (e.contains('audio')) return SpeechFailure.audio; // error_audio, audio-capture
  if (e.contains('network')) return SpeechFailure.network;
  if (e.contains('busy')) return SpeechFailure.busy;
  if (e.contains('language')) return SpeechFailure.language;
  return SpeechFailure.other;
}

/// What to tell the customer for [failure]. `null` means say nothing: the
/// recognizer was simply interrupted, and the kiosk just returns to idle.
String? speechFailureMessage(SpeechFailure failure) {
  switch (failure) {
    case SpeechFailure.noMatch:
      return "Sorry, I didn't quite catch that. Could you say that again?";
    case SpeechFailure.aborted:
      return null;
    case SpeechFailure.permission:
      return 'Microphone access is blocked. Allow the microphone for this app (or site) in your settings, or type your order instead.';
    case SpeechFailure.audio:
      return "I can't hear a microphone. Check it's connected and not in use by another app, or type your order instead.";
    case SpeechFailure.network:
      return 'Voice ordering needs an internet connection. Check your connection and try again, or type your order.';
    case SpeechFailure.busy:
      return 'The microphone is busy. Give it a moment, then tap the mic again.';
    case SpeechFailure.language:
      return "Voice recognition isn't available for this device's language. You can type your order instead.";
    case SpeechFailure.other:
      return 'Something went wrong with the microphone. Tap the mic to try again, or type your order.';
  }
}
