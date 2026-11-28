import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:speech_to_text/speech_to_text.dart' as stt;
// ignore: depend_on_referenced_packages
import 'package:speech_to_text_platform_interface/speech_to_text_platform_interface.dart';

import 'package:barista_voice/data/agent/conversation_turn.dart';
import 'package:barista_voice/data/agent/order_agent_service.dart';
import 'package:barista_voice/data/order/order_submission_service.dart';
import 'package:barista_voice/data/payment/payment_service.dart';
import 'package:barista_voice/data/speech/speech_service.dart';
import 'package:barista_voice/data/tts/tts_service.dart';
import 'package:barista_voice/models/menu.dart';
import 'package:barista_voice/models/order.dart';
import 'package:barista_voice/state/cafe_providers.dart';
import 'package:barista_voice/state/kiosk_controller.dart';
import 'package:barista_voice/state/providers.dart';
import 'package:barista_voice/state/tts_playback_controller.dart';

import '../speech/fake_speech_platform.dart';

/// Answers every request with a fixed reply; records what it was asked.
/// If [gate] is set, the answer is held until the test completes it.
class _Agent implements OrderAgentService {
  final transcripts = <String>[];
  final cafeIds = <String>[];
  Completer<void>? gate;

  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) async {
    transcripts.add(transcript);
    cafeIds.add(cafeId);
    if (gate != null) await gate!.future;
    return AgentTurnResult(reply: 'Got it: $transcript', order: currentOrder);
  }
}

class _SilentTtsService implements TtsService {
  @override
  Future<Uint8List> textToSpeech(String text) async => Uint8List(0);
}

class _RecordingTts extends TtsPlaybackController {
  final spoken = <String>[];
  _RecordingTts() : super(_SilentTtsService());

  @override
  Future<void> speak(String text) async => spoken.add(text);

  @override
  Future<void> stop() async {}
}

class _Unused implements OrderSubmissionService, PaymentService {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnimplementedError();
}

const _menu = CafeMenu(cafeName: 'x', items: []);

SpeechService _newSpeechService() => SpeechService(
      speech: stt.SpeechToText.withMethodChannel(),
      requestPermission: () async => true,
      isPermissionPermanentlyDeniedCheck: () async => false,
    );

KioskController _controller(SpeechService speech, OrderAgentService agent, _RecordingTts tts,
        {String cafeId = 'cafe-1'}) =>
    KioskController(speech, agent, tts, _Unused(), _Unused(), _menu, cafeId);

