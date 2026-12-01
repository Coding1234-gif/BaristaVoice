import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:just_audio/just_audio.dart';

import '../data/tts/text_chunker.dart';
import '../data/tts/tts_service.dart';
import 'providers.dart';

/// Sentences shorter than this play back-to-back in one request; a reply
/// longer than this splits at sentence boundaries so the first sentence can
/// start playing while later ones are still being synthesized. Kept short
/// (most single-sentence barista replies are well under this) so pipelining
/// actually kicks in instead of only mattering for unusually long replies.
const _ttsChunkLength = 150;

/// Wraps a synthesized audio chunk as a data URI so just_audio can play it
/// straight from memory — no temp files, works the same on web and native.
AudioSource _audioSourceFor(Uint8List bytes, {String mimeType = 'audio/mpeg'}) =>
    AudioSource.uri(Uri.dataFromBytes(bytes, mimeType: mimeType));

/// A ~50ms silent WAV clip, built in code so there's no bundled asset. Used
/// only to "spend" a user gesture on browsers that require one before any
/// audio can play — see [TtsPlaybackController.unlockAudio].
Uint8List _silentWavBytes() {
  const sampleRate = 8000;
  const numSamples = 400;
  const bitsPerSample = 16;
  const numChannels = 1;
  const bytesPerSample = bitsPerSample ~/ 8;
  const dataSize = numSamples * numChannels * bytesPerSample;
  const byteRate = sampleRate * numChannels * bytesPerSample;
  const blockAlign = numChannels * bytesPerSample;

  final buffer = ByteData(44 + dataSize);
  void writeString(int offset, String s) {
    for (var i = 0; i < s.length; i++) {
      buffer.setUint8(offset + i, s.codeUnitAt(i));
    }
  }

  writeString(0, 'RIFF');
  buffer.setUint32(4, 36 + dataSize, Endian.little);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  buffer.setUint32(16, 16, Endian.little);
  buffer.setUint16(20, 1, Endian.little);
  buffer.setUint16(22, numChannels, Endian.little);
  buffer.setUint32(24, sampleRate, Endian.little);
  buffer.setUint32(28, byteRate, Endian.little);
  buffer.setUint16(32, blockAlign, Endian.little);
  buffer.setUint16(34, bitsPerSample, Endian.little);
  writeString(36, 'data');
  buffer.setUint32(40, dataSize, Endian.little);
  // Remaining bytes are already zero-initialized, i.e. silence.

  return buffer.buffer.asUint8List();
}

enum TtsPlaybackStatus {
  idle,
  loading,
  speaking,

  /// Synthesis succeeded but the browser refused to start playback without
  /// a fresh user gesture (autoplay policy). [TtsPlaybackController.retryBlockedPlayback]
  /// resumes the already-loaded audio.
  blocked,

  /// The spoken reply failed — nothing, or only part of it, was heard. The
  /// reply text is on screen regardless; [TtsPlaybackController.replayLast]
  /// tries the voice again.
  error,
}

class TtsPlaybackState {
  final TtsPlaybackStatus status;
  final String? errorMessage;

  const TtsPlaybackState({
    this.status = TtsPlaybackStatus.idle,
    this.errorMessage,
  });
}

/// The slice of an audio player the controller needs. A seam so the playback
/// state machine (retries, late chunks, partial failures) can be tested
/// without a platform audio plugin.
abstract class SpeechPlayer {
  /// Fires each time everything queued so far has finished playing.
  Stream<void> get completed;

  /// Whether the player is sitting at the end of its queue right now.
  bool get isCompleted;

  /// Replaces the queue with one clip.
  Future<void> setSource(Uint8List bytes, {String mimeType = 'audio/mpeg'});

  /// Adds a clip to the end of the queue (does not start it by itself if the
  /// queue had already finished).
  Future<void> append(Uint8List bytes);

  /// Plays from the current position; completes when playback ends.
  Future<void> play();

  /// Jumps to the start of the clip at [index] in the queue and plays on.
  Future<void> playFrom(int index);

  Future<void> stop();
  Future<void> dispose();
}

class JustAudioSpeechPlayer implements SpeechPlayer {
  final AudioPlayer _player = AudioPlayer();

  @override
  Stream<void> get completed =>
      _player.processingStateStream.where((s) => s == ProcessingState.completed);

  @override
  bool get isCompleted => _player.processingState == ProcessingState.completed;

