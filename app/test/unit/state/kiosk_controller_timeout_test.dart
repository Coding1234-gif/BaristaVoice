import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';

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

/// An agent whose every call is a completer the test resolves by hand, so a
/// request can hang, time out, and then answer LATE.
class _ManualAgent implements OrderAgentService {
  final calls = <Completer<AgentTurnResult>>[];
  final transcripts = <String>[];
  final cartsSeen = <Order>[];
  final historySeen = <List<String>>[];

  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) {
    transcripts.add(transcript);
    cartsSeen.add(currentOrder);
    historySeen.add(history.map((h) => h.text).toList());
    final c = Completer<AgentTurnResult>();
    calls.add(c);
    return c.future;
  }
}

class _SilentTts implements TtsService {
  @override
  Future<Uint8List> textToSpeech(String text) async => Uint8List(0);
}

class _RecordingTts extends TtsPlaybackController {
  final spoken = <String>[];
  _RecordingTts() : super(_SilentTts());
  @override
  Future<void> speak(String text) async => spoken.add(text);
  @override
  Future<void> stop() async {}
}

class _Unused implements OrderSubmissionService, PaymentService {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnimplementedError();
}

Order _cart(String id) => Order(items: [OrderItem(menuItemId: id, name: id)]);
AgentTurnResult _ok(String reply, Order order) => AgentTurnResult(reply: reply, order: order);

