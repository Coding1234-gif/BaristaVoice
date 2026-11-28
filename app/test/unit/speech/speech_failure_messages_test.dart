import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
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
import 'package:barista_voice/state/kiosk_controller.dart';
import 'package:barista_voice/state/tts_playback_controller.dart';
import 'dart:typed_data';

import 'fake_speech_platform.dart';

class _ThrowingAgent implements OrderAgentService {
  final Object error;
  _ThrowingAgent(this.error);
  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) async =>
      throw error;
}

class _Agent implements OrderAgentService {
  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) async =>
      const AgentTurnResult(reply: 'ok', order: Order());
}

class _SilentTts implements TtsService {
  @override
  Future<Uint8List> textToSpeech(String text) async => Uint8List(0);
}

class _Tts extends TtsPlaybackController {
  _Tts() : super(_SilentTts());
  @override
  Future<void> speak(String text) async {}
  @override
  Future<void> stop() async {}
}

class _Unused implements OrderSubmissionService, PaymentService {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnimplementedError();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('classifySpeechError', () {
    const cases = <String, SpeechFailure>{
      // Android (speech_to_text) codes
      'error_no_match': SpeechFailure.noMatch,
      'error_speech_timeout': SpeechFailure.noMatch,
      'error_permission': SpeechFailure.permission,
      'error_audio': SpeechFailure.audio,
      'error_network': SpeechFailure.network,
      'error_network_timeout': SpeechFailure.network,
      'error_recognizer_busy': SpeechFailure.busy,
      'error_language_not_supported': SpeechFailure.language,
      'error_aborted': SpeechFailure.aborted,
      // Web Speech API codes (Chrome)
      'no-speech': SpeechFailure.noMatch,
      'not-allowed': SpeechFailure.permission,
      'service-not-allowed': SpeechFailure.permission,
      'audio-capture': SpeechFailure.audio,
      'network': SpeechFailure.network,
      'aborted': SpeechFailure.aborted,
      'language-not-supported': SpeechFailure.language,
      // Anything unrecognised
      'error_server': SpeechFailure.other,
      '': SpeechFailure.other,
    };
    cases.forEach((raw, expected) {
      test('"$raw" -> $expected', () => expect(classifySpeechError(raw), expected));
    });

    test('every failure kind has its own message, and only "aborted" is silent', () {
      final messages = {for (final f in SpeechFailure.values) f: speechFailureMessage(f)};
      expect(messages[SpeechFailure.aborted], isNull);
      final spoken = messages.entries.where((e) => e.key != SpeechFailure.aborted).map((e) => e.value!).toList();
      expect(spoken.toSet().length, spoken.length, reason: 'no two failures share a message');
      expect(spoken.where((m) => m.contains("didn't quite catch")), hasLength(1),
          reason: '"say that again" is reserved for a genuine no-match');
    });
  });

  group('controller shows the right message for each speech error', () {
    final expectations = <String, String?>{
      'error_no_match': speechFailureMessage(SpeechFailure.noMatch),
      'not-allowed': speechFailureMessage(SpeechFailure.permission),
      'error_audio': speechFailureMessage(SpeechFailure.audio),
      'error_network': speechFailureMessage(SpeechFailure.network),
      'error_aborted': null,
    };
    expectations.forEach((error, message) {
      test('$error -> ${message == null ? "idle, no message" : "its own message"}', () {
        final platform = FakeSpeechPlatform();
        SpeechToTextPlatform.instance = platform;
        fakeAsync((async) {
          final c = KioskController(
            SpeechService(
              speech: stt.SpeechToText.withMethodChannel(),
              requestPermission: () async => true,
              isPermissionPermanentlyDeniedCheck: () async => false,
            ),
            _Agent(),
            _Tts(),
            _Unused(),
            _Unused(),
            const CafeMenu(cafeName: 'x', items: []),
            'cafe-1',
          );
          c.startListening();
          async.flushMicrotasks();
          platform.emitStatus('listening');
          platform.emitError(error);
          async.flushMicrotasks();

          expect(c.state.listeningStatus, ListeningStatus.idle, reason: 'always recovers');
          expect(c.state.errorMessage, message);
        });
      });
    });
  });

  group('controller shows the right message when the agent request throws', () {
    final cases = <String, (Object, AgentFailure)>{
      'offline': (_FakeClientException(), AgentFailure.offline),
      'server': (_FakeFunctionException(), AgentFailure.server),
      'other': (StateError('boom'), AgentFailure.other),
    };
    cases.forEach((name, c) {
      test(name, () async {
        final ctl = KioskController(
          SpeechService(),
          _ThrowingAgent(c.$1),
          _Tts(),
          _Unused(),
          _Unused(),
          const CafeMenu(cafeName: 'x', items: []),
          'cafe-1',
        );
        await ctl.submitTypedText('a latte');

        expect(ctl.state.listeningStatus, ListeningStatus.idle);
        expect(ctl.state.errorMessage, agentFailureMessage(c.$2));
        expect(ctl.state.history, isEmpty, reason: 'failed turn leaves no trace');
      });
    });
  });

  group('classifyAgentError', () {
    test('timeout, offline, server and other are told apart', () {
      expect(classifyAgentError(const OrderAgentTimeoutException(Duration(seconds: 20))), AgentFailure.timeout);
      expect(classifyAgentError(_FakeSocketException()), AgentFailure.offline);
      expect(classifyAgentError(_FakeClientException()), AgentFailure.offline);
      expect(classifyAgentError(_FakeFunctionException()), AgentFailure.server);
      expect(classifyAgentError(StateError('boom')), AgentFailure.other);
    });

    test('each has its own message', () {
      final messages = AgentFailure.values.map(agentFailureMessage).toList();
      expect(messages.toSet().length, messages.length);
    });
  });
}

// Named like the real exceptions; classification is by type name because
// SocketException (dart:io) isn't available on the web build.
class _FakeSocketException implements Exception {
  @override
  String toString() => 'SocketException';
}

class _FakeClientException implements Exception {}

class _FakeFunctionException implements Exception {}
