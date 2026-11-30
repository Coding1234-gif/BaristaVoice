// M5: confirming / reviewing / resetting while a conversation turn is still in
// flight. A late agent reply used to replace the cart (and the confirmed
// status) after the server order had already been created from the old one.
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

class _ManualAgent implements OrderAgentService {
  final calls = <Completer<AgentTurnResult>>[];
  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) {
    final c = Completer<AgentTurnResult>();
    calls.add(c);
    return c.future;
  }
}

class _ManualSubmission implements OrderSubmissionService {
  final submitted = <Order>[];
  final calls = <Completer<OrderSubmissionResult>>[];
  @override
  Future<OrderSubmissionResult> submitOrder({
    required String cafeId,
    required String idempotencyKey,
    required Order order,
  }) {
    submitted.add(order);
    final c = Completer<OrderSubmissionResult>();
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

class _NoPayment implements PaymentService {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnimplementedError();
}

Order _cart(String id, {OrderStatus status = OrderStatus.draft}) =>
    Order(items: [OrderItem(menuItemId: id, name: id)], status: status);
AgentTurnResult _reply(String text, Order o) => AgentTurnResult(reply: text, order: o);
const _done = OrderSubmissionResult(orderId: 'order-1', orderStatus: 'confirmed', total: 3.5);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _ManualAgent agent;
  late _ManualSubmission submission;
  late _RecordingTts tts;

  KioskController build() => KioskController(
        SpeechService(),
        agent = _ManualAgent(),
        tts = _RecordingTts(),
        submission = _ManualSubmission(),
        _NoPayment(),
        const CafeMenu(cafeName: 'x', items: []),
        'cafe-1',
      );

  void run(String name, void Function(FakeAsync async, KioskController c) body) {
    test(name, () => fakeAsync((async) => body(async, build())));
  }

  /// A controller whose cart already holds [id], settled and idle.
  void withCart(FakeAsync async, KioskController c, String id) {
    c.submitTypedText('a $id');
    async.flushMicrotasks();
    agent.calls.last.complete(_reply('One $id.', _cart(id)));
    async.flushMicrotasks();
    expect(c.state.listeningStatus, ListeningStatus.idle);
  }

  group('confirm / review while a turn is in flight', () {
    run('confirmOrder is ignored while a turn is thinking — no server order from a stale cart', (async, c) {
      withCart(async, c, 'latte');
      c.submitTypedText('and a muffin');
      async.flushMicrotasks();
      expect(c.state.listeningStatus, ListeningStatus.thinking);

      c.confirmOrder();
      async.flushMicrotasks();

      expect(submission.submitted, isEmpty);
      expect(c.state.isSubmittingOrder, isFalse);
    });

    run('once the reply lands the customer can confirm the NEW cart, and exactly that is sent', (async, c) {
      withCart(async, c, 'latte');
      c.submitTypedText('swap for a mocha');
      async.flushMicrotasks();
      c.confirmOrder(); // ignored
      agent.calls.last.complete(_reply('A mocha.', _cart('mocha')));
      async.flushMicrotasks();

      c.confirmOrder();
      async.flushMicrotasks();
      expect(submission.submitted.single.items.single.menuItemId, 'mocha');
      submission.calls.single.complete(_done);
      async.flushMicrotasks();
      expect(c.state.order.status, OrderStatus.confirmed);
      expect(c.state.order.items.single.menuItemId, 'mocha');
    });

    run('beginOrderReview is ignored while a turn is thinking (nothing read out from a cart about to change)', (async, c) {
      withCart(async, c, 'latte');
      tts.spoken.clear();
      c.submitTypedText('and a muffin');
      async.flushMicrotasks();

      c.beginOrderReview();

      expect(c.state.isReviewingOrder, isFalse);
      expect(tts.spoken, isEmpty);
    });

    run('typing a change during the review closes the review, so "yes" cannot confirm an unheard cart', (async, c) {
      withCart(async, c, 'latte');
      c.beginOrderReview();
      expect(c.state.isReviewingOrder, isTrue);

      c.submitTypedText('make it a mocha');
      async.flushMicrotasks();
      expect(c.state.isReviewingOrder, isFalse);

      agent.calls.last.complete(_reply('A mocha.', _cart('mocha')));
      async.flushMicrotasks();
      expect(c.state.isReviewingOrder, isFalse);
    });
  });

  group('confirmed order is protected from late or new turns', () {
    run('no new turn can start while the order is being submitted', (async, c) {
      withCart(async, c, 'latte');
      c.confirmOrder();
      async.flushMicrotasks();
      expect(c.state.isSubmittingOrder, isTrue);

      final before = agent.calls.length;
      c.submitTypedText('and a muffin');
      async.flushMicrotasks();
      expect(agent.calls.length, before, reason: 'no request was made');
      expect(c.state.listeningStatus, ListeningStatus.idle);
    });

    run('no new turn can start after confirmation; the confirmed cart is untouched', (async, c) {
      withCart(async, c, 'latte');
      c.confirmOrder();
      async.flushMicrotasks();
      submission.calls.single.complete(_done);
      async.flushMicrotasks();
      expect(c.state.order.status, OrderStatus.confirmed);

      final before = agent.calls.length;
      c.submitTypedText('add a muffin');
      async.flushMicrotasks();
      expect(agent.calls.length, before);
      expect(c.state.order.status, OrderStatus.confirmed);
      expect(c.state.order.items.single.menuItemId, 'latte');
    });

    run('a reply can never un-confirm: the app keeps its own order status', (async, c) {
      withCart(async, c, 'latte');
      c.submitTypedText('and a muffin');
      async.flushMicrotasks();

      // The server echoes the status it was SENT; model a reply carrying a
      // different one than the app now holds.
      agent.calls.last.complete(_reply('Added.', _cart('muffin', status: OrderStatus.confirmed)));
      async.flushMicrotasks();
      expect(c.state.order.status, OrderStatus.draft, reason: 'status comes from the app, not the reply');
      expect(c.state.order.items.single.menuItemId, 'muffin');
    });

    run('a failed confirmation leaves the cart editable and unlocked', (async, c) {
      withCart(async, c, 'latte');
      c.confirmOrder();
      async.flushMicrotasks();
      submission.calls.single.completeError(Exception('network'));
      async.flushMicrotasks();
      expect(c.state.isSubmittingOrder, isFalse);
      expect(c.state.order.status, OrderStatus.draft);

      c.submitTypedText('and a muffin');
      async.flushMicrotasks();
      expect(c.state.listeningStatus, ListeningStatus.thinking, reason: 'editing works again');
    });
  });

  group('new order while a reply is still pending', () {
    run('a late reply from the previous customer never lands in the next customer\'s order', (async, c) {
      withCart(async, c, 'latte');
      c.submitTypedText('and a muffin');
      async.flushMicrotasks();
      final lateReply = agent.calls.last;

      c.resetOrder();
      expect(c.state.order.isEmpty, isTrue);
      tts.spoken.clear();

      lateReply.complete(_reply('Added a muffin.', _cart('muffin')));
      async.flushMicrotasks();

      expect(c.state.order.isEmpty, isTrue);
      expect(c.state.history, isEmpty);
      expect(c.state.assistantReply, isNull);
      expect(tts.spoken, isEmpty);
    });
  });
}
