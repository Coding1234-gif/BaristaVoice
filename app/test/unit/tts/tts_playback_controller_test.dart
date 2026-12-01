// M3 / M6: the TTS playback state machine — retries, failures that used to be
// invisible, and the chunk that arrives after earlier audio already ended.
import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';

import 'package:barista_voice/data/tts/text_chunker.dart';
import 'package:barista_voice/data/tts/tts_service.dart';
import 'package:barista_voice/state/tts_playback_controller.dart';

/// A player the test drives by hand, with just_audio's semantics where they
/// matter: `play()` finishes when playback ends, and a clip appended after the
/// queue has completed does NOT start by itself.
class _FakePlayer implements SpeechPlayer {
  final _completed = StreamController<void>.broadcast(sync: true);
  final queue = <Uint8List>[];
  final playFromCalls = <int>[];
  var playCalls = 0;
  var stopCalls = 0;
  @override
  var isCompleted = false;
  Object? playError;

  @override
  Stream<void> get completed => _completed.stream;

  /// The platform reports that everything queued so far has finished.
  void finishQueue() {
    isCompleted = true;
    _completed.add(null);
  }

  @override
  Future<void> setSource(Uint8List bytes, {String mimeType = 'audio/mpeg'}) async {
    queue
      ..clear()
      ..add(bytes);
    isCompleted = false;
  }

  @override
  Future<void> append(Uint8List bytes) async => queue.add(bytes);

  @override
  Future<void> play() {
    playCalls++;
    if (playError != null) return Future.error(playError!);
    return Completer<void>().future; // ends when the test says so
  }

  @override
  Future<void> playFrom(int index) {
    playFromCalls.add(index);
    isCompleted = false;
    return Completer<void>().future;
  }

  @override
  Future<void> stop() async {
    stopCalls++;
    isCompleted = false;
  }

  @override
  Future<void> dispose() async => _completed.close();
}

/// Each call to textToSpeech is answered by the test, so the order and timing
/// of chunk results is fully controlled.
class _ScriptedTts implements TtsService {
  final calls = <String>[];
  final _pending = <Completer<Uint8List>>[];

  @override
  Future<Uint8List> textToSpeech(String text) {
    calls.add(text);
    final c = Completer<Uint8List>();
    _pending.add(c);
    return c.future;
  }

  void succeed(int call) => _pending[call].complete(Uint8List.fromList([call + 1]));
  void fail(int call, {bool retryable = false, String message = 'boom'}) =>
      _pending[call].completeError(TtsException(message, retryable: retryable));
}

Future<void> pump() => Future<void>.delayed(Duration.zero);

/// Text long enough to split into several chunks (the controller's limit is 150).
final String _long = List.generate(
  4,
  (i) => 'Sentence number $i is here and it runs on for a good while to fill space.',
).join(' ');