const _agentTimeout = Duration(seconds: 22);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _ManualAgent agent;
  late _RecordingTts tts;

  KioskController build() => KioskController(
        SpeechService(),
        agent = _ManualAgent(),
        tts = _RecordingTts(),
        _Unused(),
        _Unused(),
        const CafeMenu(cafeName: 'x', items: []),
        'cafe-1',
      );

  /// Runs [body] in fake time, so a 22s timeout costs no real time.
  void timed(String name, void Function(FakeAsync async, KioskController c) body) {
    test(name, () {
      fakeAsync((async) {
        body(async, build());
      });
    });
  }

  group('order-agent request times out', () {
    timed('a hung request returns the kiosk to idle with a timeout message and typed input available', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      expect(c.state.listeningStatus, ListeningStatus.thinking);

      async.elapse(_agentTimeout - const Duration(seconds: 1));
      expect(c.state.listeningStatus, ListeningStatus.thinking, reason: 'not before the deadline');

      async.elapse(const Duration(seconds: 2));
      expect(c.state.listeningStatus, ListeningStatus.idle);
      expect(c.state.errorMessage, contains('took too long'));

      // Typed input works straight away (it is ignored unless idle).
      c.submitTypedText('a flat white');
      async.flushMicrotasks();
      expect(agent.calls, hasLength(2), reason: 'second request was actually sent');
    });

    timed('the previous order and conversation history are restored', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      agent.calls[0].complete(_ok('One latte.', _cart('latte')));
      async.flushMicrotasks();
      expect(c.state.history.map((h) => h.text), ['a latte', 'One latte.']);

      c.submitTypedText('and a muffin');
      async.flushMicrotasks();
      async.elapse(_agentTimeout + const Duration(seconds: 1));

      expect(c.state.order.items.single.menuItemId, 'latte', reason: 'cart untouched');
      expect(
        c.state.history.map((h) => h.text),
        ['a latte', 'One latte.'],
        reason: 'the failed turn leaves no dangling customer line',
      );
      expect(c.state.mentionedItemIds, isEmpty);
    });
  });

  group('late response after a timeout', () {
    timed('cannot overwrite the order, history or reply', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      async.elapse(_agentTimeout + const Duration(seconds: 1));
      expect(c.state.listeningStatus, ListeningStatus.idle);

      // The abandoned request finally answers.
      agent.calls[0].complete(_ok('One latte.', _cart('latte')));
      async.flushMicrotasks();

      expect(c.state.order.items, isEmpty);
      expect(c.state.history, isEmpty);
      expect(c.state.assistantReply, isNull);
      expect(tts.spoken, isEmpty, reason: 'a late reply must not be spoken');
    });

    timed('a late response from the old request cannot clobber a newer, successful turn', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      async.elapse(_agentTimeout + const Duration(seconds: 1));

      // User retries; the NEW request succeeds first...
      c.submitTypedText('a flat white');
      async.flushMicrotasks();
      agent.calls[1].complete(_ok('One flat white.', _cart('flat-white')));
      async.flushMicrotasks();
      expect(c.state.order.items.single.menuItemId, 'flat-white');

      // ...then the old one finally lands.
      agent.calls[0].complete(_ok('One latte.', _cart('latte')));
      async.flushMicrotasks();

      expect(c.state.order.items.single.menuItemId, 'flat-white');
      expect(c.state.assistantReply, 'One flat white.');
      expect(c.state.history.map((h) => h.text), ['a flat white', 'One flat white.']);
      expect(tts.spoken, ['One flat white.']);
    });

    timed('a late FAILURE from the old request does not disturb the newer turn either', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      async.elapse(_agentTimeout + const Duration(seconds: 1));

      c.submitTypedText('a flat white');
      async.flushMicrotasks();
      expect(c.state.listeningStatus, ListeningStatus.thinking);

      agent.calls[0].completeError(Exception('connection reset'));
      async.flushMicrotasks();

      expect(c.state.listeningStatus, ListeningStatus.thinking, reason: 'new turn still in flight');
      expect(c.state.errorMessage, isNull);
    });
  });

  group('retry after a timeout', () {
    timed('the retry is sent with the same cart and clean history, and succeeds', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      async.elapse(_agentTimeout + const Duration(seconds: 1));

      c.submitTypedText('a latte');
      async.flushMicrotasks();
      agent.calls[1].complete(_ok('One latte.', _cart('latte')));
      async.flushMicrotasks();

      expect(agent.historySeen, [<String>[], <String>[]], reason: 'no trace of the timed-out attempt');
      expect(agent.cartsSeen[1].items, isEmpty);
      expect(c.state.order.items.single.menuItemId, 'latte', reason: 'exactly one latte, not two');
      expect(c.state.errorMessage, isNull, reason: 'the timeout message clears on a good turn');
      expect(c.state.listeningStatus, ListeningStatus.idle);
    });

    timed('repeated timeouts keep recovering to idle each time', (async, c) {
      for (var i = 0; i < 3; i++) {
        c.submitTypedText('a latte');
        async.flushMicrotasks();
        async.elapse(_agentTimeout + const Duration(seconds: 1));
        expect(c.state.listeningStatus, ListeningStatus.idle, reason: 'attempt $i');
      }
      expect(agent.calls, hasLength(3));
    });
  });

  group('controller disposed during a pending request', () {
    timed('neither the response nor the timeout touches the disposed controller', (async, c) {
      var notifications = 0;
      c.addListener((_) => notifications++, fireImmediately: false);

      c.submitTypedText('a latte');
      async.flushMicrotasks();
      final before = notifications;
      c.dispose();

      agent.calls[0].complete(_ok('One latte.', _cart('latte')));
      async.flushMicrotasks();
      async.elapse(_agentTimeout + const Duration(seconds: 5));

      expect(notifications, before);
      expect(tts.spoken, isEmpty);
    });

    timed('a timeout firing after dispose is silent (no exception)', (async, c) {
      c.submitTypedText('a latte');
      async.flushMicrotasks();
      c.dispose();

      expect(() => async.elapse(_agentTimeout + const Duration(seconds: 5)), returnsNormally);
    });
  });

  group('TTS fails or times out while order processing succeeds', () {
    // The REAL TtsPlaybackController, with only the synthesis service faked.
    for (final scenario in <String, TtsService>{
      'fails': _FailingTts(),
      'times out': _TimingOutTts(),
    }.entries) {
      test('TTS ${scenario.key}: the order and reply are kept, text shows, and ordering continues', () async {
        final realTts = TtsPlaybackController(scenario.value);
        final agent = _ManualAgent();
        final c = KioskController(
          SpeechService(),
          agent,
          realTts,
          _Unused(),
          _Unused(),
          const CafeMenu(cafeName: 'x', items: []),
          'cafe-1',
        );

        final turn = c.submitTypedText('a latte');
        await Future<void>.delayed(Duration.zero);
        agent.calls[0].complete(_ok('One latte.', _cart('latte')));
        await turn;
        // Let the un-awaited speak() run to its failure.
        await Future<void>.delayed(const Duration(milliseconds: 50));

        // Order processing is unaffected by the speech failure...
        expect(c.state.order.items.single.menuItemId, 'latte');
        expect(c.state.assistantReply, 'One latte.', reason: 'text-only fallback: the reply is on screen');
        expect(c.state.listeningStatus, ListeningStatus.idle);
        expect(c.state.errorMessage, isNull);
        // ...and playback ends in a usable (non-loading) state.
        expect(realTts.state.status, TtsPlaybackStatus.error);
        expect(realTts.state.errorMessage, isNotNull);

        // The next turn works normally.
        final next = c.submitTypedText('and a muffin');
        await Future<void>.delayed(Duration.zero);
        agent.calls[1].complete(_ok('Latte and muffin.', _cart('muffin')));
        await next;
        expect(c.state.order.items.single.menuItemId, 'muffin');
        expect(c.state.listeningStatus, ListeningStatus.idle);
      });
    }
  });
}

class _FailingTts implements TtsService {
  @override
  Future<Uint8List> textToSpeech(String text) async =>
      throw const TtsException('The speech service failed (status 502).');
}

class _TimingOutTts implements TtsService {
  @override
  Future<Uint8List> textToSpeech(String text) async =>
      throw const TtsException('The speech service took too long to respond.');
}