  @override
  Future<void> setSource(Uint8List bytes, {String mimeType = 'audio/mpeg'}) =>
      _player.setAudioSources([_audioSourceFor(bytes, mimeType: mimeType)]);

  @override
  Future<void> append(Uint8List bytes) => _player.addAudioSources([_audioSourceFor(bytes)]);

  @override
  Future<void> play() => _player.play();

  @override
  Future<void> playFrom(int index) async {
    await _player.seek(Duration.zero, index: index);
    return _player.play();
  }

  @override
  Future<void> stop() => _player.stop();

  @override
  Future<void> dispose() => _player.dispose();
}

/// Drives "play this reply out loud": fetches audio for [speak]'s text from
/// [TtsService], chunking long replies at sentence boundaries so playback of
/// the first chunk can start while later chunks are still being synthesized,
/// then queues them back-to-back on a single shared player. That one shared
/// player is what guarantees only one TTS stream is ever playing at a time —
/// a new [speak] call always stops whatever it was doing first, which is also
/// what makes tap-to-interrupt (barge-in) work.
///
/// Failure handling (M3/M6): a transient synthesis failure is retried once;
/// a failure that survives is logged and surfaced as
/// [TtsPlaybackStatus.error] (the kiosk shows it with a replay button); a
/// failure in a LATER chunk never cuts off audio that is already playing — it
/// is reported when that audio ends; and a chunk that arrives after the
/// earlier audio has already finished is started explicitly rather than
/// being queued behind a player that has stopped.
class TtsPlaybackController extends StateNotifier<TtsPlaybackState> {
  final TtsService _tts;
  final SpeechPlayer _player;
  final Duration retryDelay;
  int _requestId = 0;
  String? _lastText;

  /// Chunks of the current reply that are still being synthesized. While any
  /// are outstanding, "everything queued has finished" is NOT the end of the
  /// reply.
  int _chunksPending = 0;

  /// A later chunk failed while earlier audio was still playing; shown once
  /// that audio finishes, so the reply isn't cut off mid-sentence.
  TtsPlaybackState? _deferredError;
  StreamSubscription<void>? _completedSub;

  TtsPlaybackController(
    this._tts, {
    SpeechPlayer? player,
    this.retryDelay = const Duration(milliseconds: 600),
  })  : _player = player ?? JustAudioSpeechPlayer(),
        super(const TtsPlaybackState()) {
    _completedSub = _player.completed.listen((_) => _onQueueFinished());
  }

  void _onQueueFinished() {
    if (!mounted) return;
    if (_chunksPending > 0) {
      // The audio so far ended but the reply isn't over: the next chunk is
      // still on its way. Not idle — the kiosk must not treat this as done.
      state = const TtsPlaybackState(status: TtsPlaybackStatus.loading);
      return;
    }
    final deferred = _deferredError;
    _deferredError = null;
    state = deferred ?? const TtsPlaybackState();
  }

  /// Plays and immediately stops a near-silent clip. Call this directly
  /// from a user gesture (e.g. the "Start Order" button's `onPressed`) —
  /// browsers only allow *programmatic* audio playback without a fresh
  /// gesture once a real playback has already succeeded inside one. This
  /// spends that gesture up front so automatic TTS playback later in the
  /// conversation isn't blocked. Returns false if even this failed, meaning
  /// the browser still requires a gesture per playback.
  Future<bool> unlockAudio() async {
    try {
      await _player.setSource(_silentWavBytes(), mimeType: 'audio/wav');
      await _player.play();
      await _player.stop();
      return true;
    } catch (_) {
      return false;
    }
  }

  /// One chunk's audio, with a single retry for a transient failure (network
  /// drop, provider 502/503). Timeouts and rate limits are NOT retried: the
  /// first already cost the customer seconds, the second only gets worse.
  Future<Uint8List> _synthesize(String chunk, int number, int total, int requestId) async {
    try {
      return await _tts.textToSpeech(chunk);
    } on TtsException catch (e) {
      debugPrint('[tts] chunk $number/$total failed: ${e.message}${e.retryable ? ' (retrying once)' : ''}');
      if (!e.retryable) rethrow;
      await Future<void>.delayed(retryDelay);
      if (requestId != _requestId) rethrow; // superseded while waiting
      return await _tts.textToSpeech(chunk);
    }
  }