/// A full spoken utterance as the platform delivers it.
void _speak(FakeSpeechPlatform p, String words) {
  p.emitStatus('listening');
  p.emitResult(words);
  p.emitStatus('notListening');
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late FakeSpeechPlatform platform;

  setUp(() {
    platform = FakeSpeechPlatform();
    SpeechToTextPlatform.instance = platform;
    SharedPreferences.setMockInitialValues({});
  });

  /// Runs [body] in fake time with the microtask queue flushed by [settle].
  void fake(void Function(FakeAsync async, void Function() settle) body) {
    fakeAsync((async) => body(async, async.flushMicrotasks));
  }

  group('controller rebuilt while listening', () {
    test('the replacement controller receives status/result events and completes a turn', () {
      fake((async, settle) {
        final speech = _newSpeechService();
        final agent = _Agent();
        final tts = _RecordingTts();

        final first = _controller(speech, agent, tts);
        first.startListening();
        settle();
        platform.emitStatus('listening');
        expect(first.state.listeningStatus, ListeningStatus.listening);

        // What a café/menu change does to the Riverpod provider:
        first.dispose();
        expect(platform.cancelCalls, 1, reason: 'the microphone must not stay open for a dead controller');

        final second = _controller(speech, agent, tts);
        second.startListening();
        settle();
        expect(second.state.listeningStatus, ListeningStatus.listening);
        _speak(platform, 'a large latte');
        settle();

        // BEFORE the fix the new controller never heard 'notListening' and sat
        // in `listening` forever, disabling the mic and typed input.
        expect(agent.transcripts, ['a large latte']);
        expect(second.state.listeningStatus, ListeningStatus.idle);
        expect(second.state.assistantReply, 'Got it: a large latte');
        expect(tts.spoken, ['Got it: a large latte']);
        expect(platform.initializeCalls, 1);
        second.dispose();
      });
    });
  });

  group('real provider rebuilds', () {
    late _Agent agent;
    late _RecordingTts tts;
    late SpeechService speech;
    late ProviderContainer container;

    ProviderContainer build({required String initialCafe}) {
      agent = _Agent();
      tts = _RecordingTts();
      speech = _newSpeechService();
      return ProviderContainer(overrides: [
        speechServiceProvider.overrideWithValue(speech),
        orderAgentServiceProvider.overrideWithValue(agent),
        ttsPlaybackControllerProvider.overrideWith((ref) => tts),
        orderSubmissionServiceProvider.overrideWithValue(_Unused()),
        paymentServiceProvider.overrideWithValue(_Unused()),
        currentCafeIdProvider.overrideWith((ref) => CurrentCafeController(initialCafe)),
        // Same dependency shape as the real one: a menu per selected café.
        activeMenuProvider.overrideWith((ref) async {
          ref.watch(currentCafeIdProvider);
          return _menu;
        }),
      ]);
    }

    tearDown(() => container.dispose());

    /// Reads the controller the way the kiosk screen does, with a live
    /// listener so Riverpod rebuilds it eagerly when a dependency changes.
    KioskController live() {
      container.listen(kioskControllerProvider, (_, _) {});
      return container.read(kioskControllerProvider.notifier);
    }

    Future<void> startMic(KioskController c) async {
      await c.startListening();
      platform.emitStatus('listening');
    }

    test('changing café while listening: the new café\'s controller still hears the microphone', () async {
      container = build(initialCafe: 'cafe-1');
      await container.read(activeMenuProvider.future);
      final before = live();

      await startMic(before);
      expect(before.state.listeningStatus, ListeningStatus.listening);

      await container.read(currentCafeIdProvider.notifier).setCafe('cafe-2');
      await container.read(activeMenuProvider.future);
      await pumpEventQueue();

      final after = container.read(kioskControllerProvider.notifier);
      expect(identical(after, before), isFalse, reason: 'provider must have rebuilt the controller');
      expect(before.mounted, isFalse);
      expect(platform.cancelCalls, greaterThanOrEqualTo(1), reason: 'old controller released the mic');
      expect(after.state.listeningStatus, ListeningStatus.idle);

      await after.startListening();
      _speak(platform, 'an oat flat white');
      await pumpEventQueue();

      expect(agent.transcripts, ['an oat flat white']);
      expect(agent.cafeIds, ['cafe-2']);
      expect(after.state.listeningStatus, ListeningStatus.idle);
      expect(after.state.assistantReply, 'Got it: an oat flat white');
    });

    test('menu refresh while listening: same recovery, nothing stuck', () async {
      container = build(initialCafe: 'cafe-1');
      await container.read(activeMenuProvider.future);
      final before = live();

      await startMic(before);
      container.invalidate(activeMenuProvider);
      await container.read(activeMenuProvider.future);
      await pumpEventQueue();

      final after = container.read(kioskControllerProvider.notifier);
      expect(identical(after, before), isFalse);
      expect(before.mounted, isFalse);

      // Late events from the first recognizer must not reach anyone…
      platform.emitResult('ghost words');
      platform.emitStatus('notListening');
      await pumpEventQueue();
      expect(agent.transcripts, isEmpty);
      expect(after.state.listeningStatus, ListeningStatus.idle);

      // …and the new controller works end to end.
      await after.startListening();
      _speak(platform, 'two croissants');
      await pumpEventQueue();
      expect(agent.transcripts, ['two croissants']);
      expect(after.state.listeningStatus, ListeningStatus.idle);
    });
  });

  group('disposing while a callback is pending', () {
    test('an agent reply arriving after dispose neither throws nor speaks', () async {
      final agent = _Agent()..gate = Completer<void>();
      final tts = _RecordingTts();
      final c = _controller(_newSpeechService(), agent, tts);

      final turn = c.submitTypedText('a latte');
      await pumpEventQueue();
      expect(c.state.listeningStatus, ListeningStatus.thinking);

      c.dispose();
      agent.gate!.complete();

      await turn; // would throw "used after dispose" before the fix
      expect(tts.spoken, isEmpty);
    });

    test('a failing agent call arriving after dispose neither throws nor speaks', () async {
      final tts = _RecordingTts();
      final speech = _newSpeechService();
      final gate = Completer<void>();
      final c = _controller(
          speech,
          _FailingAfter(gate.future),
          tts);

      final turn = c.submitTypedText('a latte');
      await pumpEventQueue();
      c.dispose();
      gate.complete();

      await turn;
      expect(tts.spoken, isEmpty);
    });

    test('speech events emitted after dispose are ignored', () {
      fake((async, settle) {
        final agent = _Agent();
        final c = _controller(_newSpeechService(), agent, _RecordingTts());
        c.startListening();
        settle();
        platform.emitStatus('listening');
        c.dispose();

        // None of these may throw or reach the disposed controller.
        platform.emitResult('too late', isFinal: true);
        platform.emitStatus('notListening');
        platform.emitStatus('done');
        platform.emitError('error_no_match');
        settle();

        expect(agent.transcripts, isEmpty);
      });
    });
  });

  group('old callbacks vs a newer session', () {
    test('a leftover end-of-session event does not cancel the new session', () {
      fake((async, settle) {
        final agent = _Agent();
        final c = _controller(_newSpeechService(), agent, _RecordingTts());

        c.startListening();
        settle();
        platform.emitStatus('listening');
        c.stopListening();
        settle();

        // Barge-in style quick re-tap: the previous recognizer's shutdown
        // events land after the new session has been started.
        c.startListening();
        settle();
        platform.emitStatus('notListening'); // stale
        settle();

        expect(c.state.listeningStatus, ListeningStatus.listening,
            reason: 'a stale event must not end the new session with a false "I didn\'t catch anything"');
        expect(c.state.errorMessage, isNull);

        _speak(platform, 'a mocha');
        settle();
        expect(agent.transcripts, ['a mocha'], reason: 'submitted exactly once');
        expect(c.state.listeningStatus, ListeningStatus.idle);
        c.dispose();
      });
    });

    test('a late final result from a finished session is not submitted twice', () {
      fake((async, settle) {
        final agent = _Agent();
        final c = _controller(_newSpeechService(), agent, _RecordingTts());

        c.startListening();
        settle();
        _speak(platform, 'a latte');
        settle();
        platform.emitResult('a latte', isFinal: true); // web's synthesized late final
        settle();

        expect(agent.transcripts, ['a latte']);
        c.dispose();
      });
    });
  });

  group('stopping manually', () {
    test('stopListening returns to idle at once, releases the mic and discards late results', () {
      fake((async, settle) {
        final agent = _Agent();
        final c = _controller(_newSpeechService(), agent, _RecordingTts());

        c.startListening();
        settle();
        platform.emitStatus('listening');
        platform.emitResult('a lat');
        expect(c.state.liveTranscript, 'a lat');

        c.stopListening();
        // Interactive immediately — even before the plugin call completes.
        expect(c.state.listeningStatus, ListeningStatus.idle);
        settle();
        expect(c.state.liveTranscript, isEmpty);
        expect(platform.cancelCalls, 1);

        platform.emitResult('a latte', isFinal: true);
        platform.emitStatus('notListening');
        settle();
        expect(agent.transcripts, isEmpty);
        expect(c.state.listeningStatus, ListeningStatus.idle);
        expect(c.state.errorMessage, isNull);

        // Typed input is available again.
        c.submitTypedText('typed latte');
        settle();
        expect(agent.transcripts, ['typed latte']);
        c.dispose();
      });
    });

    test('stopListening when nothing is listening is harmless', () {
      fake((async, settle) {
        final c = _controller(_newSpeechService(), _Agent(), _RecordingTts());
        c.stopListening();
        settle();
        expect(c.state.listeningStatus, ListeningStatus.idle);
        c.dispose();
      });
    });
  });

  group('recovering from failures', () {
    test('a speech error returns to idle with a message, and the next tap works', () {
      fake((async, settle) {
        final agent = _Agent();
        final c = _controller(_newSpeechService(), agent, _RecordingTts());

        c.startListening();
        settle();
        platform.emitStatus('listening');
        platform.emitError('error_network');
        settle();

        expect(c.state.listeningStatus, ListeningStatus.idle);
        expect(c.state.errorMessage, isNotNull);

        c.startListening();
        settle();
        expect(c.state.errorMessage, isNull, reason: 'a new attempt clears the old error');
        _speak(platform, 'a cortado');
        settle();
        expect(agent.transcripts, ['a cortado']);
        expect(c.state.listeningStatus, ListeningStatus.idle);
        c.dispose();
      });
    });

    test('a recognizer that never reports back is recovered by the watchdog', () {
      fake((async, settle) {
        final c = _controller(_newSpeechService(), _Agent(), _RecordingTts());

        c.startListening();
        settle();
        platform.emitStatus('listening');
        expect(c.state.listeningStatus, ListeningStatus.listening);

        async.elapse(const Duration(seconds: 12) + SpeechService.watchdogGrace + const Duration(seconds: 1));
        settle();

        expect(c.state.listeningStatus, ListeningStatus.idle);
        expect(c.state.errorMessage, "I didn't catch anything. Tap the mic to try again.");
        c.dispose();
      });
    });

    test('listen() failing returns to idle with a message instead of sticking on "listening"', () {
      fake((async, settle) {
        platform.listenFails = true;
        final c = _controller(_newSpeechService(), _Agent(), _RecordingTts());

        c.startListening();
        settle();

        expect(c.state.listeningStatus, ListeningStatus.idle);
        expect(c.state.errorMessage, isNotNull);
        c.dispose();
      });
    });

    test('tapping the mic twice quickly starts one recognition, not two', () {
      fake((async, settle) {
        final c = _controller(_newSpeechService(), _Agent(), _RecordingTts());

        c.startListening();
        c.startListening(); // second tap before the first has finished starting
        settle();

        expect(platform.listenCalls, 1);
        c.dispose();
      });
    });
  });
}

class _FailingAfter implements OrderAgentService {
  final Future<void> gate;
  _FailingAfter(this.gate);

  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) async {
    await gate;
    throw Exception('network down');
  }
}
