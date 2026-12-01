// A hung confirm or payment request must not leave the kiosk stuck: the call
// gives up, the existing error paths take over, and the customer can retry.
import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'package:barista_voice/data/agent/conversation_turn.dart';
import 'package:barista_voice/data/agent/order_agent_service.dart';
import 'package:barista_voice/data/order/edge_function_order_submission_service.dart';
import 'package:barista_voice/data/order/order_submission_service.dart';
import 'package:barista_voice/data/order/order_submission_transport.dart';
import 'package:barista_voice/data/payment/edge_function_payment_service.dart';
import 'package:barista_voice/data/payment/payment_service.dart';
import 'package:barista_voice/data/payment/payment_transport.dart';
import 'package:barista_voice/data/speech/speech_service.dart';
import 'package:barista_voice/data/tts/tts_service.dart';
import 'package:barista_voice/models/menu.dart';
import 'package:barista_voice/models/order.dart';
import 'package:barista_voice/state/kiosk_controller.dart';
import 'package:barista_voice/state/tts_playback_controller.dart';

const _short = Duration(milliseconds: 30);

class _SilentTts implements TtsService {
  @override
  Future<Uint8List> textToSpeech(String text) async => Uint8List(0);
}

class _RecordingTts extends TtsPlaybackController {
  final spoken = <String>[];
  var stops = 0;
  _RecordingTts() : super(_SilentTts());
  @override
  Future<void> speak(String text) async => spoken.add(text);
  @override
  Future<void> stop() async => stops++;
}

class _NoAgent implements OrderAgentService {
  @override
  Future<AgentTurnResult> interpret({
    required String cafeId,
    required String transcript,
    required Order currentOrder,
    required CafeMenu menu,
    required List<ConversationTurn> history,
  }) =>
      Completer<AgentTurnResult>().future;
}

class _NoPayment implements PaymentService {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw UnimplementedError();
}

Order _cart() => Order(items: [OrderItem(menuItemId: 'latte', name: 'Latte')]);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('order submission transport', () {
    test('a hung request gives up with a 408 and aborts the HTTP call', () async {
      Future<void>? abortSignal;
      final transport = SupabaseOrderSubmissionTransport.withInvoker(
        (body, abort) {
          abortSignal = abort;
          return Completer<FunctionResponse>().future;
        },
        requestTimeout: _short,
      );

      final result = await transport.invoke({'items': <Object>[]});

      expect(result.status, 408);
      var aborted = false;
      unawaited(abortSignal!.then((_) => aborted = true));
      await Future<void>.delayed(Duration.zero);
      expect(aborted, isTrue);
    });

    test('a normal answer and a server error pass through untouched', () async {
      final ok = SupabaseOrderSubmissionTransport.withInvoker(
        (body, abort) async => FunctionResponse(status: 200, data: {'orderId': 'o1'}),
        requestTimeout: _short,
      );
      expect((await ok.invoke({})).status, 200);

      final err = SupabaseOrderSubmissionTransport.withInvoker(
        (body, abort) async => throw const FunctionException(status: 429, details: {'error': 'Too many orders right now.'}),
        requestTimeout: _short,
      );
      final r = await err.invoke({});
      expect(r.status, 429);
      expect((r.data as Map)['error'], 'Too many orders right now.');
    });

    test('the service turns a timeout into a clear, safe-to-retry message', () async {
      final service = EdgeFunctionOrderSubmissionService(
        SupabaseOrderSubmissionTransport.withInvoker((b, a) => Completer<FunctionResponse>().future, requestTimeout: _short),
      );
      await expectLater(
        service.submitOrder(cafeId: 'c', idempotencyKey: 'k', order: _cart()),
        throwsA(isA<OrderSubmissionException>().having((e) => e.message, 'message', allOf(contains('too long'), contains('second order')))),
      );
    });
  });

  group('payment transport', () {
    test('a hung request gives up with a 408', () async {
      final transport = SupabasePaymentTransport.withInvoker(
        (name, body, abort) => Completer<FunctionResponse>().future,
        requestTimeout: _short,
      );
      expect((await transport.invoke('pos-square-order-pay', {'orderId': 'o'})).status, 408);
    });

    test('the function name and body reach the call; errors pass through', () async {
      String? seenName;
      final transport = SupabasePaymentTransport.withInvoker(
        (name, body, abort) async {
          seenName = name;
          throw const FunctionException(status: 502, details: {'error': 'Square unavailable'});
        },
        requestTimeout: _short,
      );
      final r = await transport.invoke('pos-square-terminal-checkout', {'orderId': 'o'});
      expect(seenName, 'pos-square-terminal-checkout');
      expect(r.status, 502);
    });

    test('the service turns a timeout into a clear message', () async {
      final service = EdgeFunctionPaymentService(
        SupabasePaymentTransport.withInvoker((n, b, a) => Completer<FunctionResponse>().future, requestTimeout: _short),
      );
      await expectLater(
        service.checkPayment(orderId: 'o'),
        throwsA(isA<PaymentServiceException>().having((e) => e.message, 'message', contains('too long'))),
      );
    });
  });

  group('kiosk after a hung confirm', () {
    test('is unlocked again, shows the failure, and a retry reuses the SAME idempotency key', () async {
      final keys = <String>[];
      var calls = 0;
      final service = EdgeFunctionOrderSubmissionService(
        SupabaseOrderSubmissionTransport.withInvoker((body, abort) {
          keys.add(body['idempotencyKey'] as String);
          calls++;
          if (calls == 1) return Completer<FunctionResponse>().future; // hangs
          return Future.value(FunctionResponse(status: 200, data: {
            'orderId': 'order-1',
            'orderStatus': 'pending',
            'total': 3.5,
            'pos': {'status': null, 'externalOrderId': null, 'error': 'no pos'},
          }));
        }, requestTimeout: _short),
      );
      final tts = _RecordingTts();
      final c = KioskController(
        SpeechService(),
        _NoAgent(),
        tts,
        service,
        _NoPayment(),
        const CafeMenu(cafeName: 'x', items: []),
        'cafe-1',
      );
      c.state = c.state.copyWith(order: _cart());

      await c.confirmOrder();

      expect(c.state.isSubmittingOrder, isFalse, reason: 'not stuck on "submitting"');
      expect(c.state.errorMessage, isNotNull);
      expect(c.state.order.status, OrderStatus.draft);
      expect(c.state.pendingIdempotencyKey, isNotNull);

      await c.confirmOrder();
      expect(keys.toSet().length, 1, reason: 'the retry cannot create a duplicate order');
      expect(c.state.order.status, OrderStatus.confirmed);
      expect(c.state.confirmedOrderId, 'order-1');
    });

    test('New order also stops whatever is still being spoken', () async {
      final tts = _RecordingTts();
      final c = KioskController(
        SpeechService(),
        _NoAgent(),
        tts,
        EdgeFunctionOrderSubmissionService(SupabaseOrderSubmissionTransport.withInvoker((b, a) async => throw StateError('unused'))),
        _NoPayment(),
        const CafeMenu(cafeName: 'x', items: []),
        'cafe-1',
      );
      c.resetOrder();
      expect(tts.stops, 1);
    });
  });
}