  void _playUnlessBlocked(Future<void> playing, int requestId) {
    unawaited(playing.catchError((Object _) {
      // The source loaded fine, so a failure here is almost always the
      // browser's autoplay policy refusing playback outside a user
      // gesture, not a real playback error.
      if (requestId == _requestId && mounted) {
        state = const TtsPlaybackState(
          status: TtsPlaybackStatus.blocked,
          errorMessage: 'Tap "Enable Audio" to allow sound.',
        );
      }
    }));
  }

  void _fail(int requestId, String message, {required bool audioQueued}) {
    if (requestId != _requestId || !mounted) return;
    _chunksPending = 0;
    final error = TtsPlaybackState(status: TtsPlaybackStatus.error, errorMessage: message);
    if (audioQueued && state.status == TtsPlaybackStatus.speaking && !_player.isCompleted) {
      // Part of the reply is playing right now: let it finish, then say so.
      _deferredError = error;
    } else {
      state = error;
    }
  }

  Future<void> speak(String text) async {
    final requestId = ++_requestId;
    _deferredError = null;
    _chunksPending = 0;
    await _player.stop();
    if (requestId != _requestId) return;

    final chunks = chunkTextForSpeech(text, maxChunkLength: _ttsChunkLength);
    if (chunks.isEmpty) {
      state = const TtsPlaybackState(
        status: TtsPlaybackStatus.error,
        errorMessage: 'There is no text to speak.',
      );
      return;
    }
    _lastText = text;

    state = const TtsPlaybackState(status: TtsPlaybackStatus.loading);
    var queued = 0;

    try {
      final firstBytes = await _synthesize(chunks.first, 1, chunks.length, requestId);
      if (requestId != _requestId) return;

      await _player.setSource(firstBytes);
      if (requestId != _requestId) return;
      queued = 1;
      _chunksPending = chunks.length - 1;

      state = const TtsPlaybackState(status: TtsPlaybackStatus.speaking);
      _playUnlessBlocked(_player.play(), requestId);

      // Remaining chunks are appended while the first one is already
      // playing — the customer hears the reply start without waiting for
      // the whole thing to be synthesized.
      for (var i = 1; i < chunks.length; i++) {
        final bytes = await _synthesize(chunks[i], i + 1, chunks.length, requestId);
        if (requestId != _requestId) return;
        await _player.append(bytes);
        if (requestId != _requestId) return;
        queued++;
        _chunksPending--;
        if (_player.isCompleted) {
          // Everything queued before this chunk had already finished, so the
          // player is parked at the end of its queue and would never reach
          // the new clip on its own: start it.
          state = const TtsPlaybackState(status: TtsPlaybackStatus.speaking);
          _playUnlessBlocked(_player.playFrom(queued - 1), requestId);
        }
      }
    } on TtsException catch (e) {
      debugPrint('[tts] giving up on reply: ${e.message}');
      _fail(requestId, e.message, audioQueued: queued > 0);
    } catch (e) {
      debugPrint('[tts] unexpected playback error: $e');
      _fail(requestId, 'Could not play speech.', audioQueued: queued > 0);
    }
  }

  /// Speaks the last reply again from scratch — the "voice failed, try
  /// again" action. No-op if nothing has been spoken yet.
  Future<void> replayLast() async {
    final text = _lastText;
    if (text == null) return;
    await speak(text);
  }

  /// Resumes the audio already loaded from the last [speak] call after a
  /// [TtsPlaybackStatus.blocked] state — call from a fresh user gesture
  /// (the "Enable Audio" tap). No re-synthesis needed.
  Future<void> retryBlockedPlayback() async {
    if (state.status != TtsPlaybackStatus.blocked) return;
    final requestId = _requestId;
    try {
      await _player.play();
      if (requestId == _requestId) {
        state = const TtsPlaybackState(status: TtsPlaybackStatus.speaking);
      }
    } catch (_) {
      if (requestId == _requestId) {
        state = const TtsPlaybackState(
          status: TtsPlaybackStatus.blocked,
          errorMessage: 'Tap "Enable Audio" to allow sound.',
        );
      }
    }
  }

  Future<void> stop() async {
    _requestId++;
    _deferredError = null;
    _chunksPending = 0;
    await _player.stop();
    state = const TtsPlaybackState();
  }

  @override
  void dispose() {
    _completedSub?.cancel();
    _player.dispose();
    super.dispose();
  }
}

final ttsPlaybackControllerProvider =
    StateNotifierProvider<TtsPlaybackController, TtsPlaybackState>((ref) {
  final controller = TtsPlaybackController(ref.watch(ttsServiceProvider));
  ref.onDispose(controller.dispose);
  return controller;
});