void main() {
  late _FakePlayer player;
  late _ScriptedTts tts;
  late TtsPlaybackController c;

  setUp(() {
    player = _FakePlayer();
    tts = _ScriptedTts();
    c = TtsPlaybackController(tts, player: player, retryDelay: Duration.zero);
  });

  tearDown(() => c.dispose());

  test('precondition: the long text really splits into more than one chunk', () {
    expect(chunkTextForSpeech(_long, maxChunkLength: 150).length, greaterThanOrEqualTo(2));
  });

  group('a normal reply', () {
    test('loads, speaks, then returns to idle when the audio ends', () async {
      unawaited(c.speak('One latte.'));
      await pump();
      expect(c.state.status, TtsPlaybackStatus.loading);

      tts.succeed(0);
      await pump();
      expect(c.state.status, TtsPlaybackStatus.speaking);
      expect(player.playCalls, 1);

      player.finishQueue();
      expect(c.state.status, TtsPlaybackStatus.idle);
    });
  });

  group('M3: failures are no longer swallowed', () {
    test('a permanent failure surfaces as an error with its message — and is not retried', () async {
      unawaited(c.speak('One latte.'));
      await pump();
      tts.fail(0, message: 'The speech service is rate limited right now.');
      await pump();

      expect(c.state.status, TtsPlaybackStatus.error);
      expect(c.state.errorMessage, contains('rate limited'));
      expect(tts.calls, hasLength(1), reason: 'rate limits/timeouts must not be retried');
      expect(player.playCalls, 0);
    });

    test('a transient failure is retried once and the customer still hears the reply', () async {
      unawaited(c.speak('One latte.'));
      await pump();
      tts.fail(0, retryable: true, message: 'Could not reach the speech service.');
      await pump();
      await pump(); // the retry waits one event-loop turn
      expect(tts.calls, hasLength(2), reason: 'one retry');
      expect(c.state.status, TtsPlaybackStatus.loading, reason: 'no error shown while retrying');

      tts.succeed(1);
      await pump();
      expect(c.state.status, TtsPlaybackStatus.speaking);
    });

    test('a transient failure that repeats gives up after ONE retry and shows the error', () async {
      unawaited(c.speak('One latte.'));
      await pump();
      tts.fail(0, retryable: true);
      await pump();
      await pump();
      tts.fail(1, retryable: true, message: 'still down');
      await pump();

      expect(tts.calls, hasLength(2), reason: 'never more than one retry');
      expect(c.state.status, TtsPlaybackStatus.error);
      expect(c.state.errorMessage, 'still down');
    });

    test('replayLast speaks the same reply again after a failure', () async {
      unawaited(c.speak('One latte.'));
      await pump();
      tts.fail(0);
      await pump();
      expect(c.state.status, TtsPlaybackStatus.error);

      unawaited(c.replayLast());
      await pump();
      expect(tts.calls, ['One latte.', 'One latte.']);
      tts.succeed(1);
      await pump();
      expect(c.state.status, TtsPlaybackStatus.speaking);
    });

    test('replayLast before anything was spoken does nothing', () async {
      await c.replayLast();
      expect(tts.calls, isEmpty);
      expect(c.state.status, TtsPlaybackStatus.idle);
    });

    test('the autoplay-blocked state still works', () async {
      player.playError = StateError('NotAllowedError');
      unawaited(c.speak('One latte.'));
      await pump();
      tts.succeed(0);
      await pump();
      await pump();
      expect(c.state.status, TtsPlaybackStatus.blocked);
    });
  });

  group('a later chunk fails', () {
    test('while earlier audio is still playing: it is NOT cut off, and the failure is shown when it ends', () async {
      unawaited(c.speak(_long));
      await pump();
      tts.succeed(0);
      await pump();
      expect(c.state.status, TtsPlaybackStatus.speaking);

      tts.fail(1, message: 'chunk two failed');
      await pump();
      expect(c.state.status, TtsPlaybackStatus.speaking, reason: 'what is playing keeps playing');

      player.finishQueue();
      expect(c.state.status, TtsPlaybackStatus.error, reason: 'the customer is told the rest was lost');
      expect(c.state.errorMessage, 'chunk two failed');
    });

    test('after the earlier audio already ended: the error shows at once', () async {
      unawaited(c.speak(_long));
      await pump();
      tts.succeed(0);
      await pump();
      player.finishQueue();
      expect(c.state.status, TtsPlaybackStatus.loading);

      tts.fail(1, message: 'late failure');
      await pump();
      expect(c.state.status, TtsPlaybackStatus.error);
    });
  });

  group('M6: a chunk that arrives after the earlier audio ended', () {
    test('is started explicitly, and the kiosk is not idle while it is awaited', () async {
      unawaited(c.speak(_long));
      await pump();
      tts.succeed(0);
      await pump();

      // Chunk 1 ends before chunk 2's audio is ready.
      player.finishQueue();
      expect(c.state.status, TtsPlaybackStatus.loading, reason: 'reply not over: must not read as idle/done');

      tts.succeed(1);
      await pump();
      expect(player.queue, hasLength(2));
      expect(player.playFromCalls, [1], reason: 'queued behind a finished player it would never have played');
      expect(c.state.status, TtsPlaybackStatus.speaking);
    });

    test('arriving while the earlier audio is still playing just queues (no restart)', () async {
      unawaited(c.speak(_long));
      await pump();
      tts.succeed(0);
      await pump();
      tts.succeed(1);
      await pump();

      expect(player.queue, hasLength(2));
      expect(player.playFromCalls, isEmpty);
      expect(c.state.status, TtsPlaybackStatus.speaking);
    });

    test('the reply only ends when its LAST chunk has played', () async {
      final chunks = chunkTextForSpeech(_long, maxChunkLength: 150).length;
      unawaited(c.speak(_long));
      await pump();
      for (var i = 0; i < chunks; i++) {
        tts.succeed(i);
        await pump();
      }
      expect(c.state.status, TtsPlaybackStatus.speaking);
      player.finishQueue();
      expect(c.state.status, TtsPlaybackStatus.idle);
    });
  });

  group('superseded replies', () {
    test('a new reply (or stop) makes a stale chunk result harmless', () async {
      unawaited(c.speak(_long));
      await pump();
      tts.succeed(0);
      await pump();

      unawaited(c.speak('Next reply.'));
      await pump();
      tts.fail(1, message: 'stale failure from the old reply');
      await pump();
      expect(c.state.status, isNot(TtsPlaybackStatus.error), reason: 'old reply must not clobber the new one');

      tts.succeed(2);
      await pump();
      expect(c.state.status, TtsPlaybackStatus.speaking);
    });

    test('stop() clears everything, including a deferred failure', () async {
      unawaited(c.speak(_long));
      await pump();
      tts.succeed(0);
      await pump();
      tts.fail(1);
      await pump();

      await c.stop();
      expect(c.state.status, TtsPlaybackStatus.idle);
      player.finishQueue();
      expect(c.state.status, TtsPlaybackStatus.idle, reason: 'no stale error resurfaces');
    });
  });

  group('error classification (service)', () {
    // The transient/permanent decision is made in ElevenLabsTtsService; see
    // elevenlabs_tts_service_test.dart.
    test('TtsException defaults to not retryable', () {
      expect(const TtsException('x').retryable, isFalse);
    });
  });
}
